// Signed session-cookie helpers. Uses Web Crypto (HMAC-SHA256), which works in
// both the Node.js runtime (proxy defaults to Node in Next 16) and route
// handlers. Key = APP_ENC_KEY (.env.local).

import { subjectAllowed } from "./session-access.mjs";
import { secondsLeft, SESSION_COOKIE_NAME, signInCookies, signOutCookies } from "./session-cookies";

const COOKIE_NAME = SESSION_COOKIE_NAME;
const enc = new TextEncoder();

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function toB64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function fromB64url(s: string): Uint8Array {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return b64ToBytes(s);
}

async function getKey(): Promise<CryptoKey> {
  const raw = b64ToBytes(process.env.APP_ENC_KEY ?? "");
  return crypto.subtle.importKey(
    "raw",
    raw as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export const SESSION_COOKIE = COOKIE_NAME;
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * Who a session is: "admin" for the shared password login (and `npm run
 * session`), "user:<email>" for someone who signed in with Genie. Every
 * session, either kind, is a full admin (there are no roles).
 */
export type SessionPayload = { sub: string; exp: number };

const USER_PREFIX = "user:";

export function userSubject(email: string): string {
  return USER_PREFIX + email;
}

/** The person's email for a "user:<email>" subject, null for the shared admin. */
export function sessionEmail(sub: string | null | undefined): string | null {
  return sub?.startsWith(USER_PREFIX) ? sub.slice(USER_PREFIX.length) || null : null;
}

/** `body.signature`, the payload as base64url JSON, signed with `key`. */
async function signPayload(payload: object, key: CryptoKey): Promise<string> {
  const body = toB64url(enc.encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
  return `${body}.${toB64url(sig)}`;
}

/** The parsed payload of a token whose signature `key` made (compared in constant time); null otherwise. */
async function signedPayload(
  token: string | undefined | null,
  key: () => Promise<CryptoKey>,
): Promise<Record<string, unknown> | null> {
  if (!token) return null;
  const dot = token.indexOf(".");
  if (dot === -1) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  let expected: Uint8Array;
  try {
    expected = new Uint8Array(
      await crypto.subtle.sign("HMAC", await key(), enc.encode(body)),
    );
  } catch {
    return null;
  }
  let got: Uint8Array;
  try {
    got = fromB64url(sig);
  } catch {
    return null;
  }
  if (expected.length !== got.length) return null;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected[i] ^ got[i];
  if (diff !== 0) return null;
  try {
    const p = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    return p && typeof p === "object" ? p : null;
  } catch {
    return null;
  }
}

export async function createSessionToken(
  ttlSeconds = SESSION_TTL_SECONDS,
  sub = "admin",
): Promise<string> {
  const payload: SessionPayload = { sub, exp: Date.now() + ttlSeconds * 1000 };
  return signPayload(payload, await getKey());
}

/** The payload of a validly signed, unexpired session cookie; null otherwise. */
export async function readSessionToken(
  token: string | undefined | null,
): Promise<SessionPayload | null> {
  const p = await signedPayload(token, getKey);
  if (!p || typeof p.exp !== "number" || p.exp <= Date.now()) return null;
  // Cookies from before sessions carried a person were all the shared admin.
  return { sub: typeof p.sub === "string" ? p.sub : "admin", exp: p.exp };
}

/**
 * A valid session whose person may still use the admin: signed, unexpired, and
 * for a "user:<email>" session, that email still on the Users list and enabled
 * (session-access.mjs), so disabling someone ends their sessions too. What
 * gates every request (proxy.ts, requireAdmin, isAdminRequest).
 */
export async function verifySessionToken(
  token: string | undefined | null,
): Promise<boolean> {
  const session = await readSessionToken(token);
  return session !== null && (await subjectAllowed(session.sub));
}

// ---- the projects' gate (session-cookies.ts) ----------------------------------

/**
 * What the projects' gate cookie (`spiridus_gate`, Path=/projects) carries: the session's person and its end, for
 * nginx's check on the project apps behind the sign-in (/api/authcheck/projects). Signed with a key of its own, made
 * from APP_ENC_KEY and a label, so a gate is never a session (the proxy, requireAdmin, the sockets and /vscode's check
 * refuse it) and a session is never a gate: the project servers it reaches can't use it on the admin.
 */
export type GatePayload = { sub: string; exp: number; use: "projects" };

const GATE_KEY_LABEL = "spiridus projects gate v1";

async function getGateKey(): Promise<CryptoKey> {
  const raw = await crypto.subtle.sign("HMAC", await getKey(), enc.encode(GATE_KEY_LABEL));
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/** The gate of a session: the same person, ending when it does. */
export async function createGateToken(session: SessionPayload): Promise<string> {
  const payload: GatePayload = { sub: session.sub, exp: session.exp, use: "projects" };
  return signPayload(payload, await getGateKey());
}

/** The payload of a validly signed, unexpired gate; null otherwise (a session token too). */
export async function readGateToken(
  token: string | undefined | null,
): Promise<GatePayload | null> {
  const p = await signedPayload(token, getGateKey);
  if (!p || p.use !== "projects" || typeof p.sub !== "string" || typeof p.exp !== "number" || p.exp <= Date.now()) return null;
  return { sub: p.sub, exp: p.exp, use: "projects" };
}

/** Whether a gate is this session's (same person, same end): else the proxy sets the browser's cookies again. */
export function gateFits(gate: GatePayload | null, session: SessionPayload | null): boolean {
  return !!gate && !!session && gate.sub === session.sub && gate.exp === session.exp;
}

/** A valid gate whose person may still use the admin (as verifySessionToken): what nginx's check on the projects asks. */
export async function verifyGateToken(
  token: string | undefined | null,
): Promise<boolean> {
  const gate = await readGateToken(token);
  return gate !== null && (await subjectAllowed(gate.sub));
}

/** This instance's base path (/admin, /admin-dev): its own surface comes first among the session's paths. */
const BASE_PATH = process.env.APP_BASE_PATH ?? "/admin";

/** The public origin is https (TLS ends at the edge and nginx, which says so): the cookies are then Secure. */
export function isSecureRequest(req: Request): boolean {
  return req.headers.get("x-forwarded-proto") === "https";
}

/**
 * The Set-Cookie values of a browser signed in with `token`: the session on the admin's surfaces, the one of before
 * (Path=/) cleared, and the projects' gate, all for the session's time left (session-cookies.ts). None for a token
 * that isn't a valid session. Append them last (appendCookies).
 */
export async function signedInCookies(token: string, secure: boolean): Promise<string[]> {
  const session = await readSessionToken(token);
  if (!session) return [];
  return signInCookies({ session: token, gate: await createGateToken(session), maxAge: secondsLeft(session.exp), secure, basePath: BASE_PATH });
}

/** The Set-Cookie values of signing out: the session everywhere it may be, and the gate. */
export function signedOutCookies(secure: boolean): string[] {
  return signOutCookies({ secure, basePath: BASE_PATH });
}
