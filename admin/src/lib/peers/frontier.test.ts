// The frontier bridge (frontier.ts) against stand-in workers with mutual TLS, made here with throwaway certificates
// (openssl, in a temp folder): the four calls and nothing else, the scope, the body and X-Frontier-Session passed as
// sent and nothing else, only the content type back, 503 without configuration, and never an address, a host name,
// a path or a certificate detail in an answer. And a battle's three ways to wait (X-Bridge-Wait): plain as ever,
// stream (heartbeat lines while the worker works, through Next's own piping and compression too, then the outcome;
// the client leaving closes the call to the worker) and async (a job: running, done, another key's, expired, lost
// after a restart, the cap).
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { promises as fs, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { pipeToNodeResponse } from "next/dist/server/pipe-readable";

import { RateLimiter } from "../portal/core";
import type { PeerApiStore } from "./api";
import { aboutKey, newKey } from "./core";
import { frontierApi } from "./frontier";
import { doneText, frontierOp, jobOrigin, newJobId, parseInventory, upstreamFailure, waitModeOf } from "./frontier-core";
import { FrontierJobs } from "./frontier-jobs";
import type { PeerKey } from "./store";

let dir: string;
let worker: https.Server;
let port: number;
let closedPort: number;
type Seen = { method: string; url: string; headers: Record<string, unknown>; body: Buffer };
let seen: Seen[] = [];
/** battles whose connection was closed before the worker answered (the bridge gave up on them) */
let abandoned: number[] = [];

const ssl = (args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: ["ignore", "ignore", "pipe"] });

function makeCerts() {
  ssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-subj", "/CN=frontier test ca", "-days", "2"]);
  for (const [name, ext] of [
    ["server", "subjectAltName=DNS:t1.frontier.internal,IP:127.0.0.1\nextendedKeyUsage=serverAuth"],
    ["client", "extendedKeyUsage=clientAuth"],
  ]) {
    ssl(["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}`]);
    execFileSync("sh", ["-c", `printf '%s\\n' "${ext}" > ${name}.ext`], { cwd: dir });
    ssl(["x509", "-req", "-in", `${name}.csr`, "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", `${name}.crt`, "-days", "2", "-extfile", `${name}.ext`]);
  }
}

const inventory = (servers: Record<string, unknown>) =>
  JSON.stringify({ servers, cert: path.join(dir, "client.crt"), key: path.join(dir, "client.key"), ca: path.join(dir, "ca.crt"), version: "sha256:test" });

before(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "frontier-bridge-test-")));
  makeCerts();
  worker = https.createServer(
    { key: readFileSync(path.join(dir, "server.key")), cert: readFileSync(path.join(dir, "server.crt")), ca: readFileSync(path.join(dir, "ca.crt")), requestCert: true, rejectUnauthorized: true, minVersion: "TLSv1.3" },
    (req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", () => {
        const body = Buffer.concat(parts);
        seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
        const json = (status: number, v: unknown) => {
          res.writeHead(status, { "content-type": "application/json; charset=utf-8", "set-cookie": "worker=1", "x-worker-detail": "10.0.0.9", server: "frontier-worker/1" });
          res.end(JSON.stringify(v));
        };
        if (req.method === "GET" && req.url === "/v1/status") return json(200, { ok: true, version: "w1", busy: 0, capacity: 8 });
        if (req.method === "POST" && req.url === "/v1/session") return body.includes("busy") ? json(409, { error: "a session is open" }) : json(201, { session: "6f1c2d3e-0000-4000-8000-00000000abcd" });
        if (req.method === "DELETE" && req.url === "/v1/session") return void res.writeHead(204).end();
        if (req.method === "POST" && req.url === "/v1/battle") {
          // {seq, task}: a task of "slow" takes 600 ms; {wait, then} waits `wait` ms, then answers as `then` says
          const { seq, task } = JSON.parse(body.toString()) as { seq: number; task?: { wait?: number; then?: string } | string };
          const t = typeof task === "object" && task ? task : {};
          const timer = setTimeout(
            () => {
              if (t.then === "drop") return void req.socket.destroy();
              if (t.then === "409") return json(409, { error: "duplicate result", seq });
              if (t.then === "text") return void res.writeHead(500, { "content-type": "text/plain" }).end("worker broke\n");
              // the worker's own JSON, spread over lines, with a number past 2^53
              if (t.then === "pretty") return void res.writeHead(200, { "content-type": "application/json" }).end(`{\n  "seq": ${seq},\n  "id": 12345678901234567890,\n  "log": "a\\nb"\n}\n`);
              json(200, { seq, session: req.headers["x-frontier-session"] ?? null, result: "win" });
            },
            task === "slow" ? 600 : (t.wait ?? 0),
          );
          res.on("close", () => {
            if (res.writableEnded) return;
            clearTimeout(timer);
            abandoned.push(seq);
          });
          return;
        }
        json(404, { error: "no" });
      });
    },
  );
  await new Promise<void>((r) => worker.listen(0, "127.0.0.1", r));
  port = (worker.address() as AddressInfo).port;
  // a port nothing listens on
  const probe = https.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  closedPort = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
  await fs.writeFile(
    path.join(dir, "inventory.json"),
    inventory({
      t1: { host: "t1.frontier.internal", ip: "127.0.0.1", port },
      t2: { host: "t2.frontier.internal", ip: "127.0.0.1", port: closedPort },
      // the same worker under a name its certificate doesn't have: refused
      t3: { host: "t3.frontier.internal", ip: "127.0.0.1", port },
    }),
  );
});

after(async () => {
  worker?.closeAllConnections();
  await new Promise((r) => worker?.close(r));
  await fs.rm(dir, { recursive: true, force: true });
});

// ─── a key store in memory, keys with and without the scope ────────────────

function keyRow(id: number, name: string, scopes: string[]): { key: string; row: PeerKey } {
  const k = newKey();
  return { key: k.key, row: { id, publicId: k.publicId, keyHash: k.hash, name, note: null, scopes, createdBy: null, createdAt: new Date(), expiresAt: null, revokedAt: null, lastUsedAt: null, paused: false, nudgedAt: null, nudgeError: null, allowedFrom: [] } };
}
const withScope = keyRow(1, "frontier-codex", ["frontier"]);
const talkOnly = keyRow(2, "talker", []);
const otherScoped = keyRow(3, "frontier-other", ["frontier"]);
const store: PeerApiStore = {
  keyByPublicId: async (p) => [withScope.row, talkOnly.row, otherScoped.row].find((k) => k.publicId === p) ?? null,
  touchKey: async () => {},
  postPeerMessage: async () => {
    throw new Error("not here");
  },
  peerThread: async () => [],
};

let logs: string[] = [];
let bridgeDir = "";
const SECRET = Buffer.alloc(32, 7);
let jobs = new FrontierJobs({ secret: SECRET });
let battleTimeout = 300;
const api = () =>
  frontierApi({
    store,
    limiters: { reads: new RateLimiter(), badAuth: new RateLimiter() },
    frontierLimiter: limiter,
    jobs,
    basePath: "/admin",
    dir: () => bridgeDir,
    timeoutMs: (op) => (op.op === "battle" ? battleTimeout : 3000),
    heartbeatMs: 40,
    log: (l) => logs.push(l),
  });
let limiter = new RateLimiter();

const BASE = "http://localhost/api/peer/frontier";
const call = (server: string, op: string, init: RequestInit & { key?: string } = {}) => {
  const headers = new Headers(init.headers);
  if (init.key !== "") headers.set("x-api-key", init.key ?? withScope.key);
  return api().call(new Request(`${BASE}/${server}/v1/${op}`, { ...init, headers }), server, op);
};

/** Nothing of where the workers are, in any answer. */
async function clean(res: Response): Promise<string> {
  const text = await res.text();
  for (const leak of ["127.0.0.1", String(port), String(closedPort), "frontier.internal", dir, ".crt", ".key", "BEGIN", "CN="]) assert.ok(!text.includes(leak), `${leak} in ${text}`);
  for (const [k, v] of res.headers) for (const leak of ["127.0.0.1", "frontier.internal", dir]) assert.ok(!v.includes(leak), `${k}: ${v}`);
  return text;
}

beforeEach(() => {
  seen = [];
  abandoned = [];
  logs = [];
  limiter = new RateLimiter();
  bridgeDir = dir;
  jobs = new FrontierJobs({ secret: SECRET });
  battleTimeout = 300;
});

describe("the frontier bridge: who may", () => {
  it("401 without a key, 403 for a key without the frontier scope, on every endpoint", async () => {
    assert.equal((await call("t1", "status", { key: "" })).status, 401);
    const res = await call("t1", "status", { key: talkOnly.key });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, "forbidden");
    assert.equal((await api().pool(new Request(BASE, { headers: { "x-api-key": talkOnly.key } }))).status, 403);
    assert.equal(seen.length, 0);
  });

  it("exactly four calls pass: anything else is 404, before any worker is asked", async () => {
    assert.ok(frontierOp("GET", "status") && frontierOp("POST", "session") && frontierOp("DELETE", "session") && frontierOp("POST", "battle"));
    for (const [m, op] of [
      ["POST", "status"],
      ["GET", "session"],
      ["GET", "battle"],
      ["DELETE", "battle"],
      ["PUT", "session"],
      ["GET", "config"],
      ["GET", "../status"],
    ]) {
      const res = await call("t1", op, { method: m, body: m === "GET" ? undefined : "{}" });
      assert.equal(res.status, 404, `${m} ${op}`);
    }
    assert.equal((await call("t9", "status")).status, 404);
    assert.equal((await call("T1", "status")).status, 404);
    assert.equal(seen.length, 0);
  });

  it("503 'not configured' without the folder, without the inventory, or with one of another shape; never saying where", async () => {
    bridgeDir = path.join(dir, "nowhere");
    let res = await call("t1", "status");
    assert.equal(res.status, 503);
    assert.equal(JSON.parse(await clean(res)).error.code, "not_configured");
    const other = await fs.mkdtemp(path.join(os.tmpdir(), "frontier-bad-"));
    bridgeDir = other;
    await fs.writeFile(path.join(other, "inventory.json"), JSON.stringify({ servers: {}, cert: "rel", key: "/k", ca: "/c" }));
    res = await call("t1", "status");
    assert.equal(res.status, 503);
    await clean(res);
    assert.equal((await api().pool(new Request(BASE, { headers: { "x-api-key": withScope.key } }))).status, 503);
    await fs.rm(other, { recursive: true });
  });
});

describe("the frontier bridge: the calls", () => {
  it("status: the worker's code and JSON as they are, only its content type back", async () => {
    const res = await call("t1", "status", { headers: { cookie: "admin_session=x", authorization: "Basic eA==" } });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(await clean(res)), { ok: true, version: "w1", busy: 0, capacity: 8 });
    assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
    for (const h of ["set-cookie", "x-worker-detail", "server"]) assert.equal(res.headers.get(h), null, h);
    assert.equal(seen[0].method, "GET");
    assert.equal(seen[0].url, "/v1/status");
    assert.equal(logs.length, 0, "a status isn't logged");
  });

  it("session: the body byte for byte, X-Frontier-Session the only header passed in; 201 back; logged without the body", async () => {
    const body = '{ "version": "abc",\n  "count": 3, "mode": "duel", "base": "é→✓", "settings": {"x": [1,2]} }';
    const res = await call("t1", "session", {
      method: "POST",
      body,
      headers: { "content-type": "text/plain", cookie: "c=1", "x-forwarded-for": "1.2.3.4", "x-other": "no", "x-frontier-session": "6f1c2d3e-0000-4000-8000-00000000abcd" },
    });
    assert.equal(res.status, 201);
    assert.deepEqual(JSON.parse(await clean(res)), { session: "6f1c2d3e-0000-4000-8000-00000000abcd" });
    assert.ok(seen[0].body.equals(Buffer.from(body)));
    assert.deepEqual(Object.keys(seen[0].headers).sort(), ["accept", "connection", "content-length", "content-type", "host", "x-frontier-session"]);
    assert.equal(seen[0].headers["x-frontier-session"], "6f1c2d3e-0000-4000-8000-00000000abcd");
    assert.equal(seen[0].headers["content-type"], "application/json");
    assert.equal(seen[0].headers.host, `t1.frontier.internal:${port}`);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^\[peers\] frontier key=frontier-codex server=t1 op=POST session status=201 ms=\d+$/);
  });

  it("battle: the session header in, the answer back, not logged; a 409 passes as the worker said it, logged", async () => {
    const res = await call("t1", "battle", { method: "POST", body: JSON.stringify({ seq: 7, task: { map: 3 } }), headers: { "x-frontier-session": "6f1c2d3e-0000-4000-8000-00000000abcd" } });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(await clean(res)), { seq: 7, session: "6f1c2d3e-0000-4000-8000-00000000abcd", result: "win" });
    assert.equal(logs.length, 0);
    const busy = await call("t1", "session", { method: "POST", body: '{"mode":"busy"}' });
    assert.equal(busy.status, 409);
    assert.deepEqual(JSON.parse(await clean(busy)), { error: "a session is open" });
    assert.match(logs[0], /op=POST session status=409/);
  });

  it("DELETE session: 204 passes, logged", async () => {
    const res = await call("t1", "session", { method: "DELETE", headers: { "x-frontier-session": "6f1c2d3e-0000-4000-8000-00000000abcd" } });
    assert.equal(res.status, 204);
    assert.equal(await res.text(), "");
    assert.equal(seen[0].method, "DELETE");
    assert.match(logs[0], /op=DELETE session status=204/);
  });

  it("400 for a body that isn't JSON or a session header of another shape; 413 past 1 MiB", async () => {
    assert.equal((await call("t1", "battle", { method: "POST", body: "seq=1" })).status, 400);
    assert.equal((await call("t1", "battle", { method: "POST", body: "{}", headers: { "x-frontier-session": "a b\tc" } })).status, 400);
    const big = JSON.stringify({ seq: 1, task: "x".repeat(1024 * 1024) });
    assert.equal((await call("t1", "battle", { method: "POST", body: big })).status, 413);
    assert.equal(seen.length, 0);
  });

  it("a worker that doesn't answer in time: 504; refused: 502; a name its certificate doesn't have: 502; all in our words", async () => {
    let res = await call("t1", "battle", { method: "POST", body: '{"seq":1,"task":"slow"}' });
    assert.equal(res.status, 504);
    assert.equal(JSON.parse(await clean(res)).error.code, "upstream_timeout");
    res = await call("t2", "status");
    assert.equal(res.status, 502);
    assert.equal(JSON.parse(await clean(res)).error.code, "upstream_refused");
    res = await call("t3", "status");
    assert.equal(res.status, 502);
    assert.equal(JSON.parse(await clean(res)).error.code, "upstream_tls");
    assert.equal(logs.length, 3);
    for (const l of logs) assert.ok(!l.includes("127.0.0.1") && !l.includes("frontier.internal") && !l.includes(dir), l);
  });

  it("the worker asks for our certificate: a call without it is refused", async () => {
    await assert.rejects(
      new Promise((resolve, reject) => {
        const r = https.request({ host: "127.0.0.1", port, servername: "t1.frontier.internal", path: "/v1/status", ca: readFileSync(path.join(dir, "ca.crt")) }, resolve);
        r.on("error", reject);
        r.end();
      }),
    );
  });

  it("120 status calls a minute per key, then 429 with Retry-After; battles aren't capped here", async () => {
    for (let i = 0; i < 120; i++) assert.equal((await call("t1", "status")).status, 200);
    const res = await call("t1", "status");
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get("retry-after")) >= 59);
    assert.equal((await call("t1", "battle", { method: "POST", body: '{"seq":2}' })).status, 200);
  });
});

describe("the frontier bridge: the pool", () => {
  it("every worker by name with its status or why not, in parallel, nothing of where they are", async () => {
    const res = await api().pool(new Request(BASE, { headers: { "x-api-key": withScope.key } }));
    assert.equal(res.status, 200);
    const { servers } = JSON.parse(await clean(res));
    assert.deepEqual(
      servers.map((s: { name: string; httpStatus: number | null; error: string | null }) => [s.name, s.httpStatus, s.error === null]),
      [
        ["t1", 200, true],
        ["t2", null, false],
        ["t3", null, false],
      ],
    );
    assert.deepEqual(servers[0].status, { ok: true, version: "w1", busy: 0, capacity: 8 });
    assert.match(servers[1].error, /refused/);
  });
});

describe("the frontier bridge: rules", () => {
  it("checks the inventory's shape, never naming its values", () => {
    const ok = parseInventory({ servers: { t2: { host: "t2.frontier.internal", ip: "10.128.5.204", port: 8443 }, t10: { host: "t10.x", ip: "10.0.0.1" }, t1: { host: "t1.x", ip: "10.0.0.2", port: 1 } }, cert: "/a", key: "/b", ca: "/c", version: "v" });
    assert.ok(!("error" in ok));
    assert.deepEqual(
      !("error" in ok) && ok.servers.map((s) => [s.name, s.port]),
      [
        ["t1", 1],
        ["t2", 8443],
        ["t10", 8443],
      ],
    );
    for (const bad of [null, [], { servers: {} , cert: "/a", key: "/b", ca: "/c" }, { servers: { t1: { host: "x", ip: "not-an-ip" } }, cert: "/a", key: "/b", ca: "/c" }, { servers: { t1: { host: "x", ip: "10.0.0.1" } }, cert: "a", key: "/b", ca: "/c" }, { servers: { "T 1": { host: "x", ip: "10.0.0.1" } }, cert: "/a", key: "/b", ca: "/c" }]) {
      const r = parseInventory(bad);
      assert.ok("error" in r, JSON.stringify(bad));
      assert.ok(!/10\.0\.0\.1|not-an-ip/.test((r as { error: string }).error));
    }
  });

  it("says what failed in its own words, never the error's", () => {
    const e = Object.assign(new Error("connect ECONNREFUSED 10.128.5.203:8443"), { code: "ECONNREFUSED" });
    const f = upstreamFailure(e, "t1");
    assert.equal(f.status, 502);
    assert.ok(!f.message.includes("10.128"));
    assert.equal(upstreamFailure(Object.assign(new Error("x"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }), "t1").code, "upstream_tls");
    assert.equal(upstreamFailure(Object.assign(new Error("x"), { code: "FRONTIER_TIMEOUT" }), "t1").status, 504);
    assert.equal(upstreamFailure(new Error("who knows"), "t1").code, "upstream_error");
  });
});

// ─── A battle's three ways to wait ──────────────────────────────────────────

const SESSION = "6f1c2d3e-0000-4000-8000-00000000abcd";
const battle = (server: string, task: unknown, o: { wait?: string; key?: string; signal?: AbortSignal; seq?: number } = {}) =>
  call(server, "battle", {
    method: "POST",
    key: o.key,
    signal: o.signal,
    body: JSON.stringify({ seq: o.seq ?? 7, task }),
    headers: { "x-frontier-session": SESSION, ...(o.wait ? { "x-bridge-wait": o.wait } : {}) },
  });
const poll = (id: string, server = "t1", key = withScope.key) => api().job(new Request(`${BASE}/${server}/v1/battle/${id}`, { headers: { "x-api-key": key } }), server, "battle", id);

type Line = { at: number; v: Record<string, unknown>; raw: string };
/** A stream's lines as they came, each with when it came (ms after reading began). */
async function lines(res: Response): Promise<Line[]> {
  const t0 = Date.now();
  const out: Line[] = [];
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const raw = buf.slice(0, i);
      out.push({ at: Date.now() - t0, v: JSON.parse(raw), raw });
      buf = buf.slice(i + 1);
    }
  }
  assert.equal(buf, "", "nothing after the last newline");
  return out;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(ok: () => boolean | Promise<boolean>, ms = 2000) {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) assert.fail("waited in vain");
    await sleep(10);
  }
}
const LEAKS = () => ["127.0.0.1", String(port), String(closedPort), "frontier.internal", dir, ".crt", ".key", "BEGIN", "CN="];

describe("the frontier bridge: a battle, plain", () => {
  it("none and X-Bridge-Wait: plain are as before; another word is 400 before the worker is asked; the header means nothing on other calls", async () => {
    for (const wait of [undefined, "plain", "Plain"]) {
      const res = await battle("t1", { wait: 0 }, { wait });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
      assert.deepEqual(await res.json(), { seq: 7, session: SESSION, result: "win" });
    }
    const bad = await battle("t1", {}, { wait: "poll" });
    assert.equal(bad.status, 400);
    assert.equal(seen.length, 3);
    const status = await call("t1", "status", { headers: { "x-bridge-wait": "stream" } });
    assert.equal(status.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(logs.length, 0);
  });
});

describe("the frontier bridge: a battle, stream", () => {
  it("200 at once, a running line at once and at every beat while the worker works, then its status and JSON as the last line", async () => {
    battleTimeout = 5000;
    const t0 = Date.now();
    const res = await battle("t1", { wait: 400 }, { wait: "stream" });
    assert.ok(Date.now() - t0 < 200, "the head comes before the worker answers");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/x-ndjson; charset=utf-8");
    assert.equal(res.headers.get("cache-control"), "no-store, no-transform");
    const got = await lines(res);
    const last = got.at(-1)!;
    assert.deepEqual(last.v, { state: "done", status: 200, body: { seq: 7, session: SESSION, result: "win" } });
    const beats = got.slice(0, -1);
    assert.ok(beats.every((l) => l.v.state === "running" && typeof l.v.elapsed === "number"));
    assert.equal(beats[0].v.elapsed, 0);
    assert.ok(beats[0].at < 100, `the first line at ${beats[0].at} ms`);
    // (the worker answers at 400 ms: beats every 40 ms came before, each as it was made)
    assert.ok(beats.filter((l) => l.at < 350).length >= 5, JSON.stringify(beats.map((l) => l.at)));
    assert.ok(last.at >= 350);
    assert.equal(seen[0].headers["x-frontier-session"], SESSION);
    assert.equal(logs.length, 0, "a battle isn't logged");
    for (const l of got) for (const leak of LEAKS()) assert.ok(!l.raw.includes(leak), leak);
  });

  it("a worker's 409 or 500 is a done line with its status; its JSON as it wrote it, on one line; an answer that isn't JSON as text", async () => {
    battleTimeout = 5000;
    let got = await lines(await battle("t1", { wait: 50, then: "409" }, { wait: "stream" }));
    assert.deepEqual(got.at(-1)!.v, { state: "done", status: 409, body: { error: "duplicate result", seq: 7 } });
    assert.match(logs[0], /^\[peers\] frontier key=frontier-codex server=t1 op=POST battle wait=stream status=409 ms=\d+$/);
    got = await lines(await battle("t1", { then: "text" }, { wait: "stream" }));
    assert.deepEqual(got.at(-1)!.v, { state: "done", status: 500, body: null, text: "worker broke\n" });
    got = await lines(await battle("t1", { then: "pretty" }, { wait: "stream" }));
    // (12345678901234567890 is past 2^53: re-read as a number it would come out 12345678901234567000)
    assert.equal(got.at(-1)!.raw, '{"state":"done","status":200,"body":{   "seq": 7,   "id": 12345678901234567890,   "log": "a\\nb" }}');
  });

  it("a worker that takes too long, refuses or drops the connection: a failed line in our words, after the beats", async () => {
    battleTimeout = 300;
    let got = await lines(await battle("t1", { wait: 600 }, { wait: "stream" }));
    assert.deepEqual(got.at(-1)!.v, { state: "failed", status: 504, error: { code: "upstream_timeout", message: "t1 didn't answer in time." } });
    assert.ok(got.length >= 5);
    got = await lines(await battle("t2", {}, { wait: "stream" }));
    assert.deepEqual(got.at(-1)!.v, { state: "failed", status: 502, error: { code: "upstream_refused", message: "t2 refused the connection (its worker may be down)." } });
    battleTimeout = 5000;
    got = await lines(await battle("t1", { wait: 150, then: "drop" }, { wait: "stream" }));
    assert.equal(got.at(-1)!.v.state, "failed");
    assert.equal((got.at(-1)!.v.error as { code: string }).code, "upstream_reset");
    assert.ok(got.length >= 3 && got.slice(0, -1).every((l) => l.v.state === "running"));
    assert.equal(logs.length, 3);
    for (const l of logs) for (const leak of ["127.0.0.1", "frontier.internal", dir]) assert.ok(!l.includes(leak), l);
  });

  it("the client leaving closes the call to the worker: the stream cancelled, or the request's signal aborted (as Next does)", async () => {
    battleTimeout = 5000;
    const res = await battle("t1", { wait: 3000 }, { wait: "stream", seq: 21 });
    const reader = res.body!.getReader();
    await reader.read();
    const asked = (seq: number) => seen.some((s) => JSON.parse(s.body.toString()).seq === seq);
    // (once the worker has it: the first line comes before the call is even made)
    await until(() => asked(21));
    await reader.cancel();
    await until(() => abandoned.includes(21));
    const ac = new AbortController();
    const res2 = await battle("t1", { wait: 3000 }, { wait: "stream", seq: 22, signal: ac.signal });
    await res2.body!.getReader().read();
    await until(() => asked(22));
    ac.abort();
    await until(() => abandoned.includes(22));
    await until(() => logs.filter((l) => / wait=stream client gone, call to the worker closed ms=\d+$/.test(l)).length === 2);
  });

  it("through Next's own piping and its compression middleware: not compressed (no-transform), each line sent as it's made", async () => {
    battleTimeout = 5000;
    const req = createRequire(path.join(process.cwd(), "package.json"));
    const compress = (req("next/dist/compiled/compression") as () => (q: http.IncomingMessage, s: http.ServerResponse, next: () => void) => void)();
    const { signalFromNodeResponse } = req("next/dist/server/web/spec-extension/adapters/next-request") as { signalFromNodeResponse: (r: http.ServerResponse) => AbortSignal };
    // as Next's router-server and sendResponse: compression first, the Response's head copied, its body piped
    const server = http.createServer(async (q, s) => {
      compress(q, s, () => {});
      const headers = new Headers({ "x-api-key": withScope.key, "x-frontier-session": SESSION, "x-bridge-wait": "stream" });
      const r = await api().call(new Request(`${BASE}/t1/v1/battle`, { method: "POST", headers, body: JSON.stringify({ seq: 41, task: { wait: 400 } }), signal: signalFromNodeResponse(s) }), "t1", "battle");
      s.statusCode = r.status;
      r.headers.forEach((v, k) => s.setHeader(k, v));
      await pipeToNodeResponse(r.body!, s);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const chunks: { at: number; text: string }[] = [];
      const head = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const r = http.request({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, path: "/", headers: { "accept-encoding": "gzip, deflate, br" } }, resolve);
        r.on("error", reject);
        r.end();
      });
      const t0 = Date.now();
      assert.equal(head.headers["content-encoding"], undefined);
      assert.equal(head.headers["content-type"], "application/x-ndjson; charset=utf-8");
      for await (const c of head) chunks.push({ at: Date.now() - t0, text: String(c) });
      const text = chunks.map((c) => c.text).join("");
      assert.ok(text.endsWith('{"state":"done","status":200,"body":{"seq":41,"session":"6f1c2d3e-0000-4000-8000-00000000abcd","result":"win"}}\n'), text);
      assert.ok(chunks.filter((c) => c.at < 350 && c.text.includes('"state":"running"')).length >= 5, JSON.stringify(chunks.map((c) => c.at)));
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });
});

describe("the frontier bridge: a battle, async", () => {
  it("202 with a job at once; GET: running, then the worker's outcome, the same again; another key's, server's or a made-up job: 404", async () => {
    battleTimeout = 5000;
    const res = await battle("t1", { wait: 300 }, { wait: "async", seq: 31 });
    assert.equal(res.status, 202);
    const j = await res.json();
    assert.equal(j.state, "running");
    assert.match(j.job, /^fj_[A-Za-z0-9_-]{54}$/);
    assert.equal(j.poll, `/admin/api/peer/frontier/t1/v1/battle/${j.job}`);
    assert.equal(res.headers.get("location"), j.poll);
    let p = await poll(j.job);
    assert.equal(p.status, 202);
    assert.equal(p.headers.get("retry-after"), "10");
    assert.deepEqual(Object.keys(await p.json()).sort(), ["elapsed", "job", "since", "state"]);
    await sleep(450);
    const done = { job: j.job, state: "done", status: 200, body: { seq: 31, session: SESSION, result: "win" } };
    p = await poll(j.job);
    assert.equal(p.status, 200);
    assert.equal(p.headers.get("cache-control"), "no-store");
    assert.deepEqual(await p.json(), done);
    assert.deepEqual(await (await poll(j.job)).json(), done);
    assert.equal((await poll(j.job, "t1", otherScoped.key)).status, 404);
    assert.equal((await poll(j.job, "t3")).status, 404);
    assert.equal((await poll(`fj_${"A".repeat(54)}`)).status, 404);
    assert.equal((await poll("../status")).status, 404);
    assert.equal((await poll(j.job, "t1", talkOnly.key)).status, 403);
    assert.equal((await api().job(new Request(`${BASE}/t1/v1/status/${j.job}`, { headers: { "x-api-key": withScope.key } }), "t1", "status", j.job)).status, 404);
    assert.equal(logs.length, 0);
  });

  it("a battle whose answer never came is failed; after a restart its job reads lost (to its key only); 30 minutes after it ended, expired", async () => {
    battleTimeout = 200;
    const j = await (await battle("t1", { wait: 600 }, { wait: "async" })).json();
    await sleep(350);
    assert.deepEqual(await (await poll(j.job)).json(), { job: j.job, state: "failed", status: 504, error: { code: "upstream_timeout", message: "t1 didn't answer in time." } });
    assert.match(logs[0], /op=POST battle wait=async status=504 upstream_timeout/);
    // a restart: a new process, the same secret
    jobs = new FrontierJobs({ secret: SECRET });
    const lost = await poll(j.job);
    assert.equal(lost.status, 200);
    assert.equal((await lost.json()).state, "lost");
    assert.equal((await poll(j.job, "t1", otherScoped.key)).status, 404);
    // kept 30 minutes from its end
    let now = 1_000_000_000;
    jobs = new FrontierJobs({ secret: SECRET, now: () => now });
    battleTimeout = 5000;
    const k = await (await battle("t1", {}, { wait: "async" })).json();
    await until(async () => (await poll(k.job)).status === 200);
    now += 30 * 60_000 - 1;
    assert.equal((await (await poll(k.job)).json()).state, "done");
    now += 1;
    const gone = await poll(k.job);
    assert.equal(gone.status, 200);
    assert.equal((await gone.json()).state, "expired");
    assert.equal(jobs.size, 0);
  });

  it("at most 64 jobs a key not collected yet (here 2): 429 before the worker is asked; reading a finished one frees its place; another key has its own", async () => {
    battleTimeout = 5000;
    jobs = new FrontierJobs({ secret: SECRET, perKey: 2 });
    const a = await (await battle("t1", { wait: 100 }, { wait: "async", seq: 1 })).json();
    assert.equal((await battle("t1", { wait: 100 }, { wait: "async", seq: 2 })).status, 202);
    const full = await battle("t1", {}, { wait: "async", seq: 3 });
    assert.equal(full.status, 429);
    assert.equal((await full.json()).error.code, "too_many_jobs");
    assert.equal(full.headers.get("retry-after"), "10");
    assert.equal((await battle("t1", {}, { wait: "async", seq: 4, key: otherScoped.key })).status, 202);
    await sleep(250);
    assert.deepEqual(seen.map((s) => JSON.parse(s.body.toString()).seq).sort(), [1, 2, 4]);
    // finished but never read: still held
    assert.equal((await battle("t1", {}, { wait: "async", seq: 5 })).status, 429);
    assert.equal((await (await poll(a.job)).json()).state, "done");
    assert.equal((await battle("t1", {}, { wait: "async", seq: 6 })).status, 202);
  });

  it("outcomes already read go first, oldest first, past the memory kept for them; unread ones stay", () => {
    let now = 0;
    const store = new FrontierJobs({ secret: SECRET, now: () => now, readKeptBytes: 130 });
    const ids = [1, 2, 3, 4].map(() => store.create(1, "t1")!.id);
    for (const id of ids) store.finish(id, `{"state":"done","status":200,"body":"${"x".repeat(20)}"}`);
    for (const id of ids.slice(0, 3)) {
      now++;
      assert.equal(store.view(id, 1, "t1").kind, "finished");
    }
    store.prune();
    assert.deepEqual(
      ids.map((id) => store.view(id, 1, "t1").kind),
      ["expired", "finished", "finished", "finished"],
    );
  });
});

describe("the frontier bridge: the wait modes' rules", () => {
  it("X-Bridge-Wait: none or plain, stream, async; anything else null", () => {
    const of = (v?: string) => waitModeOf(new Headers(v === undefined ? {} : { "x-bridge-wait": v }));
    assert.deepEqual([of(), of(""), of("plain"), of(" Stream "), of("async"), of("poll"), of("stream,async")], ["plain", "plain", "plain", "stream", "async", null, null]);
  });

  it("the outcome is one line of JSON: the worker's JSON as written, empty as null, anything else as text", () => {
    assert.equal(doneText(200, '{"a":1}'), '{"state":"done","status":200,"body":{"a":1}}');
    assert.equal(doneText(201, '[1,\r\n2]\n'), '{"state":"done","status":201,"body":[1, 2]}');
    assert.equal(doneText(204, ""), '{"state":"done","status":204,"body":null}');
    assert.deepEqual(JSON.parse(doneText(502, "<html>bad gateway</html>")), { state: "done", status: 502, body: null, text: "<html>bad gateway</html>" });
    for (const t of ['{"a":"x\\ny"}', "{\n}", '"line\\u2028"']) assert.ok(!doneText(200, t).includes("\n"), t);
  });

  it("a job id is bound to its key, its server and its secret; tampered, it is nobody's", () => {
    const boot = Buffer.alloc(8, 1);
    const id = newJobId(SECRET, boot, 1, "t1");
    assert.ok(jobOrigin(id, SECRET, 1, "t1")?.boot.equals(boot));
    assert.equal(jobOrigin(id, SECRET, 2, "t1"), null);
    assert.equal(jobOrigin(id, SECRET, 1, "t2"), null);
    assert.equal(jobOrigin(id, Buffer.alloc(32, 8), 1, "t1"), null);
    const flipped = id.slice(0, 10) + (id[10] === "A" ? "B" : "A") + id.slice(11);
    assert.equal(jobOrigin(flipped, SECRET, 1, "t1"), null);
    assert.notEqual(newJobId(SECRET, boot, 1, "t1"), id);
  });

  it("GET /api/peer and the pool describe the three modes to a key with the scope, and the job's GET", async () => {
    const a = aboutKey({ name: "x", createdAt: new Date(), expiresAt: null, scopes: ["frontier"] }, "/admin");
    assert.ok(a.battleModes?.stream.includes("application/x-ndjson") && a.battleModes.async.includes("lost"));
    assert.ok(Object.keys(a.endpoints).includes("GET /admin/api/peer/frontier/<server>/v1/battle/<job>"));
    assert.ok(!("battleModes" in aboutKey({ name: "x", createdAt: new Date(), expiresAt: null, scopes: [] }, "/admin")));
    const pool = await (await api().pool(new Request(BASE, { headers: { "x-api-key": withScope.key } }))).json();
    assert.deepEqual(Object.keys(pool.battleModes), ["header", "plain", "stream", "async", "limits", "workerSession"]);
  });
});
