// The Armata bridge (armata.test.ts, against stand-in workers with mutual TLS): `GET /api/peer/armata/<server>/v1/
// status`, `POST …/v1/battle`, the bridge's own `GET …/v1/battle` (the key's async jobs) and `GET …/v1/battle/<job>`,
// and `GET /api/peer/armata` (the pool), for a peer key holding the `armata` scope and a grant naming the worker. A
// sibling of the frontier bridge (frontier.ts), not a generalisation: its own inventory (armata.json, in the same
// folder as inventory.json and read the same way at each request), scope, grant, limits, jobs (a second FrontierJobs,
// its ids signed under a secret of their own, so neither bridge knows the other's) and activity (`armata_events`,
// migration 0051; before it, 503 not_ready); the frontier bridge's own code for the call, the certificate's agent
// (in a slot of its own), the three ways to wait and the words of a failure. Stateless: the worker's two calls, the
// JSON body as sent (1 MiB) and no header passed in; back, the worker's status and body (held whole, 4 MiB at most)
// with only its content type. A log line, and a row of activity, per battle started and per failure, never a body.

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import type https from "node:https";
import path from "node:path";

import { NextResponse } from "next/server";

import type { RateLimiter } from "../portal/core";
import { answer, authenticate, fail, guarded, type PeerApiDeps } from "./api";
import { ARMATA_LIMITS, armataBattleModes, armataOp, parseArmataConfig, parseArmataGrant, type ArmataGrant, type CertFiles } from "./armata-core";
import { IDEMPOTENCY_RE } from "./core";
import { agentFor, battleOutcomeOf, bridgeDir, callWorker, cappedBytes, jsonText, NotConfigured, streamedOutcome, textOf, type Upstream } from "./frontier";
import { certPaths } from "./frontier-certs";
import {
  failedText,
  FRONTIER_WAIT,
  grantAllowsCall,
  grantAllowsWorker,
  JOB_ID_RE,
  scrubInventory,
  SERVER_NAME_RE,
  upstreamFailure,
  WAIT_HEADER,
  waitModeOf,
  type FrontierOp,
  type FrontierServer,
  type Inventory,
} from "./frontier-core";
import type { FrontierJobs } from "./frontier-jobs";
import type { FrontierEvent } from "./frontier-store";
import { PeerNotReady } from "./store";

/** The Armata bridge's inventory, in the frontier bridge's folder (bridgeDir). */
export const ARMATA_FILE = "armata.json";

/** The certificate files used unless armata.json names others: the frontier bridge's own, in its folder. */
const defaultFiles = (dir: string): CertFiles => {
  const p = certPaths(dir, null);
  return { cert: p.client.cert, key: p.client.key, ca: p.workersCa.cert };
};

/** armata.json: none, one that can't be read or used (why, in words naming no value of it), or the config. */
export async function readArmataConfig(dir = bridgeDir()): Promise<{ state: "none" } | { state: "error"; error: string } | { state: "ok"; config: Inventory }> {
  let text: string;
  try {
    text = await fs.readFile(path.join(dir, ARMATA_FILE), "utf8");
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { state: "none" };
    return { state: "error", error: "armata.json can't be read (its permissions?)" };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { state: "error", error: "armata.json isn't JSON" };
  }
  const c = parseArmataConfig(json, defaultFiles(dir));
  return "error" in c ? { state: "error", error: c.error } : { state: "ok", config: c };
}

type Loaded = { inv: Inventory; agent: https.Agent };

/**
 * armata.json and an agent with its certificate, read now, for a peer's call: NotConfigured (503) without the file,
 * with one of another shape, without the certificate files, or while its bridge is switched off.
 */
export async function loadArmata(dir = bridgeDir()): Promise<Loaded> {
  const r = await readArmataConfig(dir);
  if (r.state !== "ok") throw new NotConfigured(r.state === "none" ? "no armata.json" : r.error);
  if (!r.config.bridge.enabled) throw new NotConfigured("switched off");
  return { inv: r.config, agent: await agentFor(r.config, "armata") };
}

const tooLarge = () => Object.assign(new Error("FRONTIER_TOO_LARGE"), { code: "FRONTIER_TOO_LARGE" });

/** A worker's whole answer as bytes, `max` at most (else FRONTIER_TOO_LARGE: upstreamFailure's words). */
async function heldBytes(r: Upstream, max: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of r.body) {
    size += (chunk as Buffer).length;
    if (size > max) {
      r.body.destroy();
      throw tooLarge();
    }
    parts.push(chunk as Buffer);
  }
  return Buffer.concat(parts);
}

export type ArmataDeps = PeerApiDeps & {
  /** the bridge's own limits, per key, all by the minute (apart from the frontier bridge's) */
  armataLimiter: RateLimiter;
  /** the async battles: one store for the process, apart from the frontier bridge's (./index.ts keeps it on globalThis) */
  jobs: FrontierJobs;
  /** whether migration 0051 ran (the grant's column, the activity's table): before it every call is 503 not_ready */
  ready?: () => Promise<boolean>;
  /** armata.json's folder (tests) */
  dir?: () => string;
  /** shorter timeouts (tests) */
  timeoutMs?: (op: FrontierOp) => number;
  /** the stream mode's heartbeat (tests) */
  heartbeatMs?: number;
  /** a battle started, a failure (armata-store.ts; never throws, never waited for) */
  record?: (e: FrontierEvent) => void;
};

const NOT_CONFIGURED = () => fail(503, "not_configured", "The Armata bridge isn't configured on this server.");
const NO_ENDPOINT = () => fail(404, "not_found", "No such endpoint: GET /api/peer lists them.");
const NO_SERVER = (server: string) => fail(404, "not_found", `No Armata server "${server}": GET /api/peer/armata lists them.`);
const NO_JOB = () => fail(404, "not_found", "No such job for this key and server.");
const NOT_GRANTED = () => fail(403, "not_granted", "This key may read the workers' status only: battles are for keys the server's owner granted them.");

/** An async battle's idempotency key (the messages' rule, core.ts' IDEMPOTENCY_RE), as the frontier bridge's. */
const IDEMPOTENCY_HEADER = "idempotency-key";

/** The Armata bridge's handlers, bound to their dependencies. */
export function armataApi(d: ArmataDeps) {
  const log = d.log ?? ((line: string) => console.warn(line));
  const minute = (limit: number): [number, number] => [limit, 60_000];
  const at = `${d.basePath.replace(/\/$/, "")}/api/peer`;
  const record = (e: FrontierEvent) => {
    try {
      d.record?.(e);
    } catch {
      /* the activity is a convenience: the log line has it */
    }
  };
  const notes = { log, record };

  type Scoped = Exclude<Awaited<ReturnType<typeof scoped>>, NextResponse>;

  /** Authenticated, with the scope, on a database with 0051: the key and its grant, or the answer to give. */
  async function scoped(req: Request) {
    const a = await authenticate(req, d);
    if (a instanceof NextResponse) return a;
    if (!a.key.scopes.includes("armata")) return fail(403, "forbidden", "This key has no armata scope: ask the server's owner.");
    // (guarded answers 503 not_ready)
    if (d.ready && !(await d.ready())) throw new PeerNotReady("0051");
    return { ...a, grant: parseArmataGrant(a.key.armataGrant) };
  }

  /** armata.json and its agent, or 503. */
  async function loaded(): Promise<Loaded | NextResponse> {
    try {
      return await loadArmata(d.dir?.());
    } catch (e) {
      if (e instanceof NotConfigured) return NOT_CONFIGURED();
      throw e;
    }
  }

  /** The workers a key may use: enabled, and named by its grant (any other is, to it, a worker that doesn't exist). */
  const usable = (inv: Inventory, grant: ArmataGrant) => inv.servers.filter((s) => s.enabled && grantAllowsWorker(grant, s.name));

  /** A call's time limit: a battle's is armata.json's (30 minutes unless set). */
  const limitOf = (op: FrontierOp, inv: Inventory) => d.timeoutMs?.(op) ?? (op.op === "battle" ? inv.bridge.battleMinutes * 60_000 : op.timeoutMs);

  function limited(key: string, limit: number) {
    if (d.armataLimiter.take(key, minute(limit))) return null;
    return fail(429, "rate_limited", `${limit} a minute at most.`, { "retry-after": String(Math.max(1, Math.ceil(d.armataLimiter.waitMs(key, minute(limit)) / 1000))) });
  }

  const pollOf = (server: string, id: string) => `${at}/armata/${server}/v1/battle/${id}`;

  /** GET /api/peer/armata/<server>/v1/battle: the key's own async battles there (frontier.ts' list, Armata's limits). */
  async function listJobs(a: Scoped, server: string) {
    if (!SERVER_NAME_RE.test(server)) return NO_ENDPOINT();
    const b = await loaded();
    if (b instanceof NextResponse) return b;
    if (!usable(b.inv, a.grant).some((s) => s.name === server)) return NO_SERVER(server);
    if (!grantAllowsCall(a.grant, "battle")) return NOT_GRANTED();
    const over = limited(`jobs:${a.key.id}`, ARMATA_LIMITS.pollsPerMinute);
    if (over) return over;
    const jobs = d.jobs.list(a.key.id, server).map((j) => ({
      job: j.id,
      state: j.state,
      since: j.since.toISOString(),
      ...(j.state === "running" ? { elapsed: j.elapsed } : { finishedAt: j.finishedAt?.toISOString() ?? null }),
      idempotencyKey: j.idempotencyKey,
      read: j.read,
      poll: pollOf(server, j.id),
    }));
    return answer(200, {
      server,
      jobs,
      kept: `In this server's memory: running, and finished for ${FRONTIER_WAIT.keepMs / 60_000} minutes; a restart of this server forgets them all.`,
    });
  }

  /** The worker's status or battle, waited for plainly: its answer held whole, then given back as it was. */
  async function plain(req: Request, target: FrontierServer, b: Loaded, op: FrontierOp, body: Buffer | null, what: string, ev: Omit<FrontierEvent, "status" | "code" | "ms">) {
    const started = Date.now();
    const failed = (f: { status: 502 | 504; code: string; message: string }, status: number | null = f.status, said = `status=${f.status} ${f.code}`) => {
      log(`${what} ${said} ms=${Date.now() - started}`);
      record({ ...ev, status, code: f.code, ms: Date.now() - started });
      return fail(f.status, f.code, f.message);
    };
    let r: Upstream;
    try {
      r = await callWorker(target, b.agent, { ...op, timeoutMs: limitOf(op, b.inv) }, body, null, req.signal);
    } catch (e) {
      return failed(upstreamFailure(e, target.name));
    }
    if (r.status < 200 || r.status > 599) {
      r.body.destroy();
      return failed({ status: 502, code: "upstream_error", message: `${target.name} gave an answer of another kind.` }, r.status, `status=${r.status}`);
    }
    let bytes: Buffer;
    try {
      bytes = await heldBytes(r, ARMATA_LIMITS.answerBytes);
    } catch (e) {
      const f = upstreamFailure(e, target.name);
      return failed(f, r.status, `status=${r.status} cut: ${f.code}`);
    }
    if (r.status >= 400) {
      log(`${what} status=${r.status} ms=${Date.now() - started}`);
      record({ ...ev, status: r.status, code: null, ms: Date.now() - started });
    }
    const headers = { "content-type": r.contentType, "cache-control": "no-store" };
    return new NextResponse([204, 205, 304].includes(r.status) ? null : new Uint8Array(bytes), { status: r.status, headers });
  }

  return {
    /** GET /api/peer/armata: the workers by name, each with its status or why it couldn't be read; the wait modes. */
    pool: (req: Request) =>
      guarded(d, async () => {
        const a = await scoped(req);
        if (a instanceof NextResponse) return a;
        const over = limited(`pool:${a.key.id}`, ARMATA_LIMITS.poolPerMinute);
        if (over) return over;
        const b = await loaded();
        if (b instanceof NextResponse) return b;
        const op = armataOp("GET", "status")!;
        const servers = await Promise.all(
          usable(b.inv, a.grant).map(async (s) => {
            const started = Date.now();
            try {
              const r = await callWorker(s, b.agent, { ...op, timeoutMs: d.timeoutMs?.(op) ?? ARMATA_LIMITS.poolTimeoutMs }, null, null, req.signal);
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
              log(`[peers] armata key=${a.key.name} server=${s.name} op=pool-status status=${f.status} ${f.code} ms=${Date.now() - started}`);
              record({ keyId: a.key.id, keyName: a.key.name, server: s.name, op: "pool-status", status: f.status, code: f.code, ms: Date.now() - started });
              return { name: s.name, httpStatus: null, status: null, error: f.message };
            }
          }),
        );
        return answer(200, { servers, ...(a.grant.calls === "all" ? { battleModes: armataBattleModes(at, b.inv.bridge.battleMinutes) } : {}) });
      }),

    /** GET|POST /api/peer/armata/<server>/v1/<op>: the call passed to that worker. */
    call: (req: Request, server: string, opName: string) =>
      guarded(d, async () => {
        const a = await scoped(req);
        if (a instanceof NextResponse) return a;
        // (GET on the battle path is ours, not the worker's: the key's own jobs there)
        if (req.method === "GET" && opName === "battle") return listJobs(a, server);
        const op = armataOp(req.method, opName);
        if (!op || !SERVER_NAME_RE.test(server)) return NO_ENDPOINT();
        const mode = op.op === "battle" ? waitModeOf(req.headers) : "plain";
        if (mode === null) return fail(400, "bad_request", `${WAIT_HEADER} is plain, stream or async.`);
        const idem = mode === "async" ? req.headers.get(IDEMPOTENCY_HEADER) : null;
        if (idem !== null && !IDEMPOTENCY_RE.test(idem)) return fail(400, "bad_request", "Idempotency-Key must be 1 to 128 letters, digits, \".\", \"_\", \":\" or \"-\".");
        const b = await loaded();
        if (b instanceof NextResponse) return b;
        // (a worker switched off or not granted to this key is, to it, one that doesn't exist)
        const target = usable(b.inv, a.grant).find((s) => s.name === server);
        if (!target) return NO_SERVER(server);
        if (!grantAllowsCall(a.grant, op.op)) return NOT_GRANTED();
        const over = op.op === "status" ? limited(`status:${a.key.id}`, ARMATA_LIMITS.statusPerMinute) : limited(`battle:${a.key.id}`, ARMATA_LIMITS.battlesPerMinute);
        if (over) return over;
        let body: Buffer | null = null;
        if (op.body) {
          body = await cappedBytes(req, ARMATA_LIMITS.requestBytes);
          if (body === null) return fail(413, "too_large", `A request is ${ARMATA_LIMITS.requestBytes} bytes at most.`);
          try {
            JSON.parse(body.toString("utf8"));
          } catch {
            return fail(400, "bad_request", "Send a JSON body.");
          }
        }
        const ev = { keyId: a.key.id, keyName: a.key.name, server, op: op.op === "battle" ? `battle (${mode})` : op.op };
        const what = `[peers] armata key=${a.key.name} server=${server} op=${op.op}${op.op === "battle" ? ` wait=${mode}` : ""}`;
        if (op.op === "status") return plain(req, target, b, op, null, what, ev);

        // (a battle, every way to wait: the worker is asked from here on, so it's noted)
        const started = () => {
          log(`${what} started`);
          record({ ...ev, status: null, code: "started", ms: null });
        };
        const limit = { ...op, timeoutMs: limitOf(op, b.inv) };
        if (mode === "plain") {
          started();
          return plain(req, target, b, op, body, what, ev);
        }
        if (mode === "stream") {
          started();
          return streamedOutcome(req, (signal) => battleOutcomeOf(target, b.agent, limit, body, null, signal, what, ev, notes), d.heartbeatMs ?? FRONTIER_WAIT.heartbeatMs);
        }
        // async: the lookup and the create in one tick, nothing awaited between (two requests with one key make one job)
        const bodyHash = idem === null ? null : createHash("sha256").update(body ?? Buffer.alloc(0)).digest("hex");
        if (idem !== null && bodyHash !== null) {
          const found = d.jobs.byIdempotencyKey(a.key.id, server, idem, bodyHash);
          if (found.kind === "mismatch") {
            return fail(409, "idempotency_mismatch", `This Idempotency-Key was used on ${server} for another body (job ${found.job.id}): use a new key for another battle.`);
          }
          if (found.kind === "same") {
            const j = found.job;
            const poll = pollOf(server, j.id);
            return j.state === "running"
              ? answer(202, { job: j.id, state: "running", since: j.since.toISOString(), poll, repeated: true }, { location: poll, "retry-after": String(FRONTIER_WAIT.pollAfterSeconds) })
              : answer(200, { job: j.id, state: j.state, since: j.since.toISOString(), finishedAt: j.finishedAt?.toISOString() ?? null, poll, repeated: true }, { location: poll });
          }
        }
        const job = d.jobs.create(a.key.id, server, idem !== null && bodyHash !== null ? { key: idem, bodyHash } : null);
        if (!job) {
          return fail(429, "too_many_jobs", `${ARMATA_LIMITS.jobsPerKey} async battles a key at most, running or finished and not read yet: read the finished ones (GET …/v1/battle/<job>).`, {
            "retry-after": String(FRONTIER_WAIT.pollAfterSeconds),
          });
        }
        started();
        // (not tied to this request: the job runs on after the 202; only its limit ends it)
        void battleOutcomeOf(target, b.agent, limit, body, null, undefined, what, ev, notes)
          .catch(() => failedText({ status: 502, code: "upstream_error", message: "The battle's outcome couldn't be read." }))
          .then((outcome) => d.jobs.finish(job.id, outcome));
        const poll = pollOf(server, job.id);
        return answer(202, { job: job.id, state: "running", since: job.since.toISOString(), poll }, { location: poll, "retry-after": String(FRONTIER_WAIT.pollAfterSeconds) });
      }),

    /**
     * GET /api/peer/armata/<server>/v1/battle/<job>: an async battle of this key's. 202 while it runs; 200 with the
     * final object once in, or "lost" (made by an earlier process of the admin) or "expired" (no longer kept); 404 for
     * anything not this key's under this server, a frontier job's id included.
     */
    job: (req: Request, server: string, opName: string, id: string) =>
      guarded(d, async () => {
        const a = await scoped(req);
        if (a instanceof NextResponse) return a;
        if (req.method !== "GET" || opName !== "battle" || !SERVER_NAME_RE.test(server)) return NO_ENDPOINT();
        const b = await loaded();
        if (b instanceof NextResponse) return b;
        if (!usable(b.inv, a.grant).some((s) => s.name === server) || !grantAllowsCall(a.grant, "battle")) return NO_JOB();
        const over = limited(`jobs:${a.key.id}`, ARMATA_LIMITS.pollsPerMinute);
        if (over) return over;
        const v = JOB_ID_RE.test(id) ? d.jobs.view(id, a.key.id, server) : ({ kind: "unknown" } as const);
        switch (v.kind) {
          case "unknown":
            return NO_JOB();
          case "running":
            return answer(202, { job: id, state: "running", since: v.since.toISOString(), elapsed: v.elapsed }, { "retry-after": String(FRONTIER_WAIT.pollAfterSeconds) });
          case "finished":
            return jsonText(200, `{"job":${JSON.stringify(id)},${v.outcome.slice(1)}`);
          case "lost":
            return answer(200, { job: id, state: "lost", message: "This server restarted while the job ran or was kept: its outcome is gone. The worker may or may not have run the battle." });
          case "expired":
            return answer(200, { job: id, state: "expired", message: `Its outcome is no longer kept (${FRONTIER_WAIT.keepMs / 60_000} minutes after it finished).` });
        }
      }),
  };
}

export type ArmataApi = ReturnType<typeof armataApi>;
