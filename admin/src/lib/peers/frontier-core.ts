// The frontier bridge's rules, pure (frontier.test.ts): a peer key with the `frontier` scope reaches the frontier
// workers (private servers t1…t8, each a "frontier-worker" on TLS 1.3 with a mandatory client certificate) over plain
// HTTP with its key; the admin holds the client certificate. Exactly four calls pass, each to the worker's own path;
// what comes back is the worker's status and JSON, and nothing of where it lives (no address, host name, path or
// certificate detail ever leaves here: errors are words of our own). See AGENTS.md "Peers".

/** One call the bridge passes: its method, the worker's path, how long it may take, whether it's logged when it goes well. */
export type FrontierOp = { method: "GET" | "POST" | "DELETE"; op: "status" | "session" | "battle"; path: string; timeoutMs: number; body: boolean; logged: boolean };

/** a battle can take minutes: the route's own limit (maxDuration) and nginx's in front are the ones that matter */
export const BATTLE_TIMEOUT_MS = 15 * 60_000;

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
