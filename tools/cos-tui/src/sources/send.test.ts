// Sending: through the admin (live), and into a tmux pane on a tmux server of the test's own (`tmux -L cos-tui-test`),
// never the default one, where the live sessions are. A choice on screen stops a message before Enter.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import type { Admin } from "./admin.ts";
import { createAdmin } from "./admin.ts";
import { createLiveSource } from "./live.ts";
import { createTmuxSender, type Run, tmuxRunner } from "./tmux.ts";

type Call = { method: "GET" | "POST"; path: string; body?: unknown };

function fakeAdmin(status: string, typedStatus = status) {
  const calls: Call[] = [];
  const admin: Admin = {
    base: "http://test/admin",
    async get<T>(p: string) {
      calls.push({ method: "GET", path: p });
      if (p === "/api/terminals") return { terminals: [{ name: "Chief of Staff", status, chief: true, cwd: "/opt/project" }] } as T;
      throw new Error("not in this test");
    },
    async post<T>(p: string, body: unknown) {
      calls.push({ method: "POST", path: p, body });
      return { ok: true, status: typedStatus } as T;
    },
  };
  return { admin, calls };
}

const box = () => ({ memTotal: 1, memAvailable: 1, cpu: [], cpuMinutes: [], cores: 1, load: 0, disk: null, known: true });

describe("live: sending through the admin", () => {
  it("types the message as one line, then presses Enter", async () => {
    const { admin, calls } = fakeAdmin("claude-idle");
    const source = createLiveSource({ admin, boxSampler: box });
    const r = await source.send("first line\nsecond line");
    assert.deepEqual(r, { ok: true, note: "Its line breaks were sent as spaces." });
    const posts = calls.filter((c) => c.method === "POST");
    assert.deepEqual(posts, [
      { method: "POST", path: "/api/terminals/Chief%20of%20Staff", body: { text: "first line second line" } },
      { method: "POST", path: "/api/terminals/Chief%20of%20Staff", body: { key: "Enter" } },
    ]);
    const shown = source.snapshot().turns.at(-1);
    assert.equal(shown?.role, "owner");
    assert.deepEqual(shown?.parts, [{ kind: "text", text: "first line second line" }], "shown as sent until the transcript has it");
  });

  it("types nothing while its terminal shows a choice", async () => {
    const { admin, calls } = fakeAdmin("claude-input");
    const r = await createLiveSource({ admin, boxSampler: box }).send("1");
    assert.equal(r.ok, false);
    assert.equal(calls.filter((c) => c.method === "POST").length, 0);
  });

  it("leaves Enter unpressed when a choice came up as it was typed", async () => {
    const { admin, calls } = fakeAdmin("claude-idle", "claude-input");
    const r = await createLiveSource({ admin, boxSampler: box }).send("hello");
    assert.equal(r.ok, false);
    const posts = calls.filter((c) => c.method === "POST");
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0].body, { text: "hello" });
  });

  it("sends nothing to a terminal that isn't running Claude", async () => {
    const { admin, calls } = fakeAdmin("idle");
    const r = await createLiveSource({ admin, boxSampler: box }).send("ls");
    assert.equal(r.ok, false);
    assert.equal(calls.filter((c) => c.method === "POST").length, 0);
  });
});

describe("the admin client", () => {
  it("signs in once on a 401, keeps the cookie in memory, and never says the password", async () => {
    const seen: { url: string; cookie: string | null; body: string | null }[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      seen.push({ url, cookie: headers.Cookie ?? null, body: (init.body as string) ?? null });
      if (url.endsWith("/api/login")) return new Response("{}", { status: 200, headers: { "set-cookie": "admin_session=abc; Path=/; HttpOnly" } });
      if (headers.Cookie !== "admin_session=abc") return new Response('{"error":"unauthorized"}', { status: 401 });
      if (url.endsWith("/boom")) return new Response('{"error":"nope"}', { status: 500 });
      return new Response('{"ok":true}', { status: 200 });
    }) as typeof globalThis.fetch;
    const saved = { u: process.env.ADMIN_USER, p: process.env.ADMIN_PASSWORD };
    process.env.ADMIN_USER = "tester";
    process.env.ADMIN_PASSWORD = "s3cret-pass";
    try {
      const admin = createAdmin({ base: "http://127.0.0.1:1/admin", envFile: "/nonexistent", fetch });
      assert.deepEqual(await admin.get("/api/x"), { ok: true });
      assert.deepEqual(await admin.get("/api/y"), { ok: true });
      assert.equal(seen.filter((s) => s.url.endsWith("/api/login")).length, 1);
      await assert.rejects(admin.get("/boom"), (e: Error) => !e.message.includes("s3cret") && /500/.test(e.message));
    } finally {
      process.env.ADMIN_USER = saved.u;
      process.env.ADMIN_PASSWORD = saved.p;
      if (saved.u === undefined) delete process.env.ADMIN_USER;
      if (saved.p === undefined) delete process.env.ADMIN_PASSWORD;
    }
  });
});

describe("tmux: the steps, with a fake tmux", () => {
  const fake = (screens: string[]) => {
    const calls: string[][] = [];
    const run: Run = async (args) => {
      calls.push(args);
      if (args[0] === "capture-pane") return { ok: true, out: screens.shift() ?? "", err: "" };
      return { ok: true, out: "", err: "" };
    };
    return { run, calls };
  };

  it("pastes, looks again, then presses Enter", async () => {
    const { run, calls } = fake(["> ", "> hello"]);
    const r = await createTmuxSender({ socket: "x", target: "t", run, settleMs: 1 }).send("hello\nworld");
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(
      calls.map((c) => c[0]),
      ["capture-pane", "load-buffer", "paste-buffer", "capture-pane", "send-keys"],
    );
    assert.ok(calls[2].includes("-p"), "a bracketed paste");
  });

  it("does nothing while a choice is on screen", async () => {
    const { run, calls } = fake(["Do you want to proceed?\n❯ 1. Yes\n  2. No"]);
    const r = await createTmuxSender({ socket: "x", target: "t", run, settleMs: 1 }).send("1");
    assert.equal(r.ok, false);
    assert.deepEqual(
      calls.map((c) => c[0]),
      ["capture-pane"],
    );
  });

  it("doesn't press Enter when a choice came up during the paste", async () => {
    const { run, calls } = fake(["> ", "Do you want to proceed?\n❯ 1. Yes"]);
    const r = await createTmuxSender({ socket: "x", target: "t", run, settleMs: 1 }).send("go");
    assert.equal(r.ok, false);
    assert.ok(!calls.some((c) => c[0] === "send-keys"));
  });

  it("refuses the default tmux server", () => {
    assert.throws(() => tmuxRunner("default"));
    assert.throws(() => tmuxRunner(""));
  });
});

// A stand-in for Claude Code in a real pane: raw input, bracketed paste on; a paste's line breaks are kept, Enter
// outside a paste submits. It writes what it got to a file. With "prompt" it shows a choice instead and takes nothing.
const FAKE = `
const fs = require("node:fs");
const [log, mode] = process.argv.slice(2);
process.stdin.setRawMode(true);
process.stdout.write("\\x1b[?2004h");
if (mode === "prompt") process.stdout.write("Bash command\\r\\nDo you want to proceed?\\r\\n❯ 1. Yes\\r\\n  2. No\\r\\n");
else process.stdout.write("> ");
let buf = "", pasting = false, raw = "";
process.stdin.on("data", (d) => {
  raw += d.toString("latin1");
  fs.writeFileSync(log + ".raw", raw);
  let s = d.toString();
  while (s.length) {
    if (s.startsWith("\\x1b[200~")) { pasting = true; s = s.slice(6); continue; }
    if (s.startsWith("\\x1b[201~")) { pasting = false; s = s.slice(6); continue; }
    const c = s[0]; s = s.slice(1);
    if (c === "\\r" && !pasting) { fs.appendFileSync(log, JSON.stringify(buf) + "\\n"); buf = ""; process.stdout.write("\\r\\n> "); continue; }
    buf += c === "\\r" ? "\\n" : c;
  }
});
`;

const hasTmux = spawnSync("tmux", ["-V"]).status === 0;

describe("tmux: a real pane on tmux -L cos-tui-test", { skip: !hasTmux && "no tmux here" }, () => {
  const SOCKET = "cos-tui-test";
  let dir = "";
  const tmux = (...args: string[]) => execFileSync("tmux", ["-L", SOCKET, ...args], { encoding: "utf8" });

  before(() => {
    dir = mkdtempSync(path.join(tmpdir(), "cos-tui-test-"));
    writeFileSync(path.join(dir, "fake.cjs"), FAKE);
    tmux("-f", "/dev/null", "new-session", "-d", "-s", "ready", "-x", "100", "-y", "20", `node ${dir}/fake.cjs ${dir}/ready.log`);
    tmux("new-session", "-d", "-s", "prompt", "-x", "100", "-y", "20", `node ${dir}/fake.cjs ${dir}/prompt.log prompt`);
  });
  after(() => {
    spawnSync("tmux", ["-L", SOCKET, "kill-server"]);
    rmSync(dir, { recursive: true, force: true });
  });

  /** Until the fake has drawn its screen (it starts slowly when the tests run side by side). */
  const paneShows = async (target: string, re: RegExp, ms = 8000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (re.test(tmux("capture-pane", "-p", "-t", target))) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`pane ${target} never showed ${re}: ${JSON.stringify(tmux("capture-pane", "-p", "-t", target).slice(0, 300))}`);
  };

  const waitFor = async (file: string, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      try {
        const s = readFileSync(file, "utf8");
        if (s) return s;
      } catch {
        /* not yet */
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    return "";
  };

  it("delivers a message with its line breaks, submitted once", async () => {
    await paneShows("ready", /^>/m);
    const sender = createTmuxSender({ socket: SOCKET, target: "ready", settleMs: 150 });
    const r = await sender.send("line one\nline two with `code` and $HOME and \\x1b[31m");
    assert.deepEqual(r, { ok: true });
    const got = await waitFor(path.join(dir, "ready.log"));
    assert.deepEqual(got.trim().split("\n").map((l) => JSON.parse(l)), ["line one\nline two with `code` and $HOME and \\x1b[31m"]);
  });

  it("sends nothing at all to a pane that shows a choice", async () => {
    await paneShows("prompt", /❯ 1\. Yes/);
    const sender = createTmuxSender({ socket: SOCKET, target: "prompt", settleMs: 150 });
    const r = await sender.send("1");
    assert.equal(r.ok, false);
    await new Promise((r2) => setTimeout(r2, 300));
    let raw = "";
    try {
      raw = readFileSync(path.join(dir, "prompt.log.raw"), "utf8");
    } catch {
      /* nothing came */
    }
    assert.equal(raw, "", "not a byte reached it");
  });
});
