// Asking Muse as a child process (doing-muse.ts): against a stub of the muse command (what it is given: the prompt on
// stdin, never in its arguments; a short environment without the admin's own; its exit codes read; a deadline that
// kills it), then the repository's real tools/muse/muse against tools/muse/mockpod.py (a temp settings folder, a temp
// ledger: no call ever reaches the real pod; skipped without python3).
import { strict as assert } from "node:assert";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { askMuse, dailyCap, doingJob, doingOn, museEnv, readMuseAccess, type Env } from "./doing-muse";

const STUB = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const dir = process.env.MUSE_STATE_DIR;
const input = fs.readFileSync(0, "utf8");
fs.appendFileSync(path.join(dir, "calls.jsonl"), JSON.stringify({ argv: process.argv.slice(2), stdin: input, env: Object.keys(process.env).sort() }) + "\\n");
const mode = JSON.parse(fs.readFileSync(path.join(dir, "mode.json"), "utf8"));
if (process.argv[2] === "config") { process.stdout.write(mode.config ?? ""); process.exit(mode.configCode ?? 0); }
process.stderr.write("muse: the pod at pod-abc123.example answered\\nmuse: 812 in, 64 out (counted), first token 0.4 s, 2.3 s, job x\\n");
const end = () => { process.stdout.write(mode.answer ?? ""); process.exit(mode.code ?? 0); };
if (mode.sleep) setTimeout(end, mode.sleep * 1000); else end();
`;

describe("muse ask as a child process (a stub)", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "doing-muse-"));
  const bin = path.join(dir, "muse");
  const state = path.join(dir, "state");
  writeFileSync(bin, STUB);
  chmodSync(bin, 0o755);
  execFileSync("mkdir", ["-p", state]);
  const env: Env = { PATH: process.env.PATH, HOME: dir, MUSE_BIN: bin, MUSE_STATE_DIR: state, DATABASE_URL: "postgres://not-for-muse", ANTHROPIC_API_KEY: "not-for-muse" };
  const mode = (m: Record<string, unknown>) => writeFileSync(path.join(state, "mode.json"), JSON.stringify(m));
  const calls = () => (existsSync(path.join(state, "calls.jsonl")) ? readFileSync(path.join(state, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[]; stdin: string; env: string[] }) : []);
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("sends the prompt on stdin, asks for 16,000 tokens of room, names the day's job, and reads the answer and the usage", async () => {
    mode({ answer: "Training stage 3 on seed 2\n" });
    const a = await askMuse("What is T-4 doing?\nTitle: x", { job: doingJob(Date.parse("2026-12-20T23:59:00Z")), env });
    assert.deepEqual(a, { ok: true, text: "Training stage 3 on seed 2\n", tokensIn: 812, tokensOut: 64 });
    const [c] = calls();
    assert.deepEqual(c.argv, ["ask", "--job", "chief-doing-20261220", "--max-tokens", "16000", "-"]);
    assert.equal(c.stdin, "What is T-4 doing?\nTitle: x");
    // (the child's environment: what muse needs, never the admin's database URL or keys)
    assert.ok(!c.env.includes("DATABASE_URL") && !c.env.includes("ANTHROPIC_API_KEY") && !c.env.includes("MUSE_BIN"), c.env.join(","));
    assert.ok(c.env.includes("MUSE_STATE_DIR") && c.env.includes("PATH") && c.env.includes("HOME"));
  });

  it("reads muse's exit codes: refused, budget, the pod down, the answer cut; and keeps none of its error stream", async () => {
    for (const [code, outcome] of [[65, "refused"], [75, "budget"], [69, "failed"], [1, "failed"], [78, "failed"], [70, "timeout"], [9, "failed"]] as const) {
      mode({ answer: "partial", code });
      const a = await askMuse("q", { job: "chief-doing-20261220", env });
      assert.equal(a.ok, false);
      if (!a.ok) {
        assert.equal(a.outcome, outcome, String(code));
        assert.doesNotMatch(a.why, /pod-abc123/);
      }
    }
  });

  it("stops a call at its deadline", async () => {
    mode({ answer: "late", sleep: 30 });
    const t = Date.now();
    const a = await askMuse("q", { job: "chief-doing-20261220", env, timeoutMs: 400 });
    assert.ok(Date.now() - t < 5_000);
    assert.deepEqual([a.ok, !a.ok && a.outcome], [false, "timeout"]);
  });

  it("says so when the command isn't there", async () => {
    const a = await askMuse("q", { job: "chief-doing-20261220", env: { ...env, MUSE_BIN: path.join(dir, "nothing") } });
    assert.deepEqual([a.ok, !a.ok && a.outcome, !a.ok && a.why], [false, "failed", "the muse command isn't there"]);
  });

  it("reads the allowed projects from `muse config projects --json`, strictly", async () => {
    mode({ config: '{"projects": ["robotic-arm", "genie-local", "../etc", 7], "ready": true}' });
    assert.deepEqual(await readMuseAccess(env), { projects: ["robotic-arm", "genie-local"], ready: true });
    assert.deepEqual(calls().at(-1)?.argv, ["config", "projects", "--json"]);
    mode({ config: '{"projects": [], "ready": false}', configCode: 78 });
    assert.deepEqual(await readMuseAccess(env), { projects: [], ready: false });
    mode({ config: '{"projects": ["robotic-arm"], "ready": true, "base_url": "x"}', configCode: 1 });
    assert.equal(await readMuseAccess(env), null);
    mode({ config: "projects allowed: robotic-arm" });
    assert.equal(await readMuseAccess(env), null);
    mode({ config: '{"projects": "robotic-arm", "ready": true}' });
    assert.equal(await readMuseAccess(env), null);
  });

  it("is on where the muse tool is set up, unless CHIEF_DOING says; the daily cap is a setting", () => {
    const cfg = path.join(dir, "cfg");
    assert.equal(doingOn({ MUSE_CONFIG_DIR: cfg }), false);
    execFileSync("mkdir", ["-p", cfg]);
    writeFileSync(path.join(cfg, "config.toml"), "");
    assert.equal(doingOn({ MUSE_CONFIG_DIR: cfg }), true);
    assert.equal(doingOn({ MUSE_CONFIG_DIR: cfg, CHIEF_DOING: "off" }), false);
    assert.equal(doingOn({ MUSE_CONFIG_DIR: path.join(dir, "none"), CHIEF_DOING: "on" }), true);
    assert.equal(dailyCap({}), 300);
    assert.equal(dailyCap({ CHIEF_DOING_DAILY: "40" }), 40);
    assert.equal(dailyCap({ CHIEF_DOING_DAILY: "0" }), 0);
    assert.equal(dailyCap({ CHIEF_DOING_DAILY: "lots" }), 300);
    assert.deepEqual(Object.keys(museEnv({ PATH: "/bin", HOME: "/h", SECRET: "x", MUSE_CONFIG_DIR: "/c" })).sort(), ["HOME", "LANG", "MUSE_CONFIG_DIR", "PATH"]);
  });
});

// ─── The real command against the mock pod ──────────────────────────────────

const REPO = path.resolve(import.meta.dirname, "..", "..", "..", "..");
const MUSE = path.join(REPO, "tools", "muse", "muse");
const hasPython = (() => {
  try {
    execFileSync("python3", ["--version"]);
    return existsSync(MUSE);
  } catch {
    return false;
  }
})();

describe("the real tools/muse/muse against its mock pod", { skip: !hasPython && "no python3 or tools/muse here" }, () => {
  const KEY = `test-key-${"Wd4".repeat(6)}`;
  let dir = "";
  let mock: ChildProcess | null = null;
  let port = 0;
  let env: Env = {};

  before(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "doing-mock-"));
    mock = spawn("python3", ["-I", "-B", path.join(REPO, "tools", "muse", "mockpod.py"), "--key", KEY], { stdio: ["ignore", "pipe", "ignore"] });
    port = await new Promise<number>((resolve, reject) => {
      mock!.stdout!.setEncoding("utf8");
      mock!.stdout!.once("data", (s: string) => (/^port (\d+)/.test(s) ? resolve(Number(/^port (\d+)/.exec(s)![1])) : reject(new Error(s))));
      mock!.once("exit", () => reject(new Error("the mock pod didn't start")));
    });
    const cfg = path.join(dir, "config");
    execFileSync("mkdir", ["-m", "700", "-p", cfg, path.join(dir, "state"), path.join(dir, "projects")]);
    writeFileSync(path.join(cfg, "config.toml"), `[endpoint]\nbase_url = "http://127.0.0.1:${port}/v1"\nmodel = "muse-mock"\n[timeouts]\nretry_waits = [0.05, 0.05]\n[privacy]\nprojects = ["robotic-arm"]\n`, { mode: 0o600 });
    writeFileSync(path.join(cfg, "key"), `${KEY}\n`, { mode: 0o600 });
    env = { PATH: process.env.PATH, HOME: dir, MUSE_BIN: MUSE, MUSE_CONFIG_DIR: cfg, MUSE_STATE_DIR: path.join(dir, "state"), MUSE_PROJECTS_ROOT: path.join(dir, "projects"), MUSE_TEST_LOOPBACK: "1" };
  });
  after(() => {
    mock?.kill();
    rmSync(dir, { recursive: true, force: true });
  });

  const posts = async () => ((await (await fetch(`http://127.0.0.1:${port}/_mock/requests`)).json()) as { method: string }[]).filter((r) => r.method === "POST").length;

  it("reads the allowed projects, and never the pod's address", async () => {
    assert.deepEqual(await readMuseAccess(env), { projects: ["robotic-arm"], ready: true });
  });

  it("asks through the gate: the answer on stdout, the call in the day's job of muse's ledger", async () => {
    const a = await askMuse("Write the one-line status of a piece of work.\n<material>\nTitle: Robotic arm\n</material>", { job: "chief-doing-20261220", env });
    assert.ok(a.ok, JSON.stringify(a));
    if (a.ok) assert.equal(a.text, "This is the mock pod's answer.\n");
    assert.ok(a.tokensIn! > 0 && a.tokensOut! > 0);
    const job = JSON.parse(readFileSync(path.join(dir, "state", "jobs", "chief-doing-20261220.json"), "utf8")) as { calls: number };
    assert.equal(job.calls, 1);
    assert.equal(await posts(), 1);
  });

  it("is refused by the gate, nothing sent, when the thread's text holds a secret's shape", async () => {
    const before = await posts();
    const a = await askMuse(`Status of the work\nWhere it stands: the token is ${"gh"}p_${"Kq3".repeat(12)}`, { job: "chief-doing-20261220", env });
    assert.deepEqual([a.ok, !a.ok && a.outcome], [false, "refused"]);
    assert.equal(await posts(), before);
  });
});
