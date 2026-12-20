// node --test deploy/tests
//
// deploy/setup-server.mjs as install.sh runs it: a real server on a free port, its files in a temp folder, the
// installer's pid file naming this test (running) or a process that has ended (gone).
import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "setup-server.mjs");
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "setup-server-test-"));
const children = new Set();
after(() => {
  for (const c of children) c.kill("SIGKILL");
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const startTime = (pid) => {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  return stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[19];
};
// A pid file for a process that has ended: a short child, waited for.
function deadPidLine() {
  const r = spawnSync("bash", ["-c", 'echo "$$ $(awk \'{print $22}\' /proc/$$/stat)"']);
  return r.stdout.toString().trim();
}
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

let n = 0;
/** A setup page with its own folder. opts: installer ("alive" | "dead" | "none"), host, progress, env, code. */
async function page(opts = {}) {
  const dir = path.join(ROOT, `p${++n}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  const port = await freePort();
  const installer = opts.installer ?? "alive";
  if (installer === "alive") fs.writeFileSync(`${dir}/installer.pid`, `${process.pid} ${startTime(process.pid)}\n`);
  if (installer === "dead") fs.writeFileSync(`${dir}/installer.pid`, deadPidLine() + "\n");
  if (opts.host) fs.writeFileSync(`${dir}/host`, opts.host + "\n");
  if (opts.progress) fs.writeFileSync(`${dir}/progress`, opts.progress);
  if (opts.code !== null) fs.writeFileSync(`${dir}/code`, (opts.code ?? "0123456789abcdef01234567") + "\n", { mode: 0o600 });
  const env = {
    PATH: process.env.PATH,
    SETUP_PORT: String(port),
    SETUP_HOST_FILE: `${dir}/host`,
    SETUP_CODE_FILE: `${dir}/code`,
    SETUP_LOG: "/var/log/genie-install.log",
    SETUP_RERUN: "sudo bash /opt/x/deploy/install.sh",
    SETUP_CHECK_MS: "100",
    ...opts.env,
  };
  const child = spawn(process.execPath, [SERVER], { env, stdio: ["ignore", "ignore", "pipe"] });
  children.add(child);
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  const base = `http://127.0.0.1:${port}`;
  // Up when it answers (or gone, for a page that refuses to start).
  for (let i = 0; i < 50; i++) {
    if (child.exitCode !== null) break;
    try {
      await fetch(`${base}/setup/status`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return {
    dir,
    child,
    exited,
    stderr: () => stderr,
    status: async () => (await fetch(`${base}/setup/status`)).json(),
    html: async () => (await fetch(`${base}/`)).text(),
    confirm: (fields) =>
      fetch(`${base}/setup/confirm`, { method: "POST", body: new URLSearchParams(fields), redirect: "manual" }),
    stop: () => child.kill("SIGKILL"),
  };
}
const form = {
  token: "0123456789abcdef" + "01234567", // (in two pieces: no long value given to a secret name sits in the file)
  host: "box.example.com",
  username: "paul",
  password: "Secret123!",
  password2: "Secret123!",
  startdev: "1",
};

describe("/setup/status: the state to poll", () => {
  it("awaiting-host while the installer waits; the form, and no ready banner, in the page", async () => {
    const p = await page();
    const s = await p.status();
    assert.equal(s.state, "awaiting-host");
    assert.equal(s.installer.running, true);
    assert.equal(s.installer.basis, "pid");
    const html = await p.html();
    assert.match(html, /<body data-state="awaiting-host">/);
    assert.match(html, /name="password"/);
    assert.doesNotMatch(html, /Admin is ready/);
    p.stop();
  });

  it("installing, with the stage under way; the banner absent from the HTML until there's something to say", async () => {
    const p = await page({ host: "box.example.com", progress: "host|done\ndeps|done\ndb|running\n" });
    const s = await p.status();
    assert.equal(s.state, "installing");
    assert.equal(s.current, "db");
    assert.equal(s.stages.find((x) => x.key === "db").state, "running");
    const html = await p.html();
    assert.match(html, /<body data-state="installing">/);
    assert.match(html, /<div class="banner" id="banner" role="status" data-state="" hidden><\/div>/);
    assert.doesNotMatch(html, /Admin is ready/);
    p.stop();
  });

  it("ready once the installer says so; the banner rendered then, and only then", async () => {
    const p = await page({ host: "box.example.com", progress: "host|done\nstart|done\nready|done\n" });
    const s = await p.status();
    assert.equal(s.state, "ready");
    assert.equal(s.ready, true);
    assert.match(await p.html(), /data-state="ready">✓ Admin is ready\. Redirecting…<\/div>/);
    p.stop();
  });

  it("failed, the installer gone: where, how, and what to do", async () => {
    const p = await page({
      installer: "dead",
      host: "box.example.com",
      progress: "host|done\ndeps|failed\ninstaller|failed|exit 129 (SIGHUP) during: Ensuring user 'genie'\n",
    });
    const s = await p.status();
    assert.equal(s.state, "failed");
    assert.equal(s.current, "deps");
    assert.equal(s.installer.running, false);
    assert.equal(s.installer.detail, "exit 129 (SIGHUP) during: Ensuring user 'genie'");
    assert.match(s.message, /^Setup failed at “Install dependencies” \(exit 129 \(SIGHUP\) during: Ensuring user 'genie'\)\. The installer is not running\./);
    assert.match(s.message, /sudo bash \/opt\/x\/deploy\/install\.sh/);
    assert.match(s.message, /\/var\/log\/genie-install\.log/);
    assert.equal(s.rerun, "sudo bash /opt/x/deploy/install.sh");
    const html = await p.html();
    assert.match(html, /<body data-state="failed">/);
    assert.match(html, /role="alert" data-state="failed">Setup failed at/);
    p.stop();
  });

  it("failed at the self-check: its stage between start and the hand-over, the installer's sentence in the message", async () => {
    const why = "admin.service doesn't start admin/server.mjs (it runs: /usr/bin/node next start), so the terminals can't connect.";
    const p = await page({ installer: "dead", host: "box.example.com", progress: `host|done\nstart|done\nselfcheck|running\nselfcheck|failed\ninstaller|failed|${why}\n` });
    const s = await p.status();
    assert.equal(s.state, "failed");
    assert.equal(s.current, "selfcheck");
    assert.deepEqual(s.stages.slice(-3).map((x) => `${x.key}:${x.state}`), ["start:done", "selfcheck:failed", "ready:pending"]);
    assert.ok(s.message.startsWith(`Setup failed at “Check terminals” (${why})`), s.message);
    p.stop();
  });

  it("stopped: the installer gone without a word (kill -9); a stage it left running shows stopped", async () => {
    const p = await page({ installer: "dead", host: "box.example.com", progress: "host|done\ndeps|running\n" });
    const s = await p.status();
    assert.equal(s.state, "stopped");
    assert.equal(s.stages.find((x) => x.key === "deps").state, "stopped");
    assert.match(s.message, /^The installer is not running: it stopped before finishing\./);
    p.stop();
  });

  it("a pid since given to another process doesn't count as the installer", async () => {
    const p = await page({ installer: "none", host: "box.example.com", progress: "host|done\n" });
    fs.writeFileSync(`${p.dir}/installer.pid`, `${process.pid} 1\n`);   // this pid, another start time
    assert.equal((await p.status()).state, "stopped");
    p.stop();
  });

  it("no pid file (an older installer): stopped only once the progress file is older than SETUP_STALE_SEC", async () => {
    const p = await page({ installer: "none", host: "box.example.com", progress: "host|done\ndeps|running\n", env: { SETUP_STALE_SEC: "60" } });
    let s = await p.status();
    assert.equal(s.state, "installing");
    assert.equal(s.installer.basis, "progress");
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(`${p.dir}/progress`, old, old);
    s = await p.status();
    assert.equal(s.state, "stopped");
    p.stop();
  });
});

describe("the host confirmation", () => {
  it("is taken while the installer waits: the values written root-only, the host last", async () => {
    const p = await page();
    const r = await p.confirm(form);
    assert.equal(r.status, 200);
    for (const f of ["admin-user", "admin-pass", "start-dev", "host"]) {
      assert.equal(fs.statSync(`${p.dir}/${f}`).mode & 0o777, 0o600, f);
    }
    assert.equal(fs.readFileSync(`${p.dir}/admin-pass`, "utf8"), "Secret123!\n");
    assert.equal((await p.status()).state, "installing");
    p.stop();
  });

  it("is refused when nobody would act on it: the installer is gone", async () => {
    const p = await page({ installer: "dead" });
    const r = await p.confirm(form);
    assert.equal(r.status, 409);
    assert.match(await r.text(), /The installer is not running/);
    assert.ok(!fs.existsSync(`${p.dir}/host`));
    const html = await p.html();
    assert.match(html, /<body data-state="stopped">/);
    assert.doesNotMatch(html, /name="password"/);
    p.stop();
  });

  it("needs the setup code, read from SETUP_CODE_FILE (not the environment)", async () => {
    const p = await page();
    assert.equal((await p.confirm({ ...form, token: "f".repeat(24) })).status, 400);
    assert.ok(!fs.existsSync(`${p.dir}/host`));
    p.stop();
  });

  it("isn't offered ungated: a code file named but missing stops the server", async () => {
    const p = await page({ code: null });
    assert.equal(await p.exited, 1);
    assert.match(p.stderr(), /no setup code in .*; not starting an ungated setup form/);
  });
});

describe("its own end", () => {
  it("goes by itself SETUP_LINGER_SEC after its installer is gone with the install failed, and clears its pid file", async () => {
    const pidFile = path.join(ROOT, "wizard-linger.pid");
    const p = await page({
      installer: "dead",
      host: "box.example.com",
      progress: "host|done\ndeps|failed\ninstaller|failed|exit 1\n",
      env: { SETUP_LINGER_SEC: "1", SETUP_WIZARD_PID_FILE: pidFile },
    });
    fs.writeFileSync(pidFile, `${p.child.pid} 1\n`);
    const t0 = Date.now();
    assert.equal(await p.exited, 0);
    assert.ok(Date.now() - t0 >= 700, "not before the linger");
    assert.match(p.stderr(), /the installer is gone \(install failed\)/);
    assert.ok(!fs.existsSync(pidFile));
  });

  it("goes SETUP_READY_LINGER_SEC after a ready install whose installer is gone", async () => {
    const p = await page({ installer: "dead", host: "box.example.com", progress: "ready|done\n", env: { SETUP_READY_LINGER_SEC: "0", SETUP_LINGER_SEC: "3600" } });
    assert.equal(await p.exited, 0);
  });

  it("stays while its installer runs, whatever the state", async () => {
    const p = await page({
      host: "box.example.com",
      progress: "host|done\nmigrate|failed\n",
      env: { SETUP_LINGER_SEC: "0", SETUP_READY_LINGER_SEC: "0" },
    });
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(p.child.exitCode, null);
    const s = await p.status();
    assert.equal(s.state, "installing", "a stage failed but the installer goes on (migrate is not fatal)");
    p.stop();
  });
});
