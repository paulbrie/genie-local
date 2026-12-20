// The Armata bridge (armata.ts) against stand-in workers with mutual TLS, made here with throwaway certificates (openssl,
// in a temp folder, under the frontier bridge's own file names so armata.json needn't name them), speaking the contract
// agreed with the worker's author: GET /v1/status, POST /v1/battle {version, id, mapSha256, west, east, funding} → one
// JSON object at the battle's end, refusals as 4xx {error: {code, message}}. The scope and the grant (none is nothing,
// another worker a 404, status only a 403), the closed list of calls (no session), the limits, the three ways to wait,
// the idempotency key, another key's job, a job id of one bridge on the other, a worker's own 4xx passed as it is,
// nothing of where the workers are in any answer, GET /api/peer as it was for a key without the scope, the bridge off,
// a database before 0051. Never the real bridge folder.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { promises as fs, readFileSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { RateLimiter } from "../portal/core";
import { peerApi, type PeerApiStore } from "./api";
import { armataApi, loadArmata, readArmataConfig } from "./armata";
import { ARMATA_LIMITS, armataGrantInput, armataOp, jobsSecret, parseArmataConfig, parseArmataGrant, withArmata } from "./armata-core";
import { aboutKey, newKey } from "./core";
import { withFileTransfers } from "./files-core";
import { agentFor, frontierApi } from "./frontier";
import { newJobId } from "./frontier-core";
import { FrontierJobs } from "./frontier-jobs";
import type { FrontierEvent } from "./frontier-store";
import type { PeerKey } from "./store";

let dir: string;
let worker: https.Server;
let port: number;
let closedPort: number;
type Seen = { method: string; url: string; headers: Record<string, unknown>; body: Buffer };
let seen: Seen[] = [];
/** battles whose connection was closed before the worker answered */
let abandoned: string[] = [];

const ssl = (args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: ["ignore", "ignore", "pipe"] });

// (the frontier bridge's names, frontier-certs.ts' CERT_FILES: armata.json uses them unless it names others)
function makeCerts() {
  ssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "server-ca.key", "-out", "server-ca.pem", "-subj", "/CN=armata test ca", "-days", "2"]);
  for (const [name, ext] of [
    ["worker", "subjectAltName=DNS:t1.armata.internal,IP:127.0.0.1\nextendedKeyUsage=serverAuth"],
    ["bridge-client", "extendedKeyUsage=clientAuth"],
  ]) {
    ssl(["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}`]);
    execFileSync("sh", ["-c", `printf '%s\\n' "${ext}" > ${name}.ext`], { cwd: dir });
    ssl(["x509", "-req", "-in", `${name}.csr`, "-CA", "server-ca.pem", "-CAkey", "server-ca.key", "-CAcreateserial", "-out", `${name}.pem`, "-days", "2", "-extfile", `${name}.ext`]);
  }
}

const MAP = "a".repeat(64);
const ENGINE = "e".repeat(64);
const STATUS = { version: "aw-1", commit: "c".repeat(40), node: "v24.22.1", engineSha256: ENGINE, glueSha256: "f".repeat(64), decoderSha256: "d".repeat(64), maps: [MAP], capacity: 1, busy: 0 };

/** A battle's request as the contract has it; `id` says how the stand-in behaves: wait:<ms>, drop, big, pretty. */
const battleBody = (id: string, over: Record<string, unknown> = {}) => JSON.stringify({ version: 1, id, mapSha256: MAP, west: { saveId: "g160" }, east: { script: "phalanx" }, funding: "equal", ...over });
const resultOf = (id: string) => ({
  id,
  mapSha256: MAP,
  engineSha256: ENGINE,
  decided: true,
  outcome: "west",
  score: 0.75,
  zones: [1, 0, 1],
  alive: { west: 12, east: 0 },
  start: 0,
  ticks: 7200,
  finalDigest: "b".repeat(64),
  checkpoints: [{ tick: 600, digest: "b".repeat(64) }],
  ordersSha256: "c".repeat(64),
  wallMs: 1,
  peakRssBytes: 1,
});

const armataJson = (servers: Record<string, unknown>, bridge: unknown = { enabled: true, battleMinutes: 30 }, extra: Record<string, unknown> = {}) => JSON.stringify({ servers, bridge, ...extra });
const SERVERS = () => ({
  t1: { host: "t1.armata.internal", ip: "127.0.0.1", port },
  t2: { host: "t2.armata.internal", ip: "127.0.0.1", port: closedPort },
  // the same worker under a name its certificate doesn't have: refused
  t3: { host: "t3.armata.internal", ip: "127.0.0.1", port },
  // switched off
  t4: { host: "t1.armata.internal", ip: "127.0.0.1", port, enabled: false },
});

before(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "armata-bridge-test-")));
  makeCerts();
  worker = https.createServer(
    { key: readFileSync(path.join(dir, "worker.key")), cert: readFileSync(path.join(dir, "worker.pem")), ca: readFileSync(path.join(dir, "server-ca.pem")), requestCert: true, rejectUnauthorized: true, minVersion: "TLSv1.3" },
    (req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", () => {
        const body = Buffer.concat(parts);
        seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
        const json = (status: number, v: unknown) => {
          res.writeHead(status, { "content-type": "application/json; charset=utf-8", "set-cookie": "worker=1", "x-worker-detail": "10.0.0.9", server: "armata-worker/1" });
          res.end(JSON.stringify(v));
        };
        if (req.method === "GET" && req.url === "/v1/status") return json(200, STATUS);
        if (req.method === "POST" && req.url === "/v1/battle") {
          let r: { version?: unknown; id?: unknown; mapSha256?: unknown };
          try {
            r = JSON.parse(body.toString());
          } catch {
            return json(400, { error: { code: "bad_shape", message: "not JSON" } });
          }
          if (r.version !== 1 || typeof r.id !== "string") return json(400, { error: { code: "bad_shape", message: "version 1 and an id" } });
          if (r.mapSha256 !== MAP) return json(422, { error: { code: "unknown_map", message: "no such map here" } });
          const id = r.id;
          const wait = /^wait:(\d+)$/.exec(id);
          const timer = setTimeout(
            () => {
              if (id === "drop") return void req.socket.destroy();
              if (id === "busy") return json(429, { error: { code: "busy", message: "1 battle at a time" } });
              if (id === "big") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id, pad: "x".repeat(5 * 1024 * 1024) }));
              // its own JSON over lines, with a number past 2^53
              if (id === "pretty") return void res.writeHead(200, { "content-type": "application/json" }).end(`{\n  "id": "pretty",\n  "ticks": 12345678901234567890\n}\n`);
              json(200, resultOf(id));
            },
            wait ? Number(wait[1]) : 0,
          );
          res.on("close", () => {
            if (res.writableEnded) return;
            clearTimeout(timer);
            abandoned.push(id);
          });
          return;
        }
        json(404, { error: { code: "not_found", message: "no" } });
      });
    },
  );
  await new Promise<void>((r) => worker.listen(0, "127.0.0.1", r));
  port = (worker.address() as AddressInfo).port;
  const probe = https.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  closedPort = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
  await fs.writeFile(path.join(dir, "armata.json"), armataJson(SERVERS()));
  // the frontier bridge's inventory beside it, the same worker as its t1: for a job id tried on the other bridge
  await fs.writeFile(
    path.join(dir, "inventory.json"),
    JSON.stringify({ servers: { t1: { host: "t1.armata.internal", ip: "127.0.0.1", port } }, cert: path.join(dir, "bridge-client.pem"), key: path.join(dir, "bridge-client.key"), ca: path.join(dir, "server-ca.pem"), version: "t" }),
  );
});

after(async () => {
  worker?.closeAllConnections();
  await new Promise((r) => worker?.close(r));
  await fs.rm(dir, { recursive: true, force: true });
});

// ─── keys in memory ─────────────────────────────────────────────────────────

function keyRow(id: number, name: string, scopes: string[], armataGrant: unknown = null): { key: string; row: PeerKey } {
  const k = newKey();
  return {
    key: k.key,
    row: { id, publicId: k.publicId, keyHash: k.hash, name, note: "the owner's own note", scopes, createdBy: null, createdAt: new Date("2026-12-19T10:00:00Z"), expiresAt: null, revokedAt: null, lastUsedAt: null, paused: false, nudgedAt: null, nudgeError: null, allowedFrom: [], frontierGrant: null, armataGrant },
  };
}
const full = keyRow(1, "armata-agent", ["frontier", "armata"], { workers: ["t1", "t3"], calls: "all" });
const statusOnly = keyRow(2, "armata-status", ["armata"], { workers: ["t1"], calls: "status" });
const noGrant = keyRow(3, "armata-none", ["armata"]);
const talkOnly = keyRow(4, "talker", []);
const other = keyRow(5, "armata-other", ["armata"], { workers: ["t1", "t2", "t3", "t4"], calls: "all" });
const frontierOnly = keyRow(6, "frontier-only", ["frontier", "files"]);
const KEYS = [full, statusOnly, noGrant, talkOnly, other, frontierOnly];
const store: PeerApiStore = {
  keyByPublicId: async (p) => KEYS.find((k) => k.row.publicId === p)?.row ?? null,
  touchKey: async () => {},
  postPeerMessage: async () => {
    throw new Error("not here");
  },
  peerThread: async () => [],
};

const ENC = "a test APP_ENC_KEY";
let logs: string[] = [];
let events: FrontierEvent[] = [];
let bridgeDir = "";
let jobs = new FrontierJobs({ secret: jobsSecret(ENC, "armata"), perKey: ARMATA_LIMITS.jobsPerKey });
let battleTimeout = 3000;
let limiter = new RateLimiter();
let dbReady = true;
const api = () =>
  armataApi({
    store,
    limiters: { reads: new RateLimiter(), badAuth: new RateLimiter() },
    armataLimiter: limiter,
    jobs,
    basePath: "/admin",
    dir: () => bridgeDir,
    ready: async () => dbReady,
    timeoutMs: (op) => (op.op === "battle" ? battleTimeout : 3000),
    heartbeatMs: 40,
    log: (l) => logs.push(l),
    record: (e) => events.push(e),
  });

const BASE = "http://localhost/api/peer/armata";
const call = (server: string, op: string, init: RequestInit & { key?: string } = {}) => {
  const headers = new Headers(init.headers);
  if (init.key !== "") headers.set("x-api-key", init.key ?? full.key);
  return api().call(new Request(`${BASE}/${server}/v1/${op}`, { ...init, headers }), server, op);
};
const battle = (server: string, id: string, o: { wait?: string; key?: string; idem?: string; body?: string; signal?: AbortSignal; headers?: Record<string, string> } = {}) =>
  call(server, "battle", {
    method: "POST",
    key: o.key,
    signal: o.signal,
    body: o.body ?? battleBody(id),
    headers: { ...(o.wait ? { "x-bridge-wait": o.wait } : {}), ...(o.idem !== undefined ? { "idempotency-key": o.idem } : {}), ...o.headers },
  });
const poll = (id: string, server = "t1", key = full.key) => api().job(new Request(`${BASE}/${server}/v1/battle/${id}`, { headers: { "x-api-key": key } }), server, "battle", id);
const pool = (key = full.key) => api().pool(new Request(BASE, { headers: { "x-api-key": key } }));
const list = (server = "t1", key = full.key) => call(server, "battle", { key });

/** Nothing of where the workers are, in an answer's body or headers. */
async function clean(res: Response): Promise<string> {
  const text = await res.text();
  for (const leak of LEAKS()) assert.ok(!text.includes(leak), `${leak} in ${text.slice(0, 300)}`);
  for (const [k, v] of res.headers) for (const leak of ["127.0.0.1", "armata.internal", dir]) assert.ok(!v.includes(leak), `${k}: ${v}`);
  return text;
}
const LEAKS = () => ["127.0.0.1", `:${port}`, `:${closedPort}`, "armata.internal", dir, ".pem", ".key", "BEGIN", "CN="];

type Line = { v: Record<string, unknown>; raw: string };
async function lines(res: Response): Promise<Line[]> {
  const out: Line[] = [];
  const text = await res.text();
  for (const raw of text.split("\n").slice(0, -1)) out.push({ v: JSON.parse(raw), raw });
  assert.ok(text.endsWith("\n"), "nothing after the last newline");
  return out;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(ok: () => boolean | Promise<boolean>, ms = 3000) {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) assert.fail("waited in vain");
    await sleep(10);
  }
}

beforeEach(() => {
  seen = [];
  abandoned = [];
  logs = [];
  events = [];
  limiter = new RateLimiter();
  bridgeDir = dir;
  jobs = new FrontierJobs({ secret: jobsSecret(ENC, "armata"), perKey: ARMATA_LIMITS.jobsPerKey });
  battleTimeout = 3000;
  dbReady = true;
});

describe("the Armata bridge: who may", () => {
  it("401 without a key; 403 for a key without the armata scope (a frontier key too), on every endpoint, before any worker is asked", async () => {
    assert.equal((await call("t1", "status", { key: "" })).status, 401);
    for (const k of [talkOnly, frontierOnly]) {
      const res = await call("t1", "status", { key: k.key });
      assert.equal(res.status, 403);
      assert.equal((await res.json()).error.code, "forbidden");
      assert.equal((await battle("t1", "x", { key: k.key })).status, 403);
      assert.equal((await pool(k.key)).status, 403);
      assert.equal((await list("t1", k.key)).status, 403);
      assert.equal((await poll(newJobId(jobsSecret(ENC, "armata"), jobs.boot, k.row.id, "t1"), "t1", k.key)).status, 403);
    }
    assert.equal(seen.length, 0);
  });

  it("no grant is nothing: every worker a 404, an empty pool, no job (unlike the frontier scope's legacy rule)", async () => {
    for (const s of ["t1", "t2", "t3"]) {
      const res = await call(s, "status", { key: noGrant.key });
      assert.equal(res.status, 404, s);
      assert.deepEqual((await res.json()).error, { code: "not_found", message: `No Armata server "${s}": GET /api/peer/armata lists them.` });
    }
    assert.equal((await battle("t1", "wait:0", { key: noGrant.key })).status, 404);
    assert.equal((await list("t1", noGrant.key)).status, 404);
    assert.equal((await poll(newJobId(jobsSecret(ENC, "armata"), jobs.boot, noGrant.row.id, "t1"), "t1", noGrant.key)).status, 404);
    const p = await pool(noGrant.key);
    assert.equal(p.status, 200);
    assert.deepEqual(await p.json(), { servers: [] });
    assert.equal(seen.length, 0);
    // a grant of another shape (workers "all", a frontier grant's) is nothing too
    assert.deepEqual(parseArmataGrant({ workers: "all", calls: "all" }), { workers: [], calls: "status" });
    assert.deepEqual(parseArmataGrant(null), { workers: [], calls: "status" });
  });

  it("a worker outside the grant is the same 404 as one that doesn't exist; switched off too", async () => {
    const unknown = await call("t9", "status", { key: statusOnly.key });
    const outside = await call("t3", "status", { key: statusOnly.key });
    assert.deepEqual([unknown.status, outside.status], [404, 404]);
    assert.equal((await outside.json()).error.message, 'No Armata server "t3": GET /api/peer/armata lists them.');
    assert.equal((await battle("t2", "wait:0")).status, 404, "t2 isn't the full key's");
    assert.equal((await call("t4", "status", { key: other.key })).status, 404, "t4 is switched off");
    assert.deepEqual((await (await pool(statusOnly.key)).json()).servers.map((s: { name: string }) => s.name), ["t1"]);
    assert.deepEqual((await (await pool(other.key)).json()).servers.map((s: { name: string }) => s.name), ["t1", "t2", "t3"]);
    assert.equal((await poll(newJobId(jobsSecret(ENC, "armata"), jobs.boot, full.row.id, "t2"), "t2")).status, 404);
    assert.equal(seen.filter((s) => s.url !== "/v1/status").length, 0);
  });

  it("a status-only grant: status and the pool, 403 not_granted on a battle (every way to wait) and the list, a job 404", async () => {
    assert.equal((await call("t1", "status", { key: statusOnly.key })).status, 200);
    seen = [];
    for (const wait of ["", "plain", "stream", "async"]) {
      const res = await battle("t1", "wait:0", { key: statusOnly.key, wait });
      assert.equal(res.status, 403, wait);
      assert.equal(JSON.parse(await clean(res)).error.code, "not_granted");
    }
    assert.equal((await list("t1", statusOnly.key)).status, 403);
    assert.equal((await poll(newJobId(jobsSecret(ENC, "armata"), jobs.boot, statusOnly.row.id, "t1"), "t1", statusOnly.key)).status, 404);
    assert.equal(seen.length, 0);
    const p = JSON.parse(await clean(await pool(statusOnly.key)));
    assert.ok(!("battleModes" in p), "no wait modes for a key that can't battle");
    assert.deepEqual(p.servers[0].status, STATUS);
  });
});

describe("the Armata bridge: the calls", () => {
  it("exactly GET v1/status and POST v1/battle pass (and GET on the battle path, the bridge's own list); sessions and anything else 404, before any worker is asked", async () => {
    assert.ok(armataOp("GET", "status") && armataOp("POST", "battle"));
    for (const [m, op] of [["POST", "session"], ["DELETE", "session"], ["GET", "session"], ["DELETE", "battle"], ["POST", "status"], ["PUT", "battle"], ["GET", "config"], ["GET", "../status"], ["GET", "cancel"]]) {
      assert.equal(armataOp(m, op), null, `${m} ${op}`);
      const res = await call("t1", op, { method: m, body: m === "GET" ? undefined : "{}" });
      assert.equal(res.status, 404, `${m} ${op}`);
      assert.equal(JSON.parse(await clean(res)).error.code, "not_found");
    }
    assert.equal((await call("T1", "status")).status, 404);
    assert.equal((await call("t1/../t2", "status")).status, 404);
    assert.equal(seen.length, 0);
    assert.equal((await list()).status, 200);
    assert.equal(seen.length, 0, "the list asks no worker");
  });

  it("status: the worker's code and JSON as they are, only its content type back, not logged", async () => {
    const res = await call("t1", "status", { headers: { cookie: "admin_session=x", authorization: "Basic eA==", "x-frontier-session": "6f1c2d3e-0000-4000-8000-00000000abcd" } });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(await clean(res)), STATUS);
    assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(res.headers.get("cache-control"), "no-store");
    for (const h of ["set-cookie", "x-worker-detail", "server"]) assert.equal(res.headers.get(h), null, h);
    assert.deepEqual([seen[0].method, seen[0].url], ["GET", "/v1/status"]);
    assert.deepEqual(Object.keys(seen[0].headers).sort(), ["accept", "connection", "host"]);
    assert.deepEqual([logs, events], [[], []]);
  });

  it("battle (plain): the body byte for byte and no header in, stateless (a session header dropped); the worker's result back; a line and a row as it starts", async () => {
    const body = battleBody("plain-1").replace("{", '{ "note": "é→✓",\n  ');
    const res = await battle("t1", "", { body, headers: { "content-type": "text/plain", cookie: "c=1", "x-forwarded-for": "1.2.3.4", "x-frontier-session": "6f1c2d3e-0000-4000-8000-00000000abcd", "x-other": "no" } });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(await clean(res)), resultOf("plain-1"));
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.ok(seen[0].body.equals(Buffer.from(body)));
    assert.deepEqual(Object.keys(seen[0].headers).sort(), ["accept", "connection", "content-length", "content-type", "host"]);
    assert.equal(seen[0].headers["content-type"], "application/json");
    assert.equal(seen[0].headers.host, `t1.armata.internal:${port}`);
    assert.deepEqual(logs, ["[peers] armata key=armata-agent server=t1 op=battle wait=plain started"]);
    assert.deepEqual(events, [{ keyId: 1, keyName: "armata-agent", server: "t1", op: "battle (plain)", status: null, code: "started", ms: null }]);
  });

  it("a worker's own refusal (4xx with its JSON) is its answer, passed as it is, and logged without the body", async () => {
    let res = await battle("t1", "x", { body: battleBody("x", { mapSha256: "0".repeat(64) }) });
    assert.equal(res.status, 422);
    assert.deepEqual(JSON.parse(await clean(res)), { error: { code: "unknown_map", message: "no such map here" } });
    res = await battle("t1", "busy");
    assert.equal(res.status, 429);
    assert.deepEqual(await res.json(), { error: { code: "busy", message: "1 battle at a time" } });
    res = await battle("t1", "x", { body: JSON.stringify({ version: 2 }) });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, "bad_shape");
    assert.match(logs[1], /^\[peers\] armata key=armata-agent server=t1 op=battle wait=plain status=422 ms=\d+$/);
    assert.deepEqual(
      events.filter((e) => e.code !== "started").map((e) => [e.op, e.status, e.code]),
      [
        ["battle (plain)", 422, null],
        ["battle (plain)", 429, null],
        ["battle (plain)", 400, null],
      ],
    );
    assert.ok(!JSON.stringify(events).includes("unknown_map") && !logs.join("\n").includes("unknown_map"));
  });

  it("our own 400 for a body that isn't JSON, 413 past 1 MiB, 400 for another wait word: before the worker is asked", async () => {
    assert.equal((await battle("t1", "", { body: "id=1" })).status, 400);
    const big = battleBody("big-request", { pad: "x".repeat(1024 * 1024) });
    const res = await battle("t1", "", { body: big });
    assert.equal(res.status, 413);
    assert.equal((await res.json()).error.code, "too_large");
    assert.equal((await battle("t1", "wait:0", { wait: "poll" })).status, 400);
    assert.equal((await battle("t1", "wait:0", { wait: "async", idem: "a b" })).status, 400);
    assert.equal(seen.length, 0);
  });

  it("a worker that doesn't answer in time 504, refused 502, a name its certificate doesn't have 502, an answer past 4 MiB 502: our words, nothing of where", async () => {
    battleTimeout = 200;
    let res = await battle("t1", "wait:600");
    assert.equal(res.status, 504);
    assert.equal(JSON.parse(await clean(res)).error.code, "upstream_timeout");
    res = await call("t2", "status", { key: other.key });
    assert.equal(res.status, 502);
    assert.deepEqual(JSON.parse(await clean(res)).error, { code: "upstream_refused", message: "t2 refused the connection (its worker may be down)." });
    res = await call("t3", "status");
    assert.equal(res.status, 502);
    assert.equal(JSON.parse(await clean(res)).error.code, "upstream_tls");
    battleTimeout = 5000;
    res = await battle("t1", "big");
    assert.equal(res.status, 502);
    assert.equal(JSON.parse(await clean(res)).error.code, "upstream_too_large");
    res = await battle("t1", "drop");
    assert.equal(res.status, 502);
    assert.equal(JSON.parse(await clean(res)).error.code, "upstream_reset");
    assert.ok(logs.some((l) => /op=status status=502 upstream_refused ms=\d+$/.test(l)));
    for (const l of logs) for (const leak of ["127.0.0.1", "armata.internal", dir]) assert.ok(!l.includes(leak), l);
  });
});

describe("the Armata bridge: the limits", () => {
  it("120 statuses a minute per key, then 429 with Retry-After; another key has its own", async () => {
    for (let i = 0; i < 120; i++) assert.equal((await call("t1", "status")).status, 200);
    const res = await call("t1", "status");
    assert.equal(res.status, 429);
    // (the rest of the minute since the first call: under a loaded machine the 120 calls before it take seconds)
    const wait = Number(res.headers.get("retry-after"));
    assert.ok(wait >= 30 && wait <= 60, `retry-after ${wait}`);
    assert.equal((await call("t1", "status", { key: other.key })).status, 200);
  });

  it("60 battles sent a minute per key, every way to wait counted; then 429 before the worker is asked", async () => {
    // (10 async: under the 16 jobs a key may hold)
    for (let i = 0; i < 60; i++) {
      const wait = i < 10 ? "async" : i % 2 ? "plain" : "stream";
      const res = await battle("t1", `b${i}`, { wait });
      assert.equal(res.status, wait === "async" ? 202 : 200, String(i));
      await res.text();
    }
    const before = seen.length;
    const res = await battle("t1", "b60", { wait: "stream" });
    assert.equal(res.status, 429);
    assert.equal((await res.json()).error.code, "rate_limited");
    await sleep(50);
    assert.equal(seen.length, before);
  });

  it("30 pools a minute per key", async () => {
    for (let i = 0; i < 30; i++) assert.equal((await pool(statusOnly.key)).status, 200);
    assert.equal((await pool(statusOnly.key)).status, 429);
  });

  it("16 async jobs a key not collected: 429 too_many_jobs before the worker is asked; reading one frees its place; another key has its own", async () => {
    assert.equal(ARMATA_LIMITS.jobsPerKey, 16);
    const made: string[] = [];
    for (let i = 0; i < 16; i++) made.push((await (await battle("t1", `j${i}`, { wait: "async" })).json()).job);
    await until(() => jobs.list(full.row.id, "t1").every((j) => j.state === "done"));
    const asked = seen.length;
    const full16 = await battle("t1", "j16", { wait: "async" });
    assert.equal(full16.status, 429);
    assert.equal((await full16.json()).error.code, "too_many_jobs");
    assert.equal(full16.headers.get("retry-after"), "10");
    assert.equal(seen.length, asked);
    assert.equal((await battle("t1", "o1", { wait: "async", key: other.key })).status, 202);
    assert.equal((await (await poll(made[0])).json()).state, "done");
    assert.equal((await battle("t1", "j17", { wait: "async" })).status, 202);
  });

  it("600 job polls a minute per key, the list among them", async () => {
    const j = await (await battle("t1", "p1", { wait: "async" })).json();
    for (let i = 0; i < 599; i++) await poll(j.job);
    assert.equal((await list()).status, 200);
    const over = await poll(j.job);
    assert.equal(over.status, 429);
    assert.equal((await list()).status, 429);
  });
});

describe("the Armata bridge: a battle's three ways to wait", () => {
  it("plain: none and X-Bridge-Wait: plain are the worker's answer as it came; the header means nothing on a status", async () => {
    for (const wait of [undefined, "plain", "Plain"]) {
      const res = await battle("t1", "wait:0", { wait });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
      assert.deepEqual(await res.json(), resultOf("wait:0"));
    }
    const status = await call("t1", "status", { headers: { "x-bridge-wait": "stream" } });
    assert.equal(status.headers.get("content-type"), "application/json; charset=utf-8");
  });

  it("stream: 200 at once, running lines while the worker works, then its status and JSON as written on the last line", async () => {
    const t0 = Date.now();
    const res = await battle("t1", "wait:300", { wait: "stream" });
    assert.ok(Date.now() - t0 < 200, "the head comes before the worker answers");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/x-ndjson; charset=utf-8");
    assert.equal(res.headers.get("cache-control"), "no-store, no-transform");
    const got = await lines(res);
    assert.deepEqual(got.at(-1)!.v, { state: "done", status: 200, body: resultOf("wait:300") });
    assert.ok(got.length >= 4 && got.slice(0, -1).every((l) => l.v.state === "running" && typeof l.v.elapsed === "number"));
    for (const l of got) for (const leak of LEAKS()) assert.ok(!l.raw.includes(leak), leak);
    // a worker's 4xx: a done line with its status and JSON; its JSON as it wrote it (a number past 2^53 kept)
    let more = await lines(await battle("t1", "x", { wait: "stream", body: battleBody("x", { mapSha256: "0".repeat(64) }) }));
    assert.deepEqual(more.at(-1)!.v, { state: "done", status: 422, body: { error: { code: "unknown_map", message: "no such map here" } } });
    more = await lines(await battle("t1", "pretty", { wait: "stream" }));
    assert.equal(more.at(-1)!.raw, '{"state":"done","status":200,"body":{   "id": "pretty",   "ticks": 12345678901234567890 }}');
    assert.deepEqual(
      logs.filter((l) => !l.endsWith(" started")).map((l) => l.replace(/ms=\d+$/, "ms=")),
      ["[peers] armata key=armata-agent server=t1 op=battle wait=stream status=422 ms="],
    );
    assert.equal(logs.filter((l) => l.endsWith("op=battle wait=stream started")).length, 3);
  });

  it("stream: too slow, refused, cut or past 4 MiB is a failed line in our words; the client leaving closes the call", async () => {
    battleTimeout = 200;
    let got = await lines(await battle("t1", "wait:600", { wait: "stream" }));
    assert.deepEqual(got.at(-1)!.v, { state: "failed", status: 504, error: { code: "upstream_timeout", message: "t1 didn't answer in time." } });
    battleTimeout = 5000;
    got = await lines(await battle("t1", "big", { wait: "stream" }));
    assert.equal((got.at(-1)!.v.error as { code: string }).code, "upstream_too_large");
    got = await lines(await battle("t2", "wait:0", { wait: "stream", key: other.key }));
    assert.equal((got.at(-1)!.v.error as { code: string }).code, "upstream_refused");
    for (const l of got) for (const leak of LEAKS()) assert.ok(!l.raw.includes(leak), leak);
    const ac = new AbortController();
    const res = await battle("t1", "wait:3000", { wait: "stream", signal: ac.signal });
    await res.body!.getReader().read();
    await until(() => seen.some((s) => s.body.includes("wait:3000")));
    ac.abort();
    await until(() => abandoned.includes("wait:3000"));
    await until(() => logs.some((l) => / wait=stream client gone, call to the worker closed ms=\d+$/.test(l)));
  });

  it("async: 202 with a job at once; running, then the worker's outcome, the same again; another key's, another server's, a made-up one: 404", async () => {
    const res = await battle("t1", "wait:250", { wait: "async" });
    assert.equal(res.status, 202);
    const j = await res.json();
    assert.equal(j.state, "running");
    assert.match(j.job, /^fj_[A-Za-z0-9_-]{54}$/);
    assert.equal(j.poll, `/admin/api/peer/armata/t1/v1/battle/${j.job}`);
    assert.equal(res.headers.get("location"), j.poll);
    let p = await poll(j.job);
    assert.equal(p.status, 202);
    assert.equal(p.headers.get("retry-after"), "10");
    await until(async () => (await poll(j.job)).status === 200);
    const done = { job: j.job, state: "done", status: 200, body: resultOf("wait:250") };
    p = await poll(j.job);
    assert.equal(p.headers.get("cache-control"), "no-store");
    assert.deepEqual(JSON.parse(await clean(p)), done);
    assert.deepEqual(await (await poll(j.job)).json(), done);
    assert.equal((await poll(j.job, "t1", other.key)).status, 404, "another key's");
    assert.equal((await poll(j.job, "t3")).status, 404, "under another server");
    assert.equal((await poll(`fj_${"A".repeat(54)}`)).status, 404);
    assert.equal((await poll("../status")).status, 404);
    assert.equal((await api().job(new Request(`${BASE}/t1/v1/status/${j.job}`, { headers: { "x-api-key": full.key } }), "t1", "status", j.job)).status, 404);
    assert.equal((await api().job(new Request(`${BASE}/t1/v1/battle/${j.job}`, { method: "POST", headers: { "x-api-key": full.key } }), "t1", "battle", j.job)).status, 404);
    // a restart: the same secret, another process: "lost", to its key only
    jobs = new FrontierJobs({ secret: jobsSecret(ENC, "armata"), perKey: ARMATA_LIMITS.jobsPerKey });
    assert.equal((await (await poll(j.job)).json()).state, "lost");
    assert.equal((await poll(j.job, "t1", other.key)).status, 404);
    assert.deepEqual(events.map((e) => [e.op, e.code]), [["battle (async)", "started"]]);
  });

  it("async: a battle whose answer never came is failed, in our words", async () => {
    battleTimeout = 150;
    const j = await (await battle("t1", "wait:600", { wait: "async" })).json();
    await until(async () => (await poll(j.job)).status === 200);
    assert.deepEqual(JSON.parse(await clean(await poll(j.job))), { job: j.job, state: "failed", status: 504, error: { code: "upstream_timeout", message: "t1 didn't answer in time." } });
    assert.match(logs.at(-1)!, /^\[peers\] armata key=armata-agent server=t1 op=battle wait=async status=504 upstream_timeout ms=\d+$/);
  });

  it("an idempotency key: the same body again is the same job, one battle; another body 409; another worker or API key another job; plain and stream ignore it", async () => {
    const asked = () => seen.filter((s) => s.url === "/v1/battle").length;
    const first = await (await battle("t1", "wait:150", { wait: "async", idem: "run-1" })).json();
    const again = await battle("t1", "wait:150", { wait: "async", idem: "run-1" });
    assert.equal(again.status, 202);
    const r = await again.json();
    assert.deepEqual([r.job, r.state, r.repeated, r.poll], [first.job, "running", true, first.poll]);
    await until(async () => (await poll(first.job)).status === 200);
    const ended = await battle("t1", "wait:150", { wait: "async", idem: "run-1" });
    assert.equal(ended.status, 200);
    const e = await ended.json();
    assert.deepEqual([e.job, e.state, e.repeated, typeof e.finishedAt], [first.job, "done", true, "string"]);
    assert.ok(!("body" in e));
    // another body, even only its spacing
    for (const body of [battleBody("wait:151"), JSON.stringify(JSON.parse(battleBody("wait:150")), null, 1)]) {
      const clash = await battle("t1", "", { wait: "async", idem: "run-1", body });
      assert.equal(clash.status, 409);
      const err = (await clash.json()).error;
      assert.equal(err.code, "idempotency_mismatch");
      assert.ok(err.message.includes(first.job));
    }
    assert.equal(asked(), 1, "the worker was asked once");
    const theirs = await (await battle("t1", "wait:150", { wait: "async", idem: "run-1", key: other.key })).json();
    assert.notEqual(theirs.job, first.job);
    const t3 = await (await battle("t3", "wait:150", { wait: "async", idem: "run-1" })).json();
    assert.notEqual(t3.job, first.job);
    assert.equal((await battle("t1", "wait:0", { wait: "plain", idem: "run-1" })).status, 200);
    await lines(await battle("t1", "wait:0", { wait: "stream", idem: "run-1" }));
    await until(() => asked() === 4);
  });

  it("the list: the key's own jobs on that worker, newest first, never an outcome", async () => {
    assert.deepEqual((await (await list()).json()).jobs, []);
    const a = await (await battle("t1", "wait:0", { wait: "async", idem: "first" })).json();
    await sleep(5);
    const b = await (await battle("t1", "wait:2000", { wait: "async" })).json();
    await battle("t1", "wait:0", { wait: "async", key: other.key });
    await until(() => jobs.list(full.row.id, "t1")[1]?.state === "done");
    const res = await list();
    assert.equal(res.status, 200);
    const text = await clean(res);
    assert.ok(!text.includes("finalDigest"), "no outcome");
    const got = JSON.parse(text);
    assert.equal(got.server, "t1");
    assert.deepEqual(
      got.jobs.map((x: Record<string, unknown>) => [x.job, x.state, x.idempotencyKey, x.read, x.poll]),
      [
        [b.job, "running", null, false, b.poll],
        [a.job, "done", "first", false, a.poll],
      ],
    );
    assert.equal((await (await list("t1", other.key)).json()).jobs.length, 1);
    assert.equal((await list("t2")).status, 404);
  });
});

describe("the Armata bridge beside the frontier bridge", () => {
  const frontier = () =>
    frontierApi({
      store,
      limiters: { reads: new RateLimiter(), badAuth: new RateLimiter() },
      frontierLimiter: new RateLimiter(),
      jobs: frontierJobs,
      basePath: "/admin",
      dir: () => dir,
      timeoutMs: () => 3000,
      log: () => {},
    });
  let frontierJobs = new FrontierJobs({ secret: jobsSecret(ENC, "frontier") });

  it("an Armata job's id is a 404 on the frontier route, and a frontier job's on the Armata route: same key, server and APP_ENC_KEY, another label", async () => {
    frontierJobs = new FrontierJobs({ secret: jobsSecret(ENC, "frontier"), boot: jobs.boot });
    assert.ok(!jobsSecret(ENC, "frontier").equals(jobsSecret(ENC, "armata")));
    const a = await (await battle("t1", "wait:0", { wait: "async" })).json();
    const f = await (
      await frontier().call(new Request("http://localhost/api/peer/frontier/t1/v1/battle", { method: "POST", body: battleBody("wait:0"), headers: { "x-api-key": full.key, "x-bridge-wait": "async" } }), "t1", "battle")
    ).json();
    assert.match(f.job, /^fj_/);
    await until(async () => (await poll(a.job)).status === 200);
    const fpoll = (id: string) => frontier().job(new Request(`http://localhost/api/peer/frontier/t1/v1/battle/${id}`, { headers: { "x-api-key": full.key } }), "t1", "battle", id);
    await until(async () => (await fpoll(f.job)).status === 200);
    assert.equal((await fpoll(a.job)).status, 404, "an Armata job on the frontier route");
    assert.equal((await poll(f.job)).status, 404, "a frontier job on the Armata route");
    assert.deepEqual([jobs.list(full.row.id, "t1").length, frontierJobs.list(full.row.id, "t1").length], [1, 1]);
  });

  it("the frontier bridge's inventory names no Armata worker, and armata.json no frontier one: each reads its own file", async () => {
    const r = await readArmataConfig(dir);
    assert.ok(r.state === "ok");
    assert.deepEqual(r.config.servers.map((s) => [s.name, s.port]), [["t1", port], ["t2", closedPort], ["t3", port], ["t4", port]]);
    assert.equal((await frontier().call(new Request("http://localhost/api/peer/frontier/t3/v1/status", { headers: { "x-api-key": full.key } }), "t3", "status")).status, 404);
  });

  it("the same certificate files, an agent of its own: neither bridge replaces the other's", async () => {
    const files = { cert: path.join(dir, "bridge-client.pem"), key: path.join(dir, "bridge-client.key"), ca: path.join(dir, "server-ca.pem") };
    const f = await agentFor(files);
    const a = (await loadArmata(dir)).agent;
    assert.notEqual(f, a);
    assert.equal(await agentFor(files), f);
    assert.equal(await agentFor(files, "armata"), a);
  });
});

describe("the Armata bridge: configured or not, migrated or not", () => {
  async function withFile(text: string | null, fn: () => Promise<void>) {
    const other = await fs.mkdtemp(path.join(os.tmpdir(), "armata-inv-"));
    for (const f of ["bridge-client.pem", "bridge-client.key", "server-ca.pem"]) await fs.copyFile(path.join(dir, f), path.join(other, f));
    if (text !== null) await fs.writeFile(path.join(other, "armata.json"), text);
    bridgeDir = other;
    try {
      await fn();
    } finally {
      bridgeDir = dir;
      await fs.rm(other, { recursive: true, force: true });
    }
  }
  const allCalls = async () => [
    await call("t1", "status"),
    await battle("t1", "wait:0", { wait: "async" }),
    await list(),
    await pool(),
    await poll(newJobId(jobsSecret(ENC, "armata"), jobs.boot, full.row.id, "t1")),
  ];

  it("503 not_configured without armata.json, with one of another shape (no bridge, a relative path), or switched off; never saying where", async () => {
    for (const text of [null, "{", JSON.stringify({ servers: SERVERS() }), armataJson(SERVERS(), null), armataJson(SERVERS(), { enabled: "yes" }), armataJson(SERVERS(), { enabled: true }, { cert: "rel.pem" }), armataJson(SERVERS(), { enabled: false, battleMinutes: 30 })]) {
      await withFile(text, async () => {
        for (const res of await allCalls()) {
          assert.equal(res.status, 503, String(text));
          assert.deepEqual(JSON.parse(await clean(res)).error, { code: "not_configured", message: "The Armata bridge isn't configured on this server." });
        }
      });
    }
    // certificates named but not there: the same
    await withFile(armataJson(SERVERS(), { enabled: true }, { ca: "/nowhere/ca.pem" }), async () => {
      assert.equal((await call("t1", "status")).status, 503);
    });
    assert.equal(seen.length, 0);
    // switched on again, the files named explicitly: as before
    await withFile(armataJson(SERVERS(), { enabled: true, battleMinutes: 5 }, { cert: path.join(dir, "bridge-client.pem"), key: path.join(dir, "bridge-client.key"), ca: path.join(dir, "server-ca.pem") }), async () => {
      assert.equal((await call("t1", "status")).status, 200);
    });
  });

  it("before migration 0051: 503 not_ready on every call, nothing asked (a key without the scope still 403, no key 401)", async () => {
    dbReady = false;
    for (const res of await allCalls()) {
      assert.equal(res.status, 503);
      assert.equal((await res.json()).error.code, "not_ready");
    }
    assert.equal((await call("t1", "status", { key: talkOnly.key })).status, 403);
    assert.equal((await call("t1", "status", { key: "" })).status, 401);
    assert.equal(seen.length, 0);
  });

  it("armata.json's rules: port 8444 and 30 minutes unless said, the frontier bridge's certificate files unless named; errors name no value", () => {
    const defaults = { cert: "/d/bridge-client.pem", key: "/d/bridge-client.key", ca: "/d/server-ca.pem" };
    const ok = parseArmataConfig({ servers: { t2: { host: "t2.x", ip: "10.128.5.204" }, t1: { ip: "10.0.0.2", port: 9000, note: " first\nworker " } }, bridge: { enabled: true } }, defaults);
    assert.ok(!("error" in ok));
    assert.deepEqual(
      ok.servers.map((s) => [s.name, s.host, s.port, s.enabled, s.note]),
      [
        ["t1", "10.0.0.2", 9000, true, "first worker"],
        ["t2", "t2.x", 8444, true, null],
      ],
    );
    assert.deepEqual([ok.cert, ok.key, ok.ca, ok.bridge], [defaults.cert, defaults.key, defaults.ca, { enabled: true, battleMinutes: 30 }]);
    const named = parseArmataConfig({ servers: {}, bridge: { enabled: false, battleMinutes: 240 }, cert: "/a", key: "/b", ca: "/c" }, defaults);
    assert.ok(!("error" in named) && named.cert === "/a" && named.ca === "/c" && named.servers.length === 0 && named.bridge.battleMinutes === 240);
    for (const bad of [
      null,
      [],
      { servers: {} },
      { servers: [], bridge: { enabled: true } },
      { servers: { t1: { ip: "not an ip" } }, bridge: { enabled: true } },
      { servers: { "T 1": { ip: "10.0.0.1" } }, bridge: { enabled: true } },
      { servers: { t1: { ip: "10.0.0.1", enabled: "yes" } }, bridge: { enabled: true } },
      { servers: { t1: { ip: "10.0.0.1", port: 70000 } }, bridge: { enabled: true } },
      { servers: {}, bridge: { enabled: true, battleMinutes: 0 } },
      { servers: {}, bridge: { enabled: true, battleMinutes: 241 } },
      { servers: {}, bridge: { enabled: true }, cert: "relative.pem" },
    ]) {
      const r = parseArmataConfig(bad, defaults);
      assert.ok("error" in r, JSON.stringify(bad));
      assert.ok(!/10\.0\.0\.1|not an ip|relative/.test(r.error), r.error);
    }
  });

  it("a grant names its workers (never all) and its calls", () => {
    assert.deepEqual(armataGrantInput({ workers: ["t2", "t1", "t1"], calls: "status" }), { workers: ["t1", "t2"], calls: "status" });
    for (const bad of [{ workers: "all", calls: "all" }, { workers: ["t1", "all"], calls: "status" }, { workers: ["T1"], calls: "all" }, { workers: ["t1"], calls: "battle" }, null, []]) assert.ok("error" in armataGrantInput(bad), JSON.stringify(bad));
  });
});

describe("the Armata bridge: GET /api/peer", () => {
  const peers = (armataMinutes: () => Promise<number | null>) =>
    peerApi({ store, limiters: { reads: new RateLimiter(), badAuth: new RateLimiter() }, basePath: "/admin", battleMinutes: async () => 65, armataBattleMinutes: armataMinutes });
  const about = (key: string, minutes: () => Promise<number | null> = async () => 45) => peers(minutes).about(new Request("http://localhost/api/peer", { headers: { "x-api-key": key, "x-real-ip": "203.0.113.5" } }));

  it("for a key without the scope, byte for byte the document it was (armata.json not even read)", async () => {
    for (const k of [talkOnly, frontierOnly]) {
      let asked = 0;
      const text = await (
        await about(k.key, async () => {
          asked++;
          return 45;
        })
      ).text();
      const before = JSON.stringify(withFileTransfers(aboutKey(k.row, "/admin", "203.0.113.5", k.row.scopes.includes("frontier") ? 65 : undefined), k.row.scopes, "/admin"));
      assert.equal(text, before, k.row.name);
      assert.ok(!text.includes("armata"));
      assert.equal(asked, 0);
    }
  });

  it("for a key with it: its grant in words, the calls it may make, the limits and the wait modes, with armata.json's limit", async () => {
    const a = await (await about(full.key)).json();
    assert.deepEqual(a.peer.scopes, ["talk", "frontier", "armata"]);
    assert.deepEqual(a.armata.grant, { workers: "t1, t3", calls: "status and battles" });
    assert.ok(a.armata.battleModes.stream.includes("application/x-ndjson") && a.armata.battleModes.async.includes("16 jobs"));
    assert.ok(a.armata.battleModes.limits.startsWith("45 minutes"));
    assert.deepEqual(a.armata.limits, { statusPerMinute: 120, poolPerMinute: 30, battlesPerMinute: 60, requestBytes: 1048576, answerBytes: 4194304, battleMinutes: 45, asyncJobs: 16, jobPollsPerMinute: 600 });
    for (const e of ["GET /admin/api/peer/armata", "GET /admin/api/peer/armata/<server>/v1/status", "POST /admin/api/peer/armata/<server>/v1/battle", "GET /admin/api/peer/armata/<server>/v1/battle/<job>", "GET /admin/api/peer/armata/<server>/v1/battle"]) {
      assert.ok(e in a.endpoints, e);
    }
    assert.ok(!Object.keys(a.endpoints).some((e) => /armata.*session/.test(e)));
    // (the frontier part is as it was)
    assert.ok(a.frontier && a.battleModes);
    const s = await (await about(statusOnly.key, async () => null)).json();
    assert.deepEqual(s.armata.grant, { workers: "t1", calls: "status only" });
    assert.ok(!("battleModes" in s.armata) && !Object.keys(s.endpoints).some((e) => /armata.*battle/.test(e)));
    const n = await (await about(noGrant.key)).json();
    assert.deepEqual(n.armata.grant, { workers: "none", calls: "status only" });
    assert.match(n.armata.statement, /no Armata worker yet/);
    // withArmata leaves a document alone for a key without the scope: the very object
    const doc = { endpoints: {} };
    assert.equal(withArmata(doc, { scopes: ["frontier"] }, "/admin"), doc);
  });
});
