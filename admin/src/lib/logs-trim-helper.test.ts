// ops/ft-logs-trim itself (#971), run as an ordinary user against fake /var/log trees (LOGS_TRIM_TEST_ROOT): what
// each action removes, empties and keeps, the floor, the refusals (links, live files, other folders, other paths),
// the dry run equal to the run, and the test root refused as root (under fakeroot, which fakes root's uid and gives
// no right) and the real /var/log never touched. Never as root, never through sudo.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { parseTrimOutput, vacuumPlan } from "./server-logs-core";
import { journalFiles } from "./server-logs";

const SCRIPT = path.join(import.meta.dirname, "..", "..", "ops", "ft-logs-trim");
const DAY = 86_400_000;
const ID = "0123456789abcdef0123456789abcdef";
const isRoot = process.getuid?.() === 0;
const hasFakeroot = spawnSync("sh", ["-c", "command -v fakeroot"]).status === 0;

let base: string;
const roots: string[] = [];

function helper(root: string | null, args: string[], { fakeroot = false } = {}) {
  const env: NodeJS.ProcessEnv = { NODE_ENV: process.env.NODE_ENV, PATH: "/usr/bin:/bin" };
  if (root !== null) env.LOGS_TRIM_TEST_ROOT = root;
  const r = fakeroot ? spawnSync("fakeroot", ["bash", SCRIPT, ...args], { env, encoding: "utf8" }) : spawnSync("bash", [SCRIPT, ...args], { env, encoding: "utf8" });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, out: parseTrimOutput(r.stdout) };
}

async function file(root: string, rel: string, bytes: number, daysAgo: number) {
  const abs = path.join(root, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, Buffer.alloc(bytes, 97));
  const t = new Date(Date.now() - daysAgo * DAY);
  await fs.utimes(abs, t, t);
  return abs;
}

/** A fresh fake /var/log: syslog and its rotations, auth.log's, nginx's, the journal's files, a few odd things. */
async function tree(): Promise<string> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(base, "varlog-")));
  roots.push(root);
  await file(root, "syslog", 11 * 1024 * 1024, 0);
  await file(root, "syslog.1", 5000, 3);
  await file(root, "syslog.2.gz", 20000, 40);
  await file(root, "auth.log", 300, 0);
  await file(root, "auth.log.1", 400, 12);
  await file(root, "auth.log.2.gz", 500, 45);
  await file(root, "kern.log", 2000, 0);
  await file(root, "dpkg.log", 2000, 50);
  await file(root, "wtmp", 4000, 1);
  await file(root, "btmp.1", 4000, 60);
  await file(root, "nginx/access.log", 12 * 1024 * 1024, 0);
  await file(root, "nginx/access.log.1", 9000, 1);
  await file(root, "nginx/access.log.14.gz", 7000, 35);
  await file(root, "sysstat/sa22.1", 3000, 50);
  const j = `journal/${ID}`;
  await file(root, `${j}/system.journal`, 9000, 0);
  await file(root, `${j}/user-1000.journal`, 9000, 0);
  await file(root, `${j}/system@${ID}-0000000000000001-0006000000000000.journal`, 70000, 90);
  await file(root, `${j}/user-1000@${ID}-0000000000000002-0006000000000001.journal`, 50000, 50);
  await file(root, `${j}/system@00065c170c0b72ca-6093598841ccd626.journal~`, 30000, 40);
  await file(root, `${j}/user-1000@${ID}-0000000000000003-0006000000000002.journal`, 40000, 20);
  await file(root, `${j}/user-1000@${ID}-0000000000000004-0006000000000003.journal`, 40000, 31);
  await file(root, `journal/not-a-machine/system@${ID}-0000000000000009-0006000000000009.journal`, 1000, 90);
  return root;
}

const exists = (p: string) => fs.lstat(p).then(() => true, () => false);

before(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ft-logs-trim-test-")));
});
after(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

describe("ft-logs-trim: who may run it, and where", { skip: isRoot && "these run as an ordinary user" }, () => {
  it("refuses to run at all as an ordinary user without a test root (it is for root, through sudo)", () => {
    const r = helper(null, ["--dry-run", "delete-rotated", "/var/log/syslog.2.gz"]);
    assert.equal(r.code, 2);
    assert.match(r.out.error ?? "", /run as root, through sudo/);
  });
  it("refuses the test root when it runs as root", { skip: !hasFakeroot && "fakeroot isn't installed" }, async () => {
    const root = await tree();
    for (const args of [["info"], ["--dry-run", "delete-rotated", `${root}/syslog.2.gz`], ["delete-rotated", `${root}/syslog.2.gz`]]) {
      const r = helper(root, args, { fakeroot: true });
      assert.equal(r.code, 2, args.join(" "));
      assert.match(r.out.error ?? "", /refused as root/);
    }
    assert.ok(await exists(`${root}/syslog.2.gz`));
  });
  it("refuses / and the real /var/log as a test root, and a path that isn't a folder", async () => {
    for (const t of ["/", "/var/log", "/var/log/nginx", "relative/dir", path.join(base, "nope")]) {
      const r = helper(t, ["info"]);
      assert.equal(r.code, 2, t);
    }
  });
  it("info: its version, its floor and its lists", async () => {
    const root = await tree();
    const r = helper(root, ["info"]);
    assert.equal(r.code, 0);
    assert.equal(r.out.version, 1);
    assert.equal(r.out.floorDays, 30);
    assert.equal(r.out.mode, "info");
    assert.equal(r.out.info?.root, root);
    assert.deepEqual(r.out.info?.truncateNever, ["auth.log", "wtmp", "btmp", "lastlog", "faillog"]);
  });
  it("refuses what isn't one of its actions", async () => {
    const root = await tree();
    for (const args of [[], ["rm", "-rf", "/"], ["--dry-run", "info"], ["info", "x"], ["truncate"], ["truncate", `${root}/syslog`, `${root}/kern.log`], ["delete-rotated"], ["journal-vacuum", "--keep-days"], ["journal-vacuum", "--frobnicate", "1"], ["delete-rotated", "--dry-run", `${root}/syslog.2.gz`]]) {
      const r = helper(root, args);
      assert.equal(r.code, 2, args.join(" "));
    }
    assert.ok(await exists(`${root}/syslog.2.gz`));
  });
});

describe("ft-logs-trim journal-vacuum", { skip: isRoot && "these run as an ordinary user" }, () => {
  const j = (root: string, n: string) => `${root}/journal/${ID}/${n}`;
  it("keep-days: the archived files last written before it, never an active one nor one of the floor", async () => {
    const root = await tree();
    const dry = helper(root, ["--dry-run", "journal-vacuum", "--keep-days", "30"]);
    assert.equal(dry.code, 0);
    const removed = dry.out.lines.filter((l) => l.kind === "remove").map((l) => path.basename(l.path));
    assert.deepEqual(removed, [`system@${ID}-0000000000000001-0006000000000000.journal`, `user-1000@${ID}-0000000000000002-0006000000000001.journal`, "system@00065c170c0b72ca-6093598841ccd626.journal~", `user-1000@${ID}-0000000000000004-0006000000000003.journal`]);
    const kept = Object.fromEntries(dry.out.lines.filter((l) => l.kind === "keep").map((l) => [path.basename(l.path), l.reason]));
    assert.deepEqual(kept, { [`user-1000@${ID}-0000000000000003-0006000000000002.journal`]: "floor", "system.journal": "active", "user-1000.journal": "active" });
    assert.equal(dry.out.record, null);
    for (const n of removed) assert.ok(await exists(j(root, n)), `the dry run left ${n}`);

    const run = helper(root, ["journal-vacuum", "--keep-days", "30"]);
    assert.equal(run.code, 0);
    assert.equal(run.out.mode, "run");
    assert.deepEqual(run.out.lines, dry.out.lines, "the run does what its dry run said");
    assert.deepEqual(run.out.total, dry.out.total);
    for (const n of removed) assert.ok(!(await exists(j(root, n))), `removed ${n}`);
    for (const n of Object.keys(kept)) assert.ok(await exists(j(root, n)), `kept ${n}`);
    assert.ok(await exists(`${root}/journal/not-a-machine/system@${ID}-0000000000000009-0006000000000009.journal`), "not a machine's folder: untouched");
    assert.match(run.out.record ?? "", /action=journal-vacuum keep-days=30 max-size=- freed=\d+ files=4/);
  });
  it("keep-days 45 keeps more; below the floor is refused", async () => {
    const root = await tree();
    const r = helper(root, ["--dry-run", "journal-vacuum", "--keep-days", "45"]);
    assert.equal(r.out.lines.filter((l) => l.kind === "remove").length, 2);
    for (const d of ["29", "0", "-1", "30d", "1e3"]) {
      const bad = helper(root, ["journal-vacuum", "--keep-days", d]);
      assert.equal(bad.code, 2, d);
    }
    assert.match(helper(root, ["journal-vacuum", "--keep-days", "29"]).out.error ?? "", /below the floor of 30 days/);
    assert.equal(helper(root, ["journal-vacuum"]).code, 2);
  });
  it("max-size: oldest first while over it, and the floor still holds at 1 byte", async () => {
    const root = await tree();
    const r = helper(root, ["journal-vacuum", "--max-size", "1K"]);
    assert.equal(r.code, 0);
    assert.deepEqual(r.out.lines.filter((l) => l.kind === "keep").map((l) => l.reason).sort(), ["active", "active", "floor"]);
    assert.ok(await exists(j(root, `user-1000@${ID}-0000000000000003-0006000000000002.journal`)));
    for (const s of ["0", "1.5G", "2GB", "-1M", "9999999T", "1P"]) assert.equal(helper(root, ["journal-vacuum", "--max-size", s]).code, 2, s);
  });
  it("max-size large enough removes nothing", async () => {
    const root = await tree();
    const r = helper(root, ["--dry-run", "journal-vacuum", "--max-size", "1G"]);
    assert.deepEqual(r.out.total, { bytes: 0, count: 0 });
  });
  it("never a link in the journal's folder", async () => {
    const root = await tree();
    const outside = await file(base, `outside-${path.basename(root)}.journal`, 1000, 90);
    const link = j(root, `system@${ID}-00000000000000ff-0006000000000000.journal`);
    await fs.symlink(outside, link);
    const r = helper(root, ["journal-vacuum", "--keep-days", "30"]);
    assert.equal(r.code, 0);
    assert.ok(await exists(link) && (await exists(outside)));
    assert.equal(r.out.lines.find((l) => l.path === link)?.reason, "other");
  });
  it("its estimate on the page is the helper's dry run (vacuumPlan over journalFiles)", async () => {
    const root = await tree();
    for (const limits of [{ keepDays: 30 }, { keepDays: 45 }, { maxSizeBytes: 100_000 }, { maxSizeBytes: 1 }, { keepDays: 60, maxSizeBytes: 150_000 }]) {
      const args = ["--dry-run", "journal-vacuum"];
      if (limits.keepDays) args.push("--keep-days", String(limits.keepDays));
      if (limits.maxSizeBytes) args.push("--max-size", limits.maxSizeBytes === 1 ? "1" : `${limits.maxSizeBytes / 1000 | 0}K`);
      const bytes = limits.maxSizeBytes === 1 ? 1 : limits.maxSizeBytes ? (limits.maxSizeBytes / 1000 | 0) * 1024 : undefined;
      const r = helper(root, args);
      const files = (await journalFiles(root)).filter((f) => f.rel.startsWith(`journal/${ID}/`));
      const plan = vacuumPlan(files, { keepDays: limits.keepDays, maxSizeBytes: bytes }, Date.now());
      assert.deepEqual(
        plan.remove.map((f) => `${root}/${f.rel}`).sort(),
        r.out.lines.filter((l) => l.kind === "remove").map((l) => l.path).sort(),
        JSON.stringify(limits),
      );
      assert.equal(plan.bytes, r.out.total?.bytes);
    }
  });
});

describe("ft-logs-trim delete-rotated", { skip: isRoot && "these run as an ordinary user" }, () => {
  it("removes rotated logs older than the floor, at the top and in a known folder; keeps newer and missing ones", async () => {
    const root = await tree();
    const paths = ["syslog.2.gz", "auth.log.2.gz", "auth.log.1", "syslog.1", "btmp.1", "nginx/access.log.14.gz", "nginx/access.log.1", "nginx/gone.log.3.gz"].map((p) => `${root}/${p}`);
    const dry = helper(root, ["--dry-run", "delete-rotated", ...paths, paths[0]]);
    assert.equal(dry.code, 0);
    const verdict = Object.fromEntries(dry.out.lines.map((l) => [l.path.slice(root.length + 1), l.kind === "keep" ? l.reason : l.kind]));
    assert.deepEqual(verdict, {
      "syslog.2.gz": "remove",
      "auth.log.2.gz": "remove",
      "auth.log.1": "floor",
      "syslog.1": "floor",
      "btmp.1": "remove",
      "nginx/access.log.14.gz": "remove",
      "nginx/access.log.1": "floor",
      "nginx/gone.log.3.gz": "missing",
    });
    assert.equal(dry.out.lines.length, 8, "a path named twice, once");
    for (const p of paths.slice(0, 7)) assert.ok(await exists(p), `the dry run left ${p}`);
    const run = helper(root, ["delete-rotated", ...paths]);
    assert.equal(run.code, 0);
    assert.deepEqual(run.out.lines, dry.out.lines);
    for (const p of ["syslog.2.gz", "auth.log.2.gz", "btmp.1", "nginx/access.log.14.gz"]) assert.ok(!(await exists(`${root}/${p}`)), p);
    for (const p of ["auth.log.1", "syslog.1", "nginx/access.log.1", "syslog", "auth.log"]) assert.ok(await exists(`${root}/${p}`), p);
    assert.match(run.out.record ?? "", /action=delete-rotated freed=\d+ files=4 paths=/);
  });
  it("refuses the whole call, before anything, for a live file, another folder, a deep or odd path, a link", async () => {
    const root = await tree();
    const outside = await file(base, `precious-${path.basename(root)}.1`, 100, 90);
    await fs.symlink(outside, `${root}/linked.log.3`);
    await fs.mkdir(`${root}/dir.log.1`);
    const away = await fs.mkdtemp(path.join(base, "away-"));
    await file(away, "access.log.9.gz", 100, 90);
    await fs.rename(`${root}/nginx`, `${root}/nginx-real`);
    await fs.symlink(away, `${root}/nginx`);
    const good = `${root}/syslog.2.gz`;
    for (const bad of [
      `${root}/syslog`,
      `${root}/auth.log`,
      `${root}/sysstat/sa22.1`,
      `${root}/journal/${ID}/system@${ID}-0000000000000001-0006000000000000.journal`,
      `${root}/nginx-real/access.log.14.gz`,
      `${root}/nginx/access.log.9.gz`,
      `${root}/linked.log.3`,
      `${root}/dir.log.1`,
      `${root}//syslog.2.gz`,
      `${root}/./syslog.2.gz`,
      `${root}/nginx/../syslog.2.gz`,
      `${root}/../${path.basename(root)}/syslog.2.gz`,
      "/var/log/syslog.2.gz",
      "/etc/passwd",
      "syslog.2.gz",
      `${root}/a b.1`,
    ]) {
      const r = helper(root, ["delete-rotated", good, bad]);
      assert.equal(r.code, 2, bad);
      assert.ok(r.out.error, bad);
      assert.ok(!r.out.lines.length, `nothing listed for ${bad}`);
    }
    assert.ok(await exists(good), "nothing removed");
    assert.ok(await exists(outside) && (await exists(`${away}/access.log.9.gz`)));
  });
});

describe("ft-logs-trim truncate", { skip: isRoot && "these run as an ordinary user" }, () => {
  it("empties a listed live log over 10 MiB in place (the same file), the dry run changing nothing", async () => {
    const root = await tree();
    const before = await fs.stat(`${root}/nginx/access.log`);
    const dry = helper(root, ["--dry-run", "truncate", `${root}/nginx/access.log`]);
    assert.equal(dry.code, 0);
    assert.equal(dry.out.lines[0]?.kind, "truncate");
    assert.ok(dry.out.total!.bytes >= 12 * 1024 * 1024);
    assert.equal((await fs.stat(`${root}/nginx/access.log`)).size, before.size);
    const run = helper(root, ["truncate", `${root}/nginx/access.log`]);
    assert.equal(run.code, 0);
    const now = await fs.stat(`${root}/nginx/access.log`);
    assert.equal(now.size, 0);
    assert.equal(now.ino, before.ino, "emptied, not replaced");
    assert.match(run.out.record ?? "", /action=truncate freed=\d+ path=/);
  });
  it("keeps a small one, and never empties auth.log, the login records or a log off the list", async () => {
    const root = await tree();
    const small = helper(root, ["truncate", `${root}/kern.log`]);
    assert.equal(small.code, 0);
    assert.equal(small.out.lines[0]?.reason, "too-small");
    assert.equal((await fs.stat(`${root}/kern.log`)).size, 2000);
    await file(root, "auth.log", 20 * 1024 * 1024, 0);
    for (const p of ["auth.log", "wtmp", "dpkg.log", "syslog.1", "nginx/access.log.1", "lastlog"]) {
      const r = helper(root, ["truncate", `${root}/${p}`]);
      assert.equal(r.code, 2, p);
    }
    assert.match(helper(root, ["truncate", `${root}/auth.log`]).out.error ?? "", /never emptied/);
    assert.equal((await fs.stat(`${root}/auth.log`)).size, 20 * 1024 * 1024);
  });
  it("never through a link (the file, or its folder), nor a file with other hard links", async () => {
    const root = await tree();
    const target = await file(base, `target-${path.basename(root)}`, 11 * 1024 * 1024, 0);
    await fs.rm(`${root}/syslog`);
    await fs.symlink(target, `${root}/syslog`);
    const r = helper(root, ["truncate", `${root}/syslog`]);
    assert.equal(r.code, 2);
    assert.equal((await fs.stat(target)).size, 11 * 1024 * 1024);

    const hard = await file(base, `hard-${path.basename(root)}`, 11 * 1024 * 1024, 0);
    await fs.rm(`${root}/kern.log`);
    await fs.link(hard, `${root}/kern.log`);
    const h = helper(root, ["truncate", `${root}/kern.log`]);
    assert.equal(h.code, 2);
    assert.match(h.out.error ?? "", /hard links/);
    assert.equal((await fs.stat(hard)).size, 11 * 1024 * 1024);

    const away = await fs.mkdtemp(path.join(base, "away-"));
    await file(away, "access.log", 11 * 1024 * 1024, 0);
    await fs.rename(`${root}/nginx`, `${root}/nginx-real`);
    await fs.symlink(away, `${root}/nginx`);
    assert.equal(helper(root, ["truncate", `${root}/nginx/access.log`]).code, 2);
    assert.equal((await fs.stat(`${away}/access.log`)).size, 11 * 1024 * 1024);
  });
});
