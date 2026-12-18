// The frontier bridge (frontier.test.ts, against a stand-in worker with mutual TLS): `GET|POST|DELETE
// /api/peer/frontier/<server>/v1/<status|session|battle>` and `GET /api/peer/frontier`, for a peer key holding the
// `frontier` scope. The rules are frontier-core.ts; here, the inventory and the client certificate read at each
// request from FRONTIER_BRIDGE_DIR (else ~/.config/frontier-bridge, a 0700 folder outside the repo), an https.Agent
// made from them (kept while they don't change, keep-alive), and the call: the peer's JSON body as sent (1 MiB at
// most), X-Frontier-Session the one header passed in, the worker's status and body (streamed) back with only its
// content type. A log line per session made or ended and per failure, never per battle and never a body. The key
// file's content goes only to TLS: never logged, never answered, never copied.

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { pipeline, Readable, Transform } from "node:stream";

import { NextResponse } from "next/server";

import type { RateLimiter } from "../portal/core";
import { answer, authenticate, fail, guarded, type PeerApiDeps } from "./api";
import {
  answerContentType,
  FRONTIER_LIMITS,
  frontierOp,
  parseInventory,
  scrubInventory,
  sessionOf,
  SERVER_NAME_RE,
  upstreamFailure,
  type FrontierOp,
  type FrontierServer,
  type Inventory,
} from "./frontier-core";

/** Where the inventory and the certificate are: FRONTIER_BRIDGE_DIR, else ~/.config/frontier-bridge. */
export const bridgeDir = () => process.env.FRONTIER_BRIDGE_DIR || path.join(os.homedir(), ".config", "frontier-bridge");

class NotConfigured extends Error {}

type Loaded = { inv: Inventory; agent: https.Agent };
let cached: { stamp: string; loaded: Loaded } | null = null;

/** The inventory and an agent with its certificate, read now; the agent kept while none of the files changed. */
export async function loadBridge(dir = bridgeDir()): Promise<Loaded> {
  let text: string;
  try {
    text = await fs.readFile(path.join(dir, "inventory.json"), "utf8");
  } catch {
    throw new NotConfigured("no inventory");
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new NotConfigured("the inventory isn't JSON");
  }
  const inv = parseInventory(json);
  if ("error" in inv) throw new NotConfigured(inv.error);
  let stats;
  try {
    stats = await Promise.all([inv.cert, inv.key, inv.ca].map((f) => fs.stat(f)));
  } catch {
    throw new NotConfigured("the certificate files can't be read");
  }
  const stamp = createHash("sha256")
    .update(text)
    .update(stats.map((s) => `${s.mtimeMs}:${s.size}:${s.ino}`).join("|"))
    .digest("hex");
  if (cached?.stamp === stamp) return { inv, agent: cached.loaded.agent };
  let cert: Buffer, key: Buffer, ca: Buffer;
  try {
    [cert, key, ca] = await Promise.all([fs.readFile(inv.cert), fs.readFile(inv.key), fs.readFile(inv.ca)]);
  } catch {
    throw new NotConfigured("the certificate files can't be read");
  }
  // keep-alive: a session's battles reuse the connection; a worker takes 8 battles at once
  const agent = new https.Agent({ cert, key, ca, keepAlive: true, maxSockets: 16, maxFreeSockets: 4, minVersion: "TLSv1.3", rejectUnauthorized: true });
  const old = cached?.loaded.agent;
  cached = { stamp, loaded: { inv, agent } };
  // (the old one's sockets close once idle; calls on them finish)
  if (old) setTimeout(() => old.destroy(), 60_000).unref();
  return { inv, agent };
}

/** Read a request's body as bytes, at most `max`: null past it. */
async function cappedBytes(req: Request, max: number): Promise<Buffer | null> {
  const said = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(said) && said > max) return null;
  if (!req.body) return Buffer.alloc(0);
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
  return Buffer.concat(parts);
}

type Upstream = { status: number; contentType: string; body: Readable };

const failure = (code: string) => Object.assign(new Error(code), { code });

/**
 * One call to a worker: to its address, the TLS name its certificate has (SNI and the identity check), through the
 * agent with our client certificate. Resolves at its answer's head; the body is the stream. `timeoutMs` holds to the
 * end of the answer, and the caller's signal (the peer gone) cuts it.
 */
export function callWorker(s: FrontierServer, agent: https.Agent, op: Pick<FrontierOp, "method" | "path" | "timeoutMs">, body: Buffer | null, session: string | null, signal?: AbortSignal): Promise<Upstream> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: `${s.host}:${s.port}`, accept: "application/json" };
    if (body) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(body.length);
    }
    if (session) headers["x-frontier-session"] = session;
    const req = https.request({ host: s.ip, port: s.port, servername: s.host, method: op.method, path: op.path, agent, headers, signal });
    let settled = false;
    const timer = setTimeout(() => req.destroy(failure("FRONTIER_TIMEOUT")), op.timeoutMs);
    timer.unref();
    req.on("error", (e) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(e);
      }
    });
    req.on("response", (res) => {
      settled = true;
      // (counted on its way through, never buffered here: a battle's answer streams back as it comes)
      let size = 0;
      const counted = new Transform({
        transform(chunk: Buffer, _enc, done) {
          size += chunk.length;
          if (size > FRONTIER_LIMITS.answerBytes) return done(failure("FRONTIER_TOO_LARGE"));
          done(null, chunk);
        },
      });
      pipeline(res, counted, () => clearTimeout(timer));
      resolve({ status: res.statusCode ?? 502, contentType: answerContentType(res.headers["content-type"]), body: counted });
    });
    req.end(body ?? undefined);
  });
}

/** A whole (small) answer as text, for the pool. */
async function textOf(r: Upstream, max: number): Promise<string> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of r.body) {
    size += (chunk as Buffer).length;
    if (size > max) {
      r.body.destroy();
      throw failure("FRONTIER_TOO_LARGE");
    }
    parts.push(chunk as Buffer);
  }
  return Buffer.concat(parts).toString("utf8");
}

export type FrontierDeps = PeerApiDeps & {
  /** the bridge's own limits, per key, all by the minute */
  frontierLimiter: RateLimiter;
  /** the inventory's folder (tests) */
  dir?: () => string;
  /** shorter timeouts (tests) */
  timeoutMs?: (op: FrontierOp) => number;
};

const NOT_CONFIGURED = () => fail(503, "not_configured", "The frontier bridge isn't configured on this server.");

/** The bridge's handlers, bound to their dependencies. */
export function frontierApi(d: FrontierDeps) {
  const log = d.log ?? ((line: string) => console.warn(line));
  const minute = (limit: number): [number, number] => [limit, 60_000];

  /** Authenticated, with the scope: the key, or the answer to give. */
  async function scoped(req: Request) {
    const a = await authenticate(req, d);
    if (a instanceof NextResponse) return a;
    if (!a.key.scopes.includes("frontier")) return fail(403, "forbidden", "This key has no frontier scope: ask the server's owner.");
    return a;
  }

  function limited(key: string, limit: number) {
    if (d.frontierLimiter.take(key, minute(limit))) return null;
    return fail(429, "rate_limited", `${limit} a minute at most.`, { "retry-after": String(Math.max(1, Math.ceil(d.frontierLimiter.waitMs(key, minute(limit)) / 1000))) });
  }

  return {
    /** GET /api/peer/frontier: the workers by name, each with its status or why it couldn't be read. */
    pool: (req: Request) =>
      guarded(d, async () => {
        const a = await scoped(req);
        if (a instanceof NextResponse) return a;
        const over = limited(`pool:${a.key.id}`, FRONTIER_LIMITS.poolPerMinute);
        if (over) return over;
        let b: Loaded;
        try {
          b = await loadBridge(d.dir?.());
        } catch (e) {
          if (e instanceof NotConfigured) return NOT_CONFIGURED();
          throw e;
        }
        const op = frontierOp("GET", "status")!;
        const servers = await Promise.all(
          b.inv.servers.map(async (s) => {
            const started = Date.now();
            try {
              const r = await callWorker(s, b.agent, { ...op, timeoutMs: d.timeoutMs?.(op) ?? FRONTIER_LIMITS.poolTimeoutMs }, null, null, req.signal);
              const text = scrubInventory(await textOf(r, 256 * 1024), b.inv);
              let status: unknown = null;
              try {
                status = JSON.parse(text);
              } catch {
                return { name: s.name, httpStatus: r.status, status: null, error: "its answer wasn't JSON" };
              }
              return { name: s.name, httpStatus: r.status, status, error: r.status >= 400 ? `it answered ${r.status}` : null };
            } catch (e) {
              const f = upstreamFailure(e, s.name);
              log(`[peers] frontier key=${a.key.name} server=${s.name} op=pool-status status=${f.status} ${f.code} ms=${Date.now() - started}`);
              return { name: s.name, httpStatus: null, status: null, error: f.message };
            }
          }),
        );
        return answer(200, { servers });
      }),

    /** GET|POST|DELETE /api/peer/frontier/<server>/v1/<op>: the call passed to that worker. */
    call: (req: Request, server: string, opName: string) =>
      guarded(d, async () => {
        const a = await scoped(req);
        if (a instanceof NextResponse) return a;
        const op = frontierOp(req.method, opName);
        if (!op || !SERVER_NAME_RE.test(server)) return fail(404, "not_found", "No such endpoint: GET /api/peer lists them.");
        let b: Loaded;
        try {
          b = await loadBridge(d.dir?.());
        } catch (e) {
          if (e instanceof NotConfigured) return NOT_CONFIGURED();
          throw e;
        }
        const target = b.inv.servers.find((s) => s.name === server);
        if (!target) return fail(404, "not_found", `No frontier server "${server}": GET /api/peer/frontier lists them.`);
        const over =
          op.op === "status" ? limited(`status:${a.key.id}`, FRONTIER_LIMITS.statusPerMinute) : op.op === "session" ? limited(`session:${a.key.id}`, FRONTIER_LIMITS.sessionsPerMinute) : null;
        if (over) return over;
        const session = sessionOf(req.headers);
        if (session === null) return fail(400, "bad_request", "X-Frontier-Session must be the session's id (letters, digits and -).");
        let body: Buffer | null = null;
        if (op.body) {
          body = await cappedBytes(req, FRONTIER_LIMITS.requestBytes);
          if (body === null) return fail(413, "too_large", `A request is ${FRONTIER_LIMITS.requestBytes} bytes at most.`);
          try {
            JSON.parse(body.toString("utf8"));
          } catch {
            return fail(400, "bad_request", "Send a JSON body.");
          }
        }
        const started = Date.now();
        const what = `[peers] frontier key=${a.key.name} server=${server} op=${op.method} ${op.op}`;
        let r: Upstream;
        try {
          r = await callWorker(target, b.agent, { ...op, timeoutMs: d.timeoutMs?.(op) ?? op.timeoutMs }, body, session ?? null, req.signal);
        } catch (e) {
          const f = upstreamFailure(e, server);
          log(`${what} status=${f.status} ${f.code} ms=${Date.now() - started}`);
          return fail(f.status, f.code, f.message);
        }
        if (op.logged || r.status >= 400) log(`${what} status=${r.status} ms=${Date.now() - started}`);
        r.body.on("error", (e) => log(`${what} status=${r.status} cut: ${upstreamFailure(e, server).code} ms=${Date.now() - started}`));
        if (r.status < 200 || r.status > 599) {
          r.body.destroy();
          return fail(502, "upstream_error", `${server} gave an answer of another kind.`);
        }
        const headers = { "content-type": r.contentType, "cache-control": "no-store" };
        if ([204, 205, 304].includes(r.status)) {
          r.body.resume();
          return new NextResponse(null, { status: r.status, headers });
        }
        return new NextResponse(Readable.toWeb(r.body) as ReadableStream<Uint8Array>, { status: r.status, headers });
      }),
  };
}

export type FrontierApi = ReturnType<typeof frontierApi>;
