// Peers, the HTTP side of /api/peer (api.test.ts): who a request's key is, the limits, and the answers. The routes in
// src/app/api/peer give it the app's database and limiter (./index.ts); the tests their own. These routes are let past
// the proxy without a session or an origin check (proxy-rules.ts): the key, in a header, is all their auth, a cookie
// is never read, and every handler authenticates first, so a caller without a valid key learns nothing but 401.

import { NextResponse } from "next/server";

import type { RateLimiter } from "../portal/core";
import { withArmata } from "./armata-core";
import {
  aboutKey,
  addressAllowed,
  BAD_AUTH_LIMIT,
  clientAddressOf,
  errorBody,
  keyFrom,
  keyHash,
  keyRefusal,
  messageView,
  parseAfter,
  parseKey,
  parsePost,
  PEER_LIMITS,
  READ_LIMIT,
  sameHash,
} from "./core";
import { withFileTransfers } from "./files-core";
import { PeerNotReady, type PeerKey, type PostResult, type PeerMessage } from "./store";

/** What the API needs of the database (store.ts, bound to a db). */
export type PeerApiStore = {
  keyByPublicId(publicId: string): Promise<PeerKey | null>;
  touchKey(id: number): Promise<void>;
  postPeerMessage(keyId: number, body: string, idempotencyKey: string | null): Promise<PostResult>;
  peerThread(keyId: number, after?: number): Promise<PeerMessage[]>;
};

export type PeerApiDeps = {
  store: PeerApiStore;
  /** in memory, per process (the portal's RateLimiter), one for each window (its sweep forgets by the window it's given) */
  limiters: { reads: RateLimiter; badAuth: RateLimiter };
  /** the admin's basePath, for the endpoints GET /api/peer lists */
  basePath: string;
  /** a message was posted: tell the chief soon (the sweeper, where it runs) */
  posted?: () => void;
  /** a battle's limit as the Frontier page set it, for GET /api/peer (null: not set up) */
  battleMinutes?: () => Promise<number | null>;
  /** a battle's limit as armata.json set it, for GET /api/peer's armata part (null: not set up) */
  armataBattleMinutes?: () => Promise<number | null>;
  now?: () => Date;
  log?: (line: string) => void;
};

const NO_STORE = { "cache-control": "no-store" };

/** An answer: JSON, never cached, never a cookie. */
export function answer(status: number, body: unknown, headers: Record<string, string> = {}): NextResponse {
  return NextResponse.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

export const fail = (status: number, code: string, message: string, headers: Record<string, string> = {}) => answer(status, errorBody(code, message), headers);

const retryHeaders = (seconds: number) => ({ "retry-after": String(Math.max(1, Math.ceil(seconds))) });

/** Seconds until `key` has room again under `limit`. */
const waitOf = (limiter: RateLimiter, key: string, limit: [number, number]) => Math.max(1, limiter.waitMs(key, limit) / 1000);

/** Read a request's body, at most `max` bytes: null past it (413), whatever Content-Length said. */
export async function cappedText(req: Request, max: number): Promise<string | null> {
  const said = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(said) && said > max) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(parts));
}

export type Authed = { key: PeerKey; ip: string };

/**
 * The key behind a request, or the answer to give: 401 for no key, one not ours, revoked or expired, and 403 for a
 * key kept to other addresses than the one the request came from (`clientAddressOf`, logged), each counted against
 * the address, which past 10 in 15 minutes gets 429 instead (as the portal: only failures count, so a working key is
 * answered whatever its neighbours sent); paused, 401 (not counted: it is ours).
 */
export async function authenticate(req: Request, d: PeerApiDeps): Promise<Authed | NextResponse> {
  const seen = clientAddressOf(req.headers);
  const ip = seen ?? "unknown";
  const raw = keyFrom(req.headers);
  const parsed = parseKey(raw);
  const row = parsed ? await d.store.keyByPublicId(parsed.publicId) : null;
  // (compared even with no row, so a guess takes as long either way)
  const matches = sameHash(row?.keyHash, raw ? keyHash(raw) : "");
  const refusal = row && matches ? keyRefusal(row, (d.now ?? (() => new Date()))()) : null;
  // (before the pause: a stranger's address isn't told the key is paused)
  const elsewhere = row && matches && (refusal === null || refusal === "paused") && !addressAllowed(seen, row.allowedFrom);
  if (!row || !matches || refusal === "revoked" || refusal === "expired" || elsewhere) {
    const badKey = `peer-bad:${ip}`;
    if (!d.limiters.badAuth.take(badKey, BAD_AUTH_LIMIT)) {
      return fail(429, "rate_limited", "Too many failed attempts from this address. Try again later.", retryHeaders(waitOf(d.limiters.badAuth, badKey, BAD_AUTH_LIMIT)));
    }
    if (elsewhere) {
      (d.log ?? console.warn)(`[peers] key=${row.name} refused: from ${seen ?? "an unknown address"}, not one of its allowed addresses`);
      return fail(403, "address_not_allowed", `This API key may only be used from the addresses its owner allowed; this request came from ${seen ?? "an address this server couldn't read"}.`);
    }
    return fail(401, "unauthorized", raw ? "This API key isn't valid (unknown, revoked or expired)." : "An API key is needed: X-Api-Key: <key> (or Authorization: Bearer <key>).");
  }
  if (refusal === "paused") return fail(401, "key_paused", "This API key is paused by the server's owner.");
  await d.store.touchKey(row.id).catch(() => {});
  return { key: row, ip };
}

/** A read: 60 a minute per key. */
function readLimited(d: PeerApiDeps, key: PeerKey): NextResponse | null {
  const k = `peer-read:${key.id}`;
  if (d.limiters.reads.take(k, READ_LIMIT)) return null;
  return fail(429, "rate_limited", `${PEER_LIMITS.readsPerMinute} reads a minute at most.`, retryHeaders(waitOf(d.limiters.reads, k, READ_LIMIT)));
}

/** Run a handler: PeerNotReady is a 503, anything unexpected a 500 that says nothing of why. */
export async function guarded(d: PeerApiDeps, fn: () => Promise<NextResponse>): Promise<NextResponse> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof PeerNotReady) return fail(503, "not_ready", "Not ready: this server's database hasn't been updated for peers yet.");
    (d.log ?? console.error)(`[peers] ${e instanceof Error ? e.message : String(e)}`);
    return fail(500, "internal", "Something went wrong on our side. Try again in a moment.");
  }
}

/** The handlers of /api/peer, bound to their dependencies. */
export function peerApi(d: PeerApiDeps) {
  return {
    /** GET /api/peer: who the key is, what it may do, the limits, the endpoints. */
    about: (req: Request) =>
      guarded(d, async () => {
        const a = await authenticate(req, d);
        if (a instanceof NextResponse) return a;
        const limited = readLimited(d, a.key);
        if (limited) return limited;
        const minutes = a.key.scopes.includes("frontier") && d.battleMinutes ? await d.battleMinutes().catch(() => null) : null;
        const about = withFileTransfers(aboutKey(a.key, d.basePath, a.ip === "unknown" ? null : a.ip, minutes ?? undefined), a.key.scopes, d.basePath);
        // (a key without the armata scope gets the document as it was, untouched)
        if (!a.key.scopes.includes("armata")) return answer(200, about);
        const armataMinutes = d.armataBattleMinutes ? await d.armataBattleMinutes().catch(() => null) : null;
        return answer(200, withArmata(about, a.key, d.basePath, armataMinutes ?? undefined));
      }),

    /** GET /api/peer/messages?after=<id>: the key's own thread, both sides. */
    thread: (req: Request) =>
      guarded(d, async () => {
        const a = await authenticate(req, d);
        if (a instanceof NextResponse) return a;
        const limited = readLimited(d, a.key);
        if (limited) return limited;
        const after = parseAfter(new URL(req.url).searchParams.get("after"));
        if (after === null) return fail(400, "bad_request", '"after" must be a message id (a whole number).');
        return answer(200, { messages: (await d.store.peerThread(a.key.id, after)).map(messageView) });
      }),

    /** POST /api/peer/messages {body, idempotencyKey?}: a message to the chief. */
    post: (req: Request) =>
      guarded(d, async () => {
        const a = await authenticate(req, d);
        if (a instanceof NextResponse) return a;
        const text = await cappedText(req, PEER_LIMITS.requestBytes);
        if (text === null) return fail(413, "too_large", `A request is ${PEER_LIMITS.requestBytes} bytes at most.`);
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          return fail(400, "bad_request", 'Send JSON: {"body": "…"}.');
        }
        const p = parsePost(json);
        if (!p.ok) return fail(p.status, p.status === 413 ? "too_large" : "bad_request", p.message);
        const r = await d.store.postPeerMessage(a.key.id, p.value.body, p.value.idempotencyKey);
        if (r.kind === "limited") return fail(429, "rate_limited", `${PEER_LIMITS.perHour} messages an hour and ${PEER_LIMITS.perDay} a day at most.`, retryHeaders(r.retryAfter));
        if (r.kind === "posted") d.posted?.();
        return answer(r.kind === "posted" ? 201 : 200, { message: messageView(r.message) });
      }),

    /** Anything else under /api/peer: 401 without a valid key, else 404. */
    notFound: (req: Request) =>
      guarded(d, async () => {
        const a = await authenticate(req, d);
        if (a instanceof NextResponse) return a;
        return fail(404, "not_found", "No such endpoint: GET /api/peer lists them.");
      }),
  };
}

export type PeerApi = ReturnType<typeof peerApi>;
