// The frontier bridge (frontier.ts) against stand-in workers with mutual TLS, made here with throwaway certificates
// (openssl, in a temp folder): the four calls and nothing else, the scope, the body and X-Frontier-Session passed as
// sent and nothing else, only the content type back, 503 without configuration, and never an address, a host name,
// a path or a certificate detail in an answer.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { promises as fs, readFileSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { RateLimiter } from "../portal/core";
import type { PeerApiStore } from "./api";
import { newKey } from "./core";
import { frontierApi } from "./frontier";
import { frontierOp, parseInventory, upstreamFailure } from "./frontier-core";
import type { PeerKey } from "./store";

let dir: string;
let worker: https.Server;
let port: number;
let closedPort: number;
type Seen = { method: string; url: string; headers: Record<string, unknown>; body: Buffer };
let seen: Seen[] = [];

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
          const slow = body.includes('"slow"');
          return void setTimeout(() => json(200, { seq: JSON.parse(body.toString()).seq, session: req.headers["x-frontier-session"] ?? null, result: "win" }), slow ? 600 : 0);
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
  return { key: k.key, row: { id, publicId: k.publicId, keyHash: k.hash, name, note: null, scopes, createdBy: null, createdAt: new Date(), expiresAt: null, revokedAt: null, lastUsedAt: null, paused: false, nudgedAt: null, nudgeError: null } };
}
const withScope = keyRow(1, "frontier-codex", ["frontier"]);
const talkOnly = keyRow(2, "talker", []);
const store: PeerApiStore = {
  keyByPublicId: async (p) => [withScope.row, talkOnly.row].find((k) => k.publicId === p) ?? null,
  touchKey: async () => {},
  postPeerMessage: async () => {
    throw new Error("not here");
  },
  peerThread: async () => [],
};

let logs: string[] = [];
let bridgeDir = "";
const api = () =>
  frontierApi({
    store,
    limiters: { reads: new RateLimiter(), badAuth: new RateLimiter() },
    frontierLimiter: limiter,
    basePath: "/admin",
    dir: () => bridgeDir,
    timeoutMs: (op) => (op.op === "battle" ? 300 : 3000),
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
  logs = [];
  limiter = new RateLimiter();
  bridgeDir = dir;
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
