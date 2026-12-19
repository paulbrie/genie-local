// The Armata bridge's rules, pure (armata.test.ts): a peer key with the `armata` scope reaches Armata's battle workers
// (a worker on a training server, TLS 1.3 with a mandatory client certificate on its private address; written by the
// outside agent, to the contract agreed in its thread) over plain HTTP with its key, as the frontier bridge reaches
// its own workers (frontier-core.ts, whose rules and words this reuses). Exactly two of the worker's calls pass, GET
// v1/status and POST v1/battle, stateless (no session, no header passed in). The pool, the switch and the battle
// limit are armata.json's (by hand: no page yet); what a key may use is its grant, `peer_keys.armata_grant` (0051),
// and none is nothing. See AGENTS.md "Peers".

import { createHmac, randomBytes } from "node:crypto";

import {
  BATTLE_MINUTES,
  FRONTIER_WAIT,
  grantInput,
  isHostOrIp,
  keptNote,
  POOL_MAX,
  SERVER_NAME_RE,
  type FrontierOp,
  type FrontierServer,
  type Inventory,
} from "./frontier-core";

/** A battle's limit, in minutes (armata.json's `bridge.battleMinutes`): 30 unless set, 1 to 240. */
export const ARMATA_BATTLE_MINUTES = { min: BATTLE_MINUTES.min, max: BATTLE_MINUTES.max, default: 30 } as const;

/** Where an Armata worker listens unless armata.json says otherwise. */
export const ARMATA_PORT = 8444;

export const ARMATA_OPS: readonly FrontierOp[] = [
  { method: "GET", op: "status", path: "/v1/status", timeoutMs: 10_000, body: false, logged: false },
  { method: "POST", op: "battle", path: "/v1/battle", timeoutMs: ARMATA_BATTLE_MINUTES.default * 60_000, body: true, logged: false },
];

/** The call for a method and the last part of `/api/peer/armata/<server>/v1/<op>`, or null (404). */
export function armataOp(method: string, op: string): FrontierOp | null {
  return ARMATA_OPS.find((o) => o.method === method.toUpperCase() && o.op === op) ?? null;
}

export const ARMATA_LIMITS = {
  /** a battle's request, as sent */
  requestBytes: 1024 * 1024,
  /** a worker's answer, held whole in every mode (FRONTIER_WAIT's, which stream and async hold to) */
  answerBytes: FRONTIER_WAIT.answerBytes,
  /** per key, in a minute: a worker's status; the pool; battles sent (every way to wait); a job's GET or the list */
  statusPerMinute: 120,
  poolPerMinute: 30,
  battlesPerMinute: 60,
  pollsPerMinute: 600,
  /** async battles a key may hold, running or finished and not read yet */
  jobsPerKey: 16,
  /** each worker's status, for the pool */
  poolTimeoutMs: 5_000,
} as const;

/**
 * The secret each bridge's async job ids are signed under (frontier-core.ts' newJobId): derived from APP_ENC_KEY under
 * a label of the bridge's own, so the same across restarts (an earlier process's job reads "lost") and never the
 * other bridge's (its job id is a 404 here); without APP_ENC_KEY, this process's own.
 */
export const JOBS_SECRET_LABEL = { frontier: "frontier-bridge-jobs", armata: "armata-bridge-jobs" } as const;
export const jobsSecret = (enc: string | undefined, bridge: keyof typeof JOBS_SECRET_LABEL): Buffer =>
  enc ? createHmac("sha256", enc).update(JOBS_SECRET_LABEL[bridge]).digest() : randomBytes(32);

// ─── The pool, the switch and the battle limit: armata.json ────────────────
//
// One JSON file in the bridge's folder (FRONTIER_BRIDGE_DIR, else ~/.config/frontier-bridge), beside the frontier
// bridge's inventory.json and the certificates, made by hand and read at each request:
//   { "servers": { "<name>": { "host": <the name its certificate has>, "ip": <where to connect>, "port": 8444,
//                              "note": "…", "enabled": true } … },
//     "bridge": { "enabled": true, "battleMinutes": 30 },
//     "cert": …, "key": …, "ca": … }   (optional: the frontier bridge's own files unless named)
// Unlike inventory.json there is no hand-made shape from before: without "bridge" the file isn't one of ours.

/** The certificate files the frontier bridge's folder holds, used unless armata.json names others. */
export type CertFiles = { cert: string; key: string; ca: string };

const absolutePath = (v: unknown): v is string => typeof v === "string" && v.startsWith("/") && !v.includes("\0") && v.length < 1024;

/**
 * armata.json as the bridge needs it (the frontier bridge's Inventory: its call and its scrub take it as is), or why
 * not, in words that name no value from it.
 */
export function parseArmataConfig(json: unknown, defaults: CertFiles): Inventory | { error: string } {
  if (!json || typeof json !== "object" || Array.isArray(json)) return { error: "armata.json isn't a JSON object" };
  const j = json as Record<string, unknown>;
  const files: CertFiles = { ...defaults };
  for (const f of ["cert", "key", "ca"] as const) {
    if (j[f] === undefined || j[f] === null) continue;
    if (!absolutePath(j[f])) return { error: `armata.json's "${f}" isn't an absolute path` };
    files[f] = j[f] as string;
  }
  if (j.servers !== undefined && (!j.servers || typeof j.servers !== "object" || Array.isArray(j.servers))) return { error: 'armata.json\'s "servers" isn\'t an object' };
  const servers: FrontierServer[] = [];
  for (const [name, v] of Object.entries((j.servers ?? {}) as Record<string, unknown>)) {
    const s = v as Record<string, unknown> | null;
    if (!SERVER_NAME_RE.test(name) || !s || typeof s !== "object" || Array.isArray(s)) return { error: "a server in armata.json has a name or entry of another shape" };
    const port = s.port === undefined ? ARMATA_PORT : s.port;
    const host = s.host ?? s.ip;
    if (typeof s.ip !== "string" || !isHostOrIp(s.ip) || typeof host !== "string" || !isHostOrIp(host) || !Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) {
      return { error: `server ${name} in armata.json needs an address, a host name and a port` };
    }
    if (s.enabled !== undefined && typeof s.enabled !== "boolean") return { error: `server ${name}'s "enabled" isn't true or false` };
    servers.push({ name, host, ip: s.ip, port: port as number, enabled: s.enabled !== false, note: keptNote(s.note) });
  }
  if (servers.length > POOL_MAX) return { error: `armata.json lists more than ${POOL_MAX} servers` };
  servers.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
  const b = j.bridge as Record<string, unknown> | null | undefined;
  if (!b || typeof b !== "object" || Array.isArray(b)) return { error: 'armata.json\'s "bridge" isn\'t an object' };
  if (typeof b.enabled !== "boolean") return { error: 'armata.json\'s "bridge.enabled" isn\'t true or false' };
  const minutes = b.battleMinutes === undefined ? ARMATA_BATTLE_MINUTES.default : b.battleMinutes;
  if (!Number.isInteger(minutes) || (minutes as number) < ARMATA_BATTLE_MINUTES.min || (minutes as number) > ARMATA_BATTLE_MINUTES.max) {
    return { error: `armata.json's "bridge.battleMinutes" isn't ${ARMATA_BATTLE_MINUTES.min} to ${ARMATA_BATTLE_MINUTES.max}` };
  }
  return { servers, ...files, version: null, bridge: { enabled: b.enabled, battleMinutes: minutes as number } };
}

// ─── What a key may use: its grant ──────────────────────────────────────────
//
// peer_keys.armata_grant (migration 0051, jsonb, not declared in schema.ts): which workers, by name (never "all"), and
// which calls (the status only, or battles too). None (null: the CLI's `key scope … add armata` alone, or a key before
// 0051) is NOTHING, unlike the frontier scope's legacy rule: every worker a 404, an empty pool. A worker not granted is
// a 404, as one that doesn't exist; a battle on a status-only grant, 403.

export type ArmataGrant = { workers: string[]; calls: "status" | "all" };
export const NO_ARMATA_GRANT: ArmataGrant = { workers: [], calls: "status" };

/** A key's grant as stored: none, or one of another shape, is nothing. */
export function parseArmataGrant(v: unknown): ArmataGrant {
  if (v === null || v === undefined) return NO_ARMATA_GRANT;
  const g = armataGrantInput(v);
  return "error" in g ? NO_ARMATA_GRANT : g;
}

/** A grant as the CLI gives it, checked: workers a list of names (a pool's 256 at most), calls "status" or "all". */
export function armataGrantInput(v: unknown): ArmataGrant | { error: string } {
  const workers = v && typeof v === "object" ? (v as { workers?: unknown }).workers : undefined;
  // (no "all", nor a worker named so: a grant reads the same to whoever reads it)
  if (workers === "all" || (Array.isArray(workers) && workers.includes("all"))) return { error: "An Armata grant names its workers: a list of names, never all." };
  const g = grantInput(v);
  return "error" in g ? g : { workers: g.workers as string[], calls: g.calls };
}

/** A grant in words, for GET /api/peer and the CLI. */
export function armataGrantWords(g: ArmataGrant): { workers: string; calls: string } {
  return { workers: g.workers.length ? g.workers.join(", ") : "none", calls: g.calls === "all" ? "status and battles" : "status only" };
}

// ─── What a key with the scope is told (GET /api/peer, the pool) ────────────

/** The three ways to wait for a battle, as the frontier bridge's (`at`: …/api/peer; the limit armata.json set). */
export function armataBattleModes(at: string, battleMinutes: number = ARMATA_BATTLE_MINUTES.default) {
  const battle = `${at}/armata/<server>/v1/battle`;
  const mib = ARMATA_LIMITS.answerBytes / (1024 * 1024);
  return {
    header: "X-Bridge-Wait: plain | stream | async (on POST …/v1/battle only; none is plain)",
    plain: `The worker's own status and JSON when it answers. The bridge waits ${battleMinutes} minutes, but the proxies in front of this server cut an answer that stays silent longer than theirs (one of them after 300 s; another's limit isn't known), so use it only for short battles.`,
    stream: `200 at once, Content-Type application/x-ndjson, one JSON object a line: {"state":"running","elapsed":<seconds>} at once and every ${FRONTIER_WAIT.heartbeatMs / 1000} s, then exactly one final line: {"state":"done","status":<the worker's HTTP status>,"body":<its JSON>} or {"state":"failed","status":502|504,"error":{"code","message"}} (the worker's answer never came: it may or may not have run the battle). No final line: the connection was cut. Leaving closes the bridge's call to the worker; the worker has no remote cancel.`,
    async: `202 {"job","state":"running","since","poll"} at once (Location: the poll address); GET ${battle}/<job> → 202 {"state":"running"} (poll every ${FRONTIER_WAIT.pollAfterSeconds} s or so), then 200 with the same final object as stream's ("done" or "failed"), kept ${FRONTIER_WAIT.keepMs / 60_000} minutes; 200 {"state":"lost"} if this server restarted meanwhile (the outcome is gone), {"state":"expired"} once it's no longer kept; 404 for another key's job. At most ${ARMATA_LIMITS.jobsPerKey} jobs a key, running or finished and not read yet (429).`,
    idempotencyKey: `Optional on an async POST ${battle}: Idempotency-Key: <1 to 128 letters, digits, . _ : ->. The same key again, from this API key on the same worker, while its job is known (running, or within the ${FRONTIER_WAIT.keepMs / 60_000} minutes after it ended) answers that same job, never a second battle: 202 {"job","state":"running","since","poll","repeated":true}, or 200 {"job","state":"done"|"failed"|"expired","since","finishedAt","poll","repeated":true} once it ended (GET the poll address for its outcome). The same key with another body (compared byte for byte, by its SHA-256): 409 idempotency_mismatch. Keys are per worker: the same one on another worker is another battle. Plain and stream ignore it (a repeat of those is another battle). Kept in this server's memory, as the jobs are: after a restart the key is forgotten too.`,
    jobs: `GET ${battle} (no job): this key's own async battles on that worker, newest first: {"server","jobs":[{"job","state":"running"|"done"|"failed"|"expired","since","elapsed" while running or "finishedAt","idempotencyKey","read","poll"}]}, never an outcome; what this server's memory keeps (a restart forgets them all). Counted with the job polls. To find a job whose 202 never arrived.`,
    limits: `${battleMinutes} minutes a battle in every mode, then a failure (never a partial result); the worker's answer is ${mib} MiB at most, held whole.`,
  };
}

/**
 * GET /api/peer's `armata` part, for a key with the scope (its grant, the calls it may make, the limits, how to wait),
 * and its endpoints beside the others. A key without the scope gets `about` itself, untouched.
 */
export function withArmata<T extends { endpoints: Record<string, string> }>(
  about: T,
  key: { scopes: readonly string[]; armataGrant?: unknown },
  basePath: string,
  battleMinutes: number = ARMATA_BATTLE_MINUTES.default,
): T {
  if (!key.scopes.includes("armata")) return about;
  const at = `${basePath.replace(/\/$/, "")}/api/peer`;
  const grant = parseArmataGrant(key.armataGrant);
  const battles = grant.calls === "all";
  return {
    ...about,
    armata: {
      statement: !grant.workers.length
        ? "This key holds the armata scope but no Armata worker yet: the server's owner grants them by name. Until then GET …/armata lists none and every worker is a 404."
        : battles
          ? "This key also holds the armata scope: two calls on Armata's battle workers, stateless (no session), passed as you send them (the JSON body, nothing else) and answered with the worker's own status and JSON. A battle may take a long time: battleModes says how to wait for it."
          : "This key also holds the armata scope, for the workers' status only: GET …/armata lists the workers it may use, GET …/armata/<server>/v1/status reads one. Battles are for keys the server's owner granted them (403 here).",
      grant: armataGrantWords(grant),
      ...(battles ? { battleModes: armataBattleModes(at, battleMinutes) } : {}),
      limits: {
        statusPerMinute: ARMATA_LIMITS.statusPerMinute,
        poolPerMinute: ARMATA_LIMITS.poolPerMinute,
        ...(battles
          ? {
              battlesPerMinute: ARMATA_LIMITS.battlesPerMinute,
              requestBytes: ARMATA_LIMITS.requestBytes,
              answerBytes: ARMATA_LIMITS.answerBytes,
              battleMinutes,
              asyncJobs: ARMATA_LIMITS.jobsPerKey,
              jobPollsPerMinute: ARMATA_LIMITS.pollsPerMinute,
            }
          : {}),
      },
      errors:
        "As the other calls', plus: 403 forbidden (no armata scope) or not_granted (a battle on a status-only grant), 404 a worker outside the grant or a call not among these, 409 idempotency_mismatch, 413 a request over 1 MiB, 429 too many (too_many_jobs: read the finished ones), 502/504 the worker failed or didn't answer in time (in our words), 503 not_configured (the Armata bridge is off or not set up here) or not_ready. A worker's own refusal (4xx with its JSON) is its answer, passed as it is.",
    },
    endpoints: {
      ...about.endpoints,
      [`GET ${at}/armata`]: "the Armata workers this key may use, by name, each with its status (or why it couldn't be read)",
      [`GET ${at}/armata/<server>/v1/status`]: "a worker's status",
      ...(battles
        ? {
            [`POST ${at}/armata/<server>/v1/battle`]: "a battle's JSON, as the worker takes it; may take long: X-Bridge-Wait: plain | stream | async (armata.battleModes)",
            [`GET ${at}/armata/<server>/v1/battle/<job>`]: "an async battle of this key's: 202 running, then 200 with its outcome (armata.battleModes.async)",
            [`GET ${at}/armata/<server>/v1/battle`]: "this key's async battles on that worker, their states and poll addresses, never an outcome; an async POST may carry an Idempotency-Key (armata.battleModes)",
          }
        : {}),
    },
  };
}
