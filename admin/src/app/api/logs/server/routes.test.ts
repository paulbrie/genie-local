// The Server logs' routes (#971): each one, each method, for an admin session only (no cookie, a forged or expired
// one, the projects' gate, an API key or a bearer token all get 401 and nothing else); then, signed in, on a test
// instance's fake /var/log (LOGS_TRIM_TEST_ROOT) with a stand-in journalctl: the summary, a page, the journal, and a
// trim's whole flow (a dry run, its confirmation used once, by the same person, for the same trim, then the record).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";

import { createGateToken, createSessionToken, SESSION_COOKIE } from "@/lib/session";
import { GET as fileGET } from "./file/route";
import { GET as journalGET } from "./journal/route";
import { GET as unitsGET } from "./journal/units/route";
import { GET as summaryGET } from "./route";
import { GET as trimGET, POST as trimPOST } from "./trim/route";

const DAY = 86_400_000;
const ID = "0123456789abcdef0123456789abcdef";
const saved = { ...process.env };
const KEYS = ["APP_ENC_KEY", "LOGS_TRIM_TEST_ROOT", "LOGS_TRIM_HISTORY", "RUN_LOG_ROOT", "JOURNALCTL_BIN", "DATABASE_URL"];
let base: string, root: string, history: string, admin: string;

const url = (p: string) => `http://localhost/api/logs/server${p}`;
function req(p: string, { cookie, method = "GET", body, headers = {} }: { cookie?: string; method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const h: Record<string, string> = { ...headers };
  if (cookie !== undefined) h.cookie = cookie;
  if (body !== undefined) h["content-type"] = "application/json";
  return new NextRequest(url(p), { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
}
const as = (token: string) => `${SESSION_COOKIE}=${token}`;

type Handler = (r: NextRequest) => Promise<Response>;
const ROUTES: [string, string, Handler, unknown?][] = [
  ["GET", "", summaryGET],
  ["GET", "/file?path=syslog", fileGET],
  ["GET", "/journal", journalGET],
  ["GET", "/journal/units", unitsGET],
  ["GET", "/journal/units?top=1", unitsGET],
  ["GET", "/trim", trimGET],
  ["POST", "/trim", trimPOST, { action: "delete-rotated", paths: ["syslog.2.gz"], dryRun: true }],
  ["POST", "/trim", trimPOST, { action: "delete-rotated", paths: ["syslog.2.gz"], dryRun: false, confirmId: "x" }],
];

async function put(rel: string, data: string | Buffer, daysAgo = 0) {
  const abs = path.join(root, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, data);
  const t = new Date(Date.now() - daysAgo * DAY);
  await fs.utimes(abs, t, t);
}

before(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "logs-server-routes-")));
  root = path.join(base, "varlog");
  history = path.join(base, "state", "history.jsonl");
  await put("syslog", "today\n");
  await put("syslog.1", "yesterday\n", 1);
  await put("syslog.2.gz", Buffer.alloc(5000, 1), 40);
  await put("auth.log", "203.0.113.9 sshd\n");
  await put(`journal/${ID}/system.journal`, Buffer.alloc(4096, 1));
  await put(`journal/${ID}/system@${ID}-0000000000000001-0006000000000000.journal`, Buffer.alloc(8192, 1), 60);
  await fs.mkdir(path.join(base, "projects"));
  await fs.writeFile(path.join(base, "projects", "app-dev.log"), "app\n");
  const stub = path.join(base, "journalctl");
  const line = JSON.stringify({ __CURSOR: "c0", __REALTIME_TIMESTAMP: "1798656907000000", PRIORITY: "6", _SYSTEMD_UNIT: "nginx.service", MESSAGE: "hello" });
  await fs.writeFile(stub, `#!/bin/sh\ncase "$*" in *--field=*) echo nginx.service ;; *) echo '${line}' ;; esac\n`, { mode: 0o755 });
  process.env.APP_ENC_KEY = randomBytes(32).toString("base64");
  process.env.LOGS_TRIM_TEST_ROOT = root;
  process.env.LOGS_TRIM_HISTORY = history;
  process.env.RUN_LOG_ROOT = path.join(base, "projects");
  process.env.JOURNALCTL_BIN = stub;
  // (a Genie person's session is checked against the Users list: here a database that isn't there, so it is refused)
  process.env.DATABASE_URL = "postgres://nobody@127.0.0.1:1/none";
  admin = await createSessionToken();
});
after(async () => {
  for (const k of KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  await fs.rm(base, { recursive: true, force: true });
});

describe("the server logs' routes are for an admin session only", () => {
  it("no session, a forged, expired or gate token, an API key or a bearer token: 401, nothing more", async () => {
    const expired = await createSessionToken(-10);
    const gate = await createGateToken({ sub: "admin", exp: Date.now() + 3_600_000 });
    const forged = `${admin.slice(0, -4)}AAAA`;
    const otherKey = await (async () => {
      const k = process.env.APP_ENC_KEY;
      process.env.APP_ENC_KEY = randomBytes(32).toString("base64");
      const t = await createSessionToken();
      process.env.APP_ENC_KEY = k;
      return t;
    })();
    const asks: { cookie?: string; headers?: Record<string, string> }[] = [
      {},
      { cookie: as("") },
      { cookie: as("garbage") },
      { cookie: as(forged) },
      { cookie: as(expired) },
      { cookie: as(otherKey) },
      { cookie: as(gate) },
      { cookie: `spiridus_gate=${gate}` },
      { headers: { "x-api-key": "anything" } },
      { headers: { authorization: `Bearer ${admin}` } },
    ];
    for (const [method, p, handler, body] of ROUTES) {
      for (const a of asks) {
        const res = await handler(req(p, { ...a, method, body }));
        assert.equal(res.status, 401, `${method} ${p} ${JSON.stringify(a).slice(0, 60)}`);
        const text = await res.text();
        assert.equal(text, JSON.stringify({ error: "unauthorized" }));
      }
    }
    assert.equal(await fs.stat(history).then(() => true, () => false), false, "nothing recorded");
    assert.ok(await fs.stat(path.join(root, "syslog.2.gz")), "nothing removed");
  });
  it("every route there is on the list above", async () => {
    const found: string[] = [];
    const walk = async (dir: string, rel: string) => {
      for (const e of await fs.readdir(dir, { withFileTypes: true })) {
        if (e.isDirectory()) await walk(path.join(dir, e.name), `${rel}/${e.name}`);
        else if (e.name === "route.ts") found.push(rel);
      }
    };
    await walk(import.meta.dirname, "");
    const listed = new Set(ROUTES.map(([, p]) => p.split("?")[0]));
    assert.deepEqual(found.sort(), [...listed].sort());
  });
});

describe("signed in, on a test instance's fake /var/log", () => {
  it("the summary: the disk, the journal by owner, the files grouped, the helper in test mode", async () => {
    const res = await summaryGET(req("", { cookie: as(admin) }));
    assert.equal(res.status, 200);
    const s = await res.json();
    assert.equal(s.test, true);
    assert.equal(s.root, root);
    assert.equal(s.floorDays, 30);
    assert.equal(s.helper.state, "test");
    assert.equal(s.helper.floorDays, 30);
    assert.match(s.helper.install, /^sudo sh -c 'visudo -cf .*\/ops\/admin-supervisor\.sudoers && install -o root -g root -m 0755 .*\/ops\/ft-logs-trim \/usr\/local\/bin\/ft-logs-trim && install -o root -g root -m 0440 /);
    assert.equal(s.journal.files, 2);
    assert.deepEqual(s.journal.atFloor, { files: 1, bytes: 8192 });
    assert.deepEqual(s.varlog.groups.find((g: { id: string }) => g.id === "syslog").files.map((f: { name: string }) => f.name), ["syslog", "syslog.1", "syslog.2.gz"]);
    assert.equal(s.apps.files, 1);
    assert.ok(s.disk.total > 0);
  });
  it("a page of a file, refusals in words", async () => {
    const ok = await fileGET(req("/file?path=syslog", { cookie: as(admin) }));
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).content, "today\n");
    assert.equal((await fileGET(req("/file?path=../etc/passwd", { cookie: as(admin) }))).status, 400);
    assert.equal((await fileGET(req("/file", { cookie: as(admin) }))).status, 400);
    assert.equal((await fileGET(req("/file?path=nope.log", { cookie: as(admin) }))).status, 404);
  });
  it("the journal and its units (a stand-in journalctl)", async () => {
    const j = await journalGET(req("/journal?scope=system&unit=nginx.service", { cookie: as(admin) }));
    assert.equal(j.status, 200);
    assert.deepEqual((await j.json()).entries.map((e: { message: string }) => e.message), ["hello"]);
    assert.equal((await journalGET(req("/journal?scope=system&unit=-rf", { cookie: as(admin) }))).status, 400);
    const u = await unitsGET(req("/journal/units", { cookie: as(admin) }));
    assert.deepEqual((await u.json()).system, ["nginx.service"]);
  });
  it("a trim: the dry run changes nothing and gives a confirmation; the run needs it, once, for that trim, by that person", async () => {
    const ask = { action: "delete-rotated", paths: ["syslog.2.gz", "syslog.1"] };
    const dry = await trimPOST(req("/trim", { cookie: as(admin), method: "POST", body: ask }));
    assert.equal(dry.status, 200, "no dryRun: a dry run");
    const d = await dry.json();
    assert.equal(d.dryRun, true);
    assert.equal(d.output.mode, "dry-run");
    assert.deepEqual(d.output.total, { bytes: d.output.lines[0].bytes, count: 1 });
    assert.equal(d.output.lines[1].reason, "floor");
    assert.ok(await fs.stat(path.join(root, "syslog.2.gz")));
    assert.equal(typeof d.confirmId, "string");

    const run = (body: object, cookie = as(admin)) => trimPOST(req("/trim", { cookie, method: "POST", body: { ...ask, ...body, dryRun: false } }));
    assert.equal((await run({})).status, 409, "no confirmation");
    assert.equal((await run({ confirmId: "made-up" })).status, 409);
    assert.equal((await run({ confirmId: d.confirmId, paths: ["syslog.2.gz"] })).status, 409, "another trim");
    assert.ok(await fs.stat(path.join(root, "syslog.2.gz")), "still there");

    const d2 = await (await trimPOST(req("/trim", { cookie: as(admin), method: "POST", body: ask }))).json();
    const someone = await createSessionToken(3600, "user:someone@example.com");
    // (a person whose access can't be checked, the database being away, is refused before any confirmation is looked at)
    assert.equal((await run({ confirmId: d2.confirmId }, as(someone))).status, 401);
    const ok = await run({ confirmId: d2.confirmId });
    assert.equal(ok.status, 200);
    const o = await ok.json();
    assert.equal(o.output.mode, "run");
    assert.equal(o.record.by, "admin");
    assert.equal(o.record.ok, true);
    assert.equal(o.record.files, 1);
    assert.equal(o.record.test, true);
    await assert.rejects(fs.stat(path.join(root, "syslog.2.gz")));
    assert.ok(await fs.stat(path.join(root, "syslog.1")), "the floor kept it");
    assert.equal((await run({ confirmId: d2.confirmId })).status, 409, "used once");

    const h = await (await trimGET(req("/trim", { cookie: as(admin) }))).json();
    assert.equal(h.history.length, 1);
    assert.deepEqual(h.history[0].args, { paths: ["syslog.2.gz", "syslog.1"] });
    assert.equal(h.history[0].freed, o.record.freed);
    const lines = (await fs.readFile(history, "utf8")).trim().split("\n");
    assert.equal(lines.length, 1, "one record: dry runs aren't recorded");
  });
  it("refuses a trim the page wouldn't ask for, before the helper", async () => {
    for (const body of [
      { action: "journal-vacuum", keepDays: 29 },
      { action: "journal-vacuum" },
      { action: "delete-rotated", paths: ["syslog"] },
      { action: "delete-rotated", paths: ["/etc/shadow.1"] },
      { action: "truncate", path: "auth.log" },
      { action: "rm", path: "syslog" },
      "not an object",
    ]) {
      const res = await trimPOST(req("/trim", { cookie: as(admin), method: "POST", body }));
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    assert.ok(await fs.stat(path.join(root, "auth.log")));
  });
  it("the journal's dry run and run, and a truncate under the minimum kept", async () => {
    const ask = { action: "journal-vacuum", keepDays: 30 };
    const d = await (await trimPOST(req("/trim", { cookie: as(admin), method: "POST", body: ask }))).json();
    assert.equal(d.output.total.count, 1);
    const r = await (await trimPOST(req("/trim", { cookie: as(admin), method: "POST", body: { ...ask, dryRun: false, confirmId: d.confirmId } }))).json();
    assert.equal(r.record.files, 1);
    assert.ok(await fs.stat(path.join(root, "journal", ID, "system.journal")), "the active file stays");
    const t = await (await trimPOST(req("/trim", { cookie: as(admin), method: "POST", body: { action: "truncate", path: "syslog" } }))).json();
    assert.equal(t.output.lines[0].reason, "too-small");
  });
});
