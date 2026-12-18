// The frontier bridge's rules, pure (frontier.test.ts): a peer key with the `frontier` scope reaches the frontier
// workers (private servers the owner runs, each a "frontier-worker" on TLS 1.3 with a mandatory client certificate)
// over plain HTTP with its key; the admin holds the client certificate. Exactly four calls pass, each to the worker's
// own path; what comes back is the worker's status and JSON, and nothing of where it lives (no address, host name,
// path or certificate detail ever leaves here: errors are words of our own). The pool, the switch and the battle limit
// are inventory.json's (the Frontier page writes it), what a key may use is its grant. See AGENTS.md "Peers".

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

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

/** The three ways to wait for a battle, for GET /api/peer and the pool (`at`: …/api/peer; the limit the page set). */
export function battleModes(at: string, battleMinutes: number = BATTLE_TIMEOUT_MS / 60_000) {
  const battle = `${at}/frontier/<server>/v1/battle`;
  return {
    header: "X-Bridge-Wait: plain | stream | async (on POST …/v1/battle only; none is plain)",
    plain: `The worker's own status and JSON when it answers. The bridge waits ${battleMinutes} minutes, but the proxies in front of this server cut an answer that stays silent longer than theirs (one of them after 300 s; another's limit isn't known), so use it only for short battles.`,
    stream: `200 at once, Content-Type application/x-ndjson, one JSON object a line: {"state":"running","elapsed":<seconds>} at once and every ${FRONTIER_WAIT.heartbeatMs / 1000} s, then exactly one final line: {"state":"done","status":<the worker's HTTP status>,"body":<its JSON>} or {"state":"failed","status":502|504,"error":{"code","message"}} (the worker's answer never came: it may or may not have run the battle). No final line: the connection was cut. Leaving closes the bridge's call to the worker; whether the worker then drops the battle isn't in its documentation (DELETE …/v1/session cancels a session's outstanding tasks).`,
    async: `202 {"job","state":"running","since","poll"} at once (Location: the poll address); GET ${battle}/<job> → 202 {"state":"running"} (poll every ${FRONTIER_WAIT.pollAfterSeconds} s or so), then 200 with the same final object as stream's ("done" or "failed"), kept ${FRONTIER_WAIT.keepMs / 60_000} minutes; 200 {"state":"lost"} if this server restarted meanwhile (the outcome is gone), {"state":"expired"} once it's no longer kept; 404 for another key's job. At most ${FRONTIER_WAIT.jobsPerKey} jobs a key, running or finished and not read yet (429).`,
    idempotencyKey: `Optional on an async POST ${battle}: Idempotency-Key: <1 to 128 letters, digits, . _ : ->. The same key again, from this API key on the same worker, while its job is known (running, or within the ${FRONTIER_WAIT.keepMs / 60_000} minutes after it ended) answers that same job, never a second battle: 202 {"job","state":"running","since","poll","repeated":true}, or 200 {"job","state":"done"|"failed"|"expired","since","finishedAt","poll","repeated":true} once it ended (GET the poll address for its outcome). The same key with another body (compared byte for byte, by its SHA-256): 409 idempotency_mismatch. Keys are per worker: the same one on another worker is another battle. Plain and stream ignore it (a repeat of those is another battle). Kept in this server's memory, as the jobs are: after a restart the key is forgotten too.`,
    jobs: `GET ${battle} (no job): this key's own async battles on that worker, newest first: {"server","jobs":[{"job","state":"running"|"done"|"failed"|"expired","since","elapsed" while running or "finishedAt","idempotencyKey","read","poll"}]}, never an outcome; what this server's memory keeps (a restart forgets them all; "expired": its outcome was dropped for room before its ${FRONTIER_WAIT.keepMs / 60_000} minutes). Counted with the job polls. To find a job whose 202 never arrived.`,
    limits: `${battleMinutes} minutes a battle in every mode; in stream and async the worker's answer is ${FRONTIER_WAIT.answerBytes / (1024 * 1024)} MiB at most.`,
    workerSession:
      "A worker's session ends after 10 idle minutes. Whether a battle under way counts as activity isn't documented (asked of the worker's author); until it is, a GET …/v1/status with X-Frontier-Session every few minutes during a long battle is cheap, though whether that counts isn't documented either.",
  };
}

// ─── The pool, the switch and the battle limit: inventory.json ─────────────
//
// One JSON file in the bridge's folder (FRONTIER_BRIDGE_DIR, else ~/.config/frontier-bridge), beside the certificates
// it names, written atomically by the Frontier page (frontier-admin.ts) and read by the bridge at each request:
//   { "servers": { "<name>": { "host": <the name its certificate has>, "ip": <where to connect>, "port": 8443,
//                              "note": "…", "enabled": true } … },
//     "cert": <the bridge's certificate>, "key": <its key>, "ca": <the workers' CA>, "version": …,
//     "bridge": { "enabled": true, "battleMinutes": 65 } }
// The shape a hand-made inventory had before the page (no note, enabled or bridge) reads as it worked then: every
// worker enabled, the bridge on. A file the page starts has the bridge off until it is switched on.

/** A worker as the bridge calls it: `host` is the name its certificate is checked against, `ip` where to connect. */
export type FrontierServer = { name: string; host: string; ip: string; port: number; enabled: boolean; note: string | null };
export type BridgeSettings = { enabled: boolean; battleMinutes: number };
export type FrontierConfig = { servers: FrontierServer[]; cert: string | null; key: string | null; ca: string | null; version: string | null; bridge: BridgeSettings };
export type Inventory = FrontierConfig & { cert: string; key: string; ca: string };

/** A battle's time limit, in minutes (the Frontier page's Bridge): 65 unless set. */
export const BATTLE_MINUTES = { min: 1, max: 240, default: BATTLE_TIMEOUT_MS / 60_000 } as const;
/** workers in one pool, at most */
export const POOL_MAX = 256;
export const NOTE_MAX = 200;

const HOST_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

/** An IP address, or a DNS name: where a worker is, or the name its certificate has. */
export const isHostOrIp = (s: string) => isIP(s) !== 0 || HOST_RE.test(s);

const absolutePath = (v: unknown): v is string => typeof v === "string" && v.startsWith("/") && !v.includes("\0") && v.length < 1024;

/** A note as kept: one line, no control characters, 200 characters at most. */
export const keptNote = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const t = v.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, NOTE_MAX);
  return t || null;
};

/**
 * inventory.json as the Frontier page reads it: the pool (possibly empty), the paths of the certificate files (null
 * where none is named), the switch and the battle limit; or why not, in words that name no value from it.
 */
export function parseConfig(json: unknown): FrontierConfig | { error: string } {
  if (!json || typeof json !== "object" || Array.isArray(json)) return { error: "the inventory isn't a JSON object" };
  const j = json as Record<string, unknown>;
  const paths: Record<"cert" | "key" | "ca", string | null> = { cert: null, key: null, ca: null };
  for (const f of ["cert", "key", "ca"] as const) {
    if (j[f] === undefined || j[f] === null) continue;
    if (!absolutePath(j[f])) return { error: `the inventory's "${f}" isn't an absolute path` };
    paths[f] = j[f] as string;
  }
  if (j.servers !== undefined && (!j.servers || typeof j.servers !== "object" || Array.isArray(j.servers))) return { error: 'the inventory\'s "servers" isn\'t an object' };
  const servers: FrontierServer[] = [];
  for (const [name, v] of Object.entries((j.servers ?? {}) as Record<string, unknown>)) {
    const s = v as Record<string, unknown> | null;
    if (!SERVER_NAME_RE.test(name) || !s || typeof s !== "object" || Array.isArray(s)) return { error: "a server in the inventory has a name or entry of another shape" };
    const port = s.port === undefined ? 8443 : s.port;
    const host = s.host ?? s.ip;
    if (typeof s.ip !== "string" || !isHostOrIp(s.ip) || typeof host !== "string" || !isHostOrIp(host) || !Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) {
      return { error: `server ${name} in the inventory needs an address, a host name and a port` };
    }
    if (s.enabled !== undefined && typeof s.enabled !== "boolean") return { error: `server ${name}'s "enabled" isn't true or false` };
    servers.push({ name, host, ip: s.ip, port: port as number, enabled: s.enabled !== false, note: keptNote(s.note) });
  }
  if (servers.length > POOL_MAX) return { error: `the inventory lists more than ${POOL_MAX} servers` };
  servers.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
  // (no "bridge": an inventory made by hand before the page, which was in use as it is)
  let bridge: BridgeSettings = { enabled: true, battleMinutes: BATTLE_MINUTES.default };
  if (j.bridge !== undefined) {
    const b = j.bridge as Record<string, unknown> | null;
    if (!b || typeof b !== "object" || Array.isArray(b)) return { error: 'the inventory\'s "bridge" isn\'t an object' };
    const minutes = b.battleMinutes === undefined ? BATTLE_MINUTES.default : b.battleMinutes;
    if (typeof b.enabled !== "boolean") return { error: 'the inventory\'s "bridge.enabled" isn\'t true or false' };
    if (!Number.isInteger(minutes) || (minutes as number) < BATTLE_MINUTES.min || (minutes as number) > BATTLE_MINUTES.max) {
      return { error: `the inventory's "bridge.battleMinutes" isn't ${BATTLE_MINUTES.min} to ${BATTLE_MINUTES.max}` };
    }
    bridge = { enabled: b.enabled, battleMinutes: minutes as number };
  }
  return { servers, ...paths, version: typeof j.version === "string" ? j.version.slice(0, 200) : null, bridge };
}

/**
 * inventory.json as the bridge needs it: parseConfig's, with the three certificate files named. Its servers are all
 * of them; the bridge offers only the enabled ones.
 */
export function parseInventory(json: unknown): Inventory | { error: string } {
  const c = parseConfig(json);
  if ("error" in c) return c;
  for (const f of ["cert", "key", "ca"] as const) if (!c[f]) return { error: `the inventory's "${f}" isn't an absolute path` };
  return c as Inventory;
}

/** The text of inventory.json for a config (an older build reads it too: host, ip and port are where they were). */
export function configJson(c: FrontierConfig): string {
  const servers: Record<string, unknown> = {};
  for (const s of [...c.servers].sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }))) {
    servers[s.name] = { host: s.host, ip: s.ip, port: s.port, ...(s.note ? { note: s.note } : {}), enabled: s.enabled };
  }
  return `${JSON.stringify({ servers, cert: c.cert, key: c.key, ca: c.ca, version: c.version, bridge: c.bridge }, null, 2)}\n`;
}

/** What the Frontier page sends for a worker. */
export type WorkerInput = { name?: unknown; address?: unknown; tlsName?: unknown; port?: unknown; note?: unknown; enabled?: unknown };

/**
 * A worker as typed on the page, checked: a name ([a-z0-9-], the only thing of it an outside agent sees, not one the
 * pool has unless it is the one being edited), its address (an IP or a DNS name), the name its certificate has
 * (optional: the address), a port (8443 unless given), a note. A name can't be changed (grants name it): remove and add.
 */
export function workerInput(input: WorkerInput, pool: readonly FrontierServer[], editing?: string): FrontierServer | { error: string } {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (editing !== undefined && name !== editing) return { error: "A worker's name can't be changed: remove it and add it again under the new name." };
  if (!SERVER_NAME_RE.test(name)) return { error: "A name is 1 to 32 of a-z, 0-9 and -, starting with a letter or a digit." };
  if (editing === undefined && pool.some((s) => s.name === name)) return { error: `The pool has a worker named ${name} already.` };
  if (editing === undefined && pool.length >= POOL_MAX) return { error: `A pool has ${POOL_MAX} workers at most.` };
  const address = typeof input.address === "string" ? input.address.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1") : "";
  if (!address || !isHostOrIp(address)) return { error: "The address is the worker's private IP address or host name (no port, no scheme)." };
  const tls = typeof input.tlsName === "string" ? input.tlsName.trim().toLowerCase() : "";
  if (tls && !isHostOrIp(tls)) return { error: "The certificate's name is a host name (or an IP address) as its certificate names it." };
  const port = input.port === undefined || input.port === null || input.port === "" ? 8443 : Number(input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: "The port is a whole number from 1 to 65535." };
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") return { error: '"enabled" is true or false.' };
  return { name, ip: address, host: tls || address, port, note: keptNote(input.note), enabled: input.enabled !== false };
}

/** A battle's limit as typed, or why not. */
export function battleMinutesInput(v: unknown): number | { error: string } {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < BATTLE_MINUTES.min || n > BATTLE_MINUTES.max) {
    return { error: `A battle's limit is ${BATTLE_MINUTES.min} to ${BATTLE_MINUTES.max} minutes.` };
  }
  return n;
}

// ─── What a key may use: its grant ──────────────────────────────────────────
//
// peer_keys.frontier_grant (migration 0045, jsonb, not declared in schema.ts): which workers (all, or some by name)
// and which calls (the status only, or sessions and battles too). None (null: a key given the scope before 0045, or by
// the CLI's `key scope … add frontier`) is everything, as the scope meant before; a key the page gives the scope starts
// at the status only, on every worker (the owner: a first grant is "status only"). A worker not granted is a 404, as
// one that doesn't exist, so a key never learns the names of the others; a call not granted on a granted worker, 403.

export type FrontierGrant = { workers: "all" | string[]; calls: "status" | "all" };
export const LEGACY_GRANT: FrontierGrant = { workers: "all", calls: "all" };
export const FIRST_GRANT: FrontierGrant = { workers: "all", calls: "status" };
const NO_GRANT: FrontierGrant = { workers: [], calls: "status" };

/** A key's grant as stored: none is everything (before 0045, or the CLI); one of another shape is nothing. */
export function parseGrant(v: unknown): FrontierGrant {
  if (v === null || v === undefined) return LEGACY_GRANT;
  const g = grantInput(v);
  return "error" in g ? NO_GRANT : g;
}

/** A grant as the page sends it, checked: workers "all" or a list of names (64 at most), calls "status" or "all". */
export function grantInput(v: unknown): FrontierGrant | { error: string } {
  if (!v || typeof v !== "object" || Array.isArray(v)) return { error: "A grant names its workers and its calls." };
  const { workers, calls } = v as { workers?: unknown; calls?: unknown };
  if (calls !== "status" && calls !== "all") return { error: 'Calls are "status" or "all".' };
  if (workers === "all") return { workers: "all", calls };
  if (!Array.isArray(workers) || workers.length > POOL_MAX || !workers.every((w) => typeof w === "string" && SERVER_NAME_RE.test(w))) {
    return { error: "Workers are all, or a list of the pool's names." };
  }
  return { workers: [...new Set(workers as string[])].sort((a, b) => a.localeCompare(b, "en", { numeric: true })), calls };
}

export const grantAllowsWorker = (g: FrontierGrant, name: string) => g.workers === "all" || g.workers.includes(name);
export const grantAllowsCall = (g: FrontierGrant, op: FrontierOp["op"]) => g.calls === "all" || op === "status";

/** A grant in words, for GET /api/peer and the page. */
export function grantWords(g: FrontierGrant): { workers: string; calls: string } {
  return {
    workers: g.workers === "all" ? "every worker of the pool" : g.workers.length ? g.workers.join(", ") : "none",
    calls: g.calls === "all" ? "status, sessions and battles" : "status only",
  };
}

// ─── A worker's check, for the Frontier page (an admin's eyes: more than a peer is told) ─

export type CheckKind = "refused" | "timeout" | "unreachable" | "certificate" | "our-certificate" | "reset" | "error";

/** Why a worker's status couldn't be read, in plain words for the server's admin (who may see where it is). */
export function checkFailure(e: unknown, w: Pick<FrontierServer, "host" | "port">): { kind: CheckKind; words: string } {
  const err = e as { code?: unknown } | null;
  const code = typeof err?.code === "string" ? err.code : "";
  if (code === "ECONNREFUSED") return { kind: "refused", words: `Refused: nothing listens on port ${w.port} there (is the worker running?).` };
  if (code === "FRONTIER_TIMEOUT" || code === "ETIMEDOUT") return { kind: "timeout", words: "Timeout: no answer (a firewall in the way, or the wrong address)." };
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return { kind: "unreachable", words: "Unreachable from this server (no route to that address)." };
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return { kind: "unreachable", words: "That host name doesn't resolve here." };
  if (code === "CERT_HAS_EXPIRED") return { kind: "certificate", words: "Certificate not accepted: the worker's certificate has expired." };
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID" || code === "HOSTNAME_MISMATCH") {
    return { kind: "certificate", words: `Certificate not accepted: the worker's certificate doesn't name ${w.host}.` };
  }
  if (/^(UNABLE_TO_|DEPTH_ZERO_SELF_SIGNED|SELF_SIGNED_CERT|CERT_)/.test(code)) {
    return { kind: "certificate", words: "Certificate not accepted: the worker's certificate isn't signed by the workers' CA." };
  }
  if (/ALERT_(CERTIFICATE_REQUIRED|BAD_CERTIFICATE|UNKNOWN_CA|CERTIFICATE_UNKNOWN|ACCESS_DENIED|DECRYPT_ERROR|CERTIFICATE_EXPIRED|UNSUPPORTED_CERTIFICATE)/.test(code)) {
    return { kind: "our-certificate", words: "The worker didn't accept the bridge's certificate (does it trust this server's coordinator CA?)." };
  }
  if (/WRONG_VERSION_NUMBER|PROTOCOL_VERSION|UNSUPPORTED_PROTOCOL|PACKET_LENGTH_TOO_LONG/.test(code)) {
    return { kind: "error", words: "It doesn't speak TLS 1.3 on that port (is it the worker?)." };
  }
  if (/^(ERR_TLS_|ERR_SSL_|ERR_OSSL)/.test(code)) return { kind: "certificate", words: "The TLS handshake failed (a certificate wasn't accepted)." };
  if (code === "ECONNRESET" || code === "EPIPE" || code === "UND_ERR_SOCKET") {
    return { kind: "reset", words: "It closed the connection (it may not have accepted the bridge's certificate)." };
  }
  if (code === "FRONTIER_TOO_LARGE") return { kind: "error", words: "Its answer was too large to be a status." };
  return { kind: "error", words: "It couldn't be reached." };
}

/** What the page shows of a worker's status (GET /v1/status: version, capacity, active, count, busy, completed, uptime). */
export type WorkerStatus = { version: string | null; capacity: number | null; busy: number | null; active: boolean | number | null; completed: number | null; uptime: number | null };

export function workerStatusOf(json: unknown): WorkerStatus {
  const j = (json && typeof json === "object" && !Array.isArray(json) ? json : {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    version: typeof j.version === "string" ? j.version.slice(0, 80) : null,
    capacity: num(j.capacity),
    busy: num(j.busy),
    active: typeof j.active === "boolean" ? j.active : num(j.active),
    completed: num(j.completed),
    uptime: num(j.uptime),
  };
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
