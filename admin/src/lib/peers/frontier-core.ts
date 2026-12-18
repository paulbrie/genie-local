// The frontier bridge's rules, pure (frontier.test.ts): a peer key with the `frontier` scope reaches the frontier
// workers (private servers t1…t8, each a "frontier-worker" on TLS 1.3 with a mandatory client certificate) over plain
// HTTP with its key; the admin holds the client certificate. Exactly four calls pass, each to the worker's own path;
// what comes back is the worker's status and JSON, and nothing of where it lives (no address, host name, path or
// certificate detail ever leaves here: errors are words of our own). See AGENTS.md "Peers".

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** One call the bridge passes: its method, the worker's path, how long it may take, whether it's logged when it goes well. */
export type FrontierOp = { method: "GET" | "POST" | "DELETE"; op: "status" | "session" | "battle"; path: string; timeoutMs: number; body: boolean; logged: boolean };

/**
 * A battle can take up to an hour (the owner): 65 minutes, in every wait mode. In the plain one the proxies in front
 * decide first: nginx's proxy_read_timeout (300 s) and the hosting platform's edge cut an answer silent for longer.
 */
export const BATTLE_TIMEOUT_MS = 65 * 60_000;

export const FRONTIER_OPS: readonly FrontierOp[] = [
  { method: "GET", op: "status", path: "/v1/status", timeoutMs: 10_000, body: false, logged: false },
  { method: "POST", op: "session", path: "/v1/session", timeoutMs: 30_000, body: true, logged: true },
  { method: "DELETE", op: "session", path: "/v1/session", timeoutMs: 30_000, body: false, logged: true },
  { method: "POST", op: "battle", path: "/v1/battle", timeoutMs: BATTLE_TIMEOUT_MS, body: true, logged: false },
];

/** The call for a method and the last part of `/api/peer/frontier/<server>/v1/<op>`, or null (404). */
export function frontierOp(method: string, op: string): FrontierOp | null {
  return FRONTIER_OPS.find((o) => o.method === method.toUpperCase() && o.op === op) ?? null;
}

export const FRONTIER_LIMITS = {
  /** a request's body, both ways in */
  requestBytes: 1024 * 1024,
  /** what a worker answers, at most (streamed; cut past it) */
  answerBytes: 32 * 1024 * 1024,
  /** per key, in a minute: a worker's status; the pool (every worker's); sessions made or ended. Battles: none of ours. */
  statusPerMinute: 120,
  poolPerMinute: 30,
  sessionsPerMinute: 60,
  /** each worker's status, for the pool */
  poolTimeoutMs: 5_000,
} as const;

/** the session header, the one header passed in */
export const SESSION_HEADER = "x-frontier-session";
const SESSION_RE = /^[A-Za-z0-9-]{1,100}$/;

/** X-Frontier-Session as sent, if it is one's shape (a UUID; letters, digits and -), else null; undefined if absent. */
export function sessionOf(headers: Headers): string | null | undefined {
  const v = headers.get(SESSION_HEADER);
  if (v === null) return undefined;
  return SESSION_RE.test(v.trim()) ? v.trim() : null;
}

/** A worker's name as a peer gives it. */
export const SERVER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

// ─── Waiting for a battle: plain, stream, async ────────────────────────────
//
// A worker answers a battle with one JSON object at its end and nothing before, and a battle can take an hour, while
// every proxy in front of the admin cuts an answer that stays silent too long (nginx 300 s; the platform's edge: not
// known, maybe 60 s). So the peer picks how to wait, with X-Bridge-Wait on POST …/v1/battle:
//   plain (or none): the worker's status and body as they come (unchanged);
//   stream: 200 at once, application/x-ndjson, a line {"state":"running","elapsed":<s>} at once and every 15 s, then
//     ONE final line, the same object async's GET gives: {"state":"done","status":<the worker's>,"body":<its JSON>}
//     or {"state":"failed","status":502|504,"error":{code,message}} (the worker's answer never came);
//   async: 202 {job} at once; GET …/v1/battle/<job>: 202 {"state":"running"} until that final object, 200.
// NDJSON rather than JSON behind leading whitespace: the HTTP status is spent (200) before the worker answers, so a
// client has to read the real one from the body either way; one object a line is read with any line reader and
// JSON.parse, the heartbeats say how long it has run, a stream cut short is plain to see (no final line), and the
// final line is the very object the async mode returns.

/** the request header that picks the mode */
export const WAIT_HEADER = "x-bridge-wait";
export type WaitMode = "plain" | "stream" | "async";

/** X-Bridge-Wait as sent: none (or "plain") is plain; another word than the three, null (400). */
export function waitModeOf(headers: Headers): WaitMode | null {
  const v = (headers.get(WAIT_HEADER) ?? "").trim().toLowerCase();
  if (v === "" || v === "plain") return "plain";
  return v === "stream" || v === "async" ? v : null;
}

export const FRONTIER_WAIT = {
  /** a heartbeat line in stream mode this often: well under any proxy's idle limit we know of (60 s and up) */
  heartbeatMs: 15_000,
  /** stream and async hold the worker's whole answer to wrap it: this much at most (the plain mode streams 32 MiB) */
  answerBytes: 4 * 1024 * 1024,
  /** a finished job's outcome is kept this long */
  keepMs: 30 * 60_000,
  /** async jobs a key may hold, running or finished and not read yet */
  jobsPerKey: 64,
  /** outcomes already read once, all keys together, past which the oldest of them go (they then read "expired") */
  readKeptBytes: 64 * 1024 * 1024,
  /** a key's GETs of its jobs, in a minute */
  pollsPerMinute: 600,
  /** what a running job's answer suggests between two polls */
  pollAfterSeconds: 10,
} as const;

/** One line of the stream: JSON on one line, then a newline. */
export const ndjsonLine = (v: unknown) => `${JSON.stringify(v)}\n`;

/**
 * The outcome of a battle the worker answered, as one line of JSON text: `{"state":"done","status":…,"body":…}`. A
 * JSON answer goes in as the worker wrote it (its numbers never re-read, so a 64-bit id stays exact): a raw newline in
 * valid JSON can only be whitespace between tokens, so they become spaces and the object stays on one line. An empty
 * answer is `"body":null`; one that isn't JSON is `"body":null,"text":"…"`.
 */
export function doneText(status: number, text: string): string {
  const head = `{"state":"done","status":${Math.trunc(status)},"body":`;
  const t = text.trim();
  if (!t) return `${head}null}`;
  try {
    JSON.parse(t);
  } catch {
    return `${head}null,"text":${JSON.stringify(text)}}`;
  }
  return `${head}${t.replace(/[\r\n]+/g, " ")}}`;
}

/** A battle whose answer never came (refused, timed out, cut, too large), as one line of JSON text. */
export const failedText = (f: { status: number; code: string; message: string }) => JSON.stringify({ state: "failed", status: f.status, error: { code: f.code, message: f.message } });

// ─── Async jobs' ids ────────────────────────────────────────────────────────
//
// `fj_` and 40 bytes, base64url: the process that made it (8 random bytes drawn at its start), 16 random bytes, and 16
// of an HMAC over those, the key's id and the server, under a secret that outlives a restart (derived from
// APP_ENC_KEY). So nobody guesses one; another key's job, or one asked for under another server, is a plain 404; and
// after a restart the admin still knows a job was this key's and made by an earlier process, gone with it: "lost".

export const JOB_ID_RE = /^fj_[A-Za-z0-9_-]{54}$/;

const jobMac = (secret: Buffer, keyId: number, server: string, head: Buffer) =>
  createHmac("sha256", secret).update(`fj1|${keyId}|${server}|`).update(head).digest().subarray(0, 16);

/** A new job id for this key, server and process. */
export function newJobId(secret: Buffer, boot: Buffer, keyId: number, server: string, random: (n: number) => Buffer = randomBytes): string {
  const head = Buffer.concat([boot.subarray(0, 8), random(16)]);
  return `fj_${Buffer.concat([head, jobMac(secret, keyId, server, head)]).toString("base64url")}`;
}

/** Whether `id` is one made for this key and server (else null: unknown to it), and by which process. */
export function jobOrigin(id: string, secret: Buffer, keyId: number, server: string): { boot: Buffer } | null {
  if (!JOB_ID_RE.test(id)) return null;
  const raw = Buffer.from(id.slice(3), "base64url");
  if (raw.length !== 40) return null;
  const head = raw.subarray(0, 24);
  if (!timingSafeEqual(raw.subarray(24), jobMac(secret, keyId, server, head))) return null;
  return { boot: Buffer.from(head.subarray(0, 8)) };
}

/** The three ways to wait for a battle, for GET /api/peer and the pool (`at`: …/api/peer). */
export function battleModes(at: string) {
  const battleMinutes = BATTLE_TIMEOUT_MS / 60_000;
  const battle = `${at}/frontier/<server>/v1/battle`;
  return {
    header: "X-Bridge-Wait: plain | stream | async (on POST …/v1/battle only; none is plain)",
    plain: `The worker's own status and JSON when it answers. The bridge waits ${battleMinutes} minutes, but the proxies in front of this server cut an answer that stays silent longer than theirs (one of them after 300 s; another's limit isn't known), so use it only for short battles.`,
    stream: `200 at once, Content-Type application/x-ndjson, one JSON object a line: {"state":"running","elapsed":<seconds>} at once and every ${FRONTIER_WAIT.heartbeatMs / 1000} s, then exactly one final line: {"state":"done","status":<the worker's HTTP status>,"body":<its JSON>} or {"state":"failed","status":502|504,"error":{"code","message"}} (the worker's answer never came: it may or may not have run the battle). No final line: the connection was cut. Leaving closes the bridge's call to the worker; whether the worker then drops the battle isn't in its documentation (DELETE …/v1/session cancels a session's outstanding tasks).`,
    async: `202 {"job","state":"running","since","poll"} at once (Location: the poll address); GET ${battle}/<job> → 202 {"state":"running"} (poll every ${FRONTIER_WAIT.pollAfterSeconds} s or so), then 200 with the same final object as stream's ("done" or "failed"), kept ${FRONTIER_WAIT.keepMs / 60_000} minutes; 200 {"state":"lost"} if this server restarted meanwhile (the outcome is gone), {"state":"expired"} once it's no longer kept; 404 for another key's job. At most ${FRONTIER_WAIT.jobsPerKey} jobs a key, running or finished and not read yet (429).`,
    limits: `${battleMinutes} minutes a battle in every mode; in stream and async the worker's answer is ${FRONTIER_WAIT.answerBytes / (1024 * 1024)} MiB at most.`,
    workerSession:
      "A worker's session ends after 10 idle minutes. Whether a battle under way counts as activity isn't documented (asked of the worker's author); until it is, a GET …/v1/status with X-Frontier-Session every few minutes during a long battle is cheap, though whether that counts isn't documented either.",
  };
}

export type FrontierServer = { name: string; host: string; ip: string; port: number };
export type Inventory = { servers: FrontierServer[]; cert: string; key: string; ca: string; version: string | null };

const HOST_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const IPV6_RE = /^[0-9a-f:]{2,39}$/i;

/**
 * `inventory.json`: `{ servers: { t1: { host, ip, port } … }, cert, key, ca, version }`, checked, or why not (in words
 * that name no value from it).
 */
export function parseInventory(json: unknown): Inventory | { error: string } {
  if (!json || typeof json !== "object" || Array.isArray(json)) return { error: "the inventory isn't a JSON object" };
  const j = json as Record<string, unknown>;
  for (const f of ["cert", "key", "ca"] as const) {
    if (typeof j[f] !== "string" || !(j[f] as string).startsWith("/") || (j[f] as string).includes("\0")) return { error: `the inventory's "${f}" isn't an absolute path` };
  }
  if (!j.servers || typeof j.servers !== "object" || Array.isArray(j.servers)) return { error: 'the inventory has no "servers"' };
  const servers: FrontierServer[] = [];
  for (const [name, v] of Object.entries(j.servers as Record<string, unknown>)) {
    const s = v as Record<string, unknown> | null;
    if (!SERVER_NAME_RE.test(name) || !s || typeof s !== "object") return { error: "a server in the inventory has a name or entry of another shape" };
    const port = s.port === undefined ? 8443 : s.port;
    if (typeof s.host !== "string" || !HOST_RE.test(s.host) || typeof s.ip !== "string" || !(IPV4_RE.test(s.ip) || IPV6_RE.test(s.ip)) || !Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) {
      return { error: `server ${name} in the inventory needs a host name, an ip and a port` };
    }
    servers.push({ name, host: s.host, ip: s.ip, port: port as number });
  }
  if (!servers.length) return { error: "the inventory lists no server" };
  servers.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
  return { servers, cert: j.cert as string, key: j.key as string, ca: j.ca as string, version: typeof j.version === "string" ? j.version : null };
}

/** Why a call to a worker failed, in our words (never the error's own, which names the address), and the status. */
export function upstreamFailure(e: unknown, server: string): { status: 502 | 504; code: string; message: string } {
  const err = e as { code?: unknown; name?: unknown } | null;
  const code = typeof err?.code === "string" ? err.code : "";
  if (code === "FRONTIER_TIMEOUT" || code === "ETIMEDOUT" || code === "ESOCKETTIMEDOUT") return { status: 504, code: "upstream_timeout", message: `${server} didn't answer in time.` };
  if (err?.name === "AbortError" || code === "ABORT_ERR") return { status: 502, code: "upstream_aborted", message: `The call to ${server} was cut off.` };
  if (code === "FRONTIER_TOO_LARGE") return { status: 502, code: "upstream_too_large", message: `${server}'s answer was too large.` };
  if (code === "ECONNREFUSED") return { status: 502, code: "upstream_refused", message: `${server} refused the connection (its worker may be down).` };
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "ENOTFOUND" || code === "EAI_AGAIN") return { status: 502, code: "upstream_unreachable", message: `${server} can't be reached from here.` };
  if (code === "ECONNRESET" || code === "EPIPE" || code === "UND_ERR_SOCKET") return { status: 502, code: "upstream_reset", message: `${server} closed the connection.` };
  if (/^(ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|ERR_OSSL)/.test(code) || code === "HOSTNAME_MISMATCH") {
    return { status: 502, code: "upstream_tls", message: `${server}'s TLS handshake failed (its certificate or ours wasn't accepted).` };
  }
  return { status: 502, code: "upstream_error", message: `${server} couldn't be reached.` };
}

/** What may go back of a worker's answer: its content type if it's a plain one, else JSON's. */
export function answerContentType(v: string | undefined | null): string {
  return v && /^[\w.+-]+\/[\w.+-]+(?:\s*;\s*charset=[\w-]+)?$/i.test(v.trim()) ? v.trim() : "application/json";
}

/**
 * For the pool's summary (our own words around the workers' statuses): any of the inventory's addresses, host names
 * and paths that a worker's status might hold, masked.
 */
export function scrubInventory(text: string, inv: Inventory): string {
  const secrets = [...inv.servers.flatMap((s) => [s.ip, s.host]), inv.cert, inv.key, inv.ca].filter((v) => v.length >= 3).sort((a, b) => b.length - a.length);
  let out = text;
  for (const v of secrets) out = out.split(v).join("•••");
  return out;
}
