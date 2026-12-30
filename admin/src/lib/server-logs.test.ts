// Reading the server's logs (#971) on a fake /var/log: the listing grouped by live file and rotations with what may
// be removed or emptied, pages of plain, gz and xz files with whole lines and never past a link, the login records
// through `last`, and the journal through a stand-in journalctl.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { gzipSync } from "node:zlib";

import { parseJournalQuery, type JournalQuery } from "./server-logs-core";
import { journalEntries, journalFiles, journalOwners, listVarLog, readServerLog, type LogPage } from "./server-logs";

const DAY = 86_400_000;
const ID = "0123456789abcdef0123456789abcdef";
const isRoot = process.getuid?.() === 0;
let root: string, base: string;
const saved = { ...process.env };

async function put(rel: string, data: string | Buffer, daysAgo = 0) {
  const abs = path.join(root, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, data);
  const t = new Date(Date.now() - daysAgo * DAY);
  await fs.utimes(abs, t, t);
}
const numbered = (n: number, tag = "line") => Array.from({ length: n }, (_, i) => `${tag} ${String(i).padStart(6, "0")}`).join("\n") + "\n";
const page = (r: Awaited<ReturnType<typeof readServerLog>>): LogPage => {
  assert.ok(!("error" in r), JSON.stringify(r));
  return r as LogPage;
};

before(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "server-logs-test-")));
  root = path.join(base, "varlog");
  await fs.mkdir(root);
  await put("syslog", Buffer.alloc(11 * 1024 * 1024, "s\n"));
  await put("syslog.1", "one\n", 2);
  await put("syslog.2.gz", gzipSync(numbered(50_000, "old")), 40);
  await put("auth.log", "a\n");
  await put("auth.log.2.gz", gzipSync("x\n"), 45);
  await put("kern.log", "k\n");
  await put("plain.log", numbered(20_000));
  await put("color.log", "\u001b[32mgreen\u001b[0m ok\u0007\n");
  await put("blob.log", Buffer.from([1, 2, 0, 3, 10]));
  await put("nginx/access.log", "GET /\n");
  await put("nginx/access.log.14.gz", gzipSync("GET /old\n"), 35);
  await put("apt/eipp.log.xz", execFileSync("xz", ["-c"], { input: "xz line 1\nxz line 2\n" }));
  await put("sysstat/sa22", Buffer.alloc(100, 0));
  await put("wtmp", Buffer.alloc(384, 0));
  await put(`journal/${ID}/system.journal`, Buffer.alloc(8192, 1));
  await put(`journal/${ID}/user-1000@${ID}-0000000000000002-0006000000000001.journal`, Buffer.alloc(16384, 1), 50);
  await put(`journal/${ID}/user-1000@${ID}-0000000000000003-0006000000000002.journal`, Buffer.alloc(16384, 1), 5);
  await fs.mkdir(path.join(root, "private"));
  await put("private/secret.log", "s\n");
  await fs.chmod(path.join(root, "private"), 0o000);
  await put("locked.log", "nope\n");
  await fs.chmod(path.join(root, "locked.log"), 0o000);
  const outside = path.join(base, "outside.log");
  await fs.writeFile(outside, "OUTSIDE-SECRET\n");
  await fs.symlink(outside, path.join(root, "link.log"));
  await fs.mkdir(path.join(base, "elsewhere"));
  await fs.writeFile(path.join(base, "elsewhere", "x.log"), "OUTSIDE-SECRET\n");
  await fs.symlink(path.join(base, "elsewhere"), path.join(root, "linked-dir"));
});
after(async () => {
  await fs.chmod(path.join(root, "private"), 0o700).catch(() => {});
  await fs.rm(base, { recursive: true, force: true });
  for (const k of ["JOURNALCTL_BIN", "LAST_BIN"]) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
});

describe("listVarLog", () => {
  it("groups each live log with its rotations, the journal apart, links and closed folders said", async () => {
    const l = await listVarLog(root);
    const syslog = l.groups.find((g) => g.id === "syslog")!;
    assert.deepEqual(syslog.files.map((f) => f.name), ["syslog", "syslog.1", "syslog.2.gz"]);
    assert.ok(syslog.live);
    assert.equal(l.groups.find((g) => g.id === "nginx/access.log")?.files.length, 2);
    assert.ok(!l.groups.some((g) => g.id.startsWith("journal")), "the journal has its own view");
    assert.deepEqual(l.links.map((x) => x.rel).sort(), ["link.log", "linked-dir"]);
    if (!isRoot) assert.deepEqual(l.unreadable, ["private"]);
    assert.equal(l.groups[0].id, "syslog", "the biggest first");
  });
  it("says what may be removed (rotated, known place, past the floor), what the floor keeps, what may be emptied", async () => {
    const l = await listVarLog(root);
    const f = (rel: string) => l.groups.flatMap((g) => g.files).find((x) => x.rel === rel)!;
    assert.ok(f("syslog.2.gz").deletable && !f("syslog.2.gz").floorKept);
    assert.ok(!f("syslog.1").deletable && f("syslog.1").floorKept);
    assert.ok(f("auth.log.2.gz").deletable);
    assert.ok(f("nginx/access.log.14.gz").deletable);
    assert.ok(!f("syslog").deletable && !f("auth.log").deletable);
    assert.ok(f("syslog").truncatable, "over 10 MiB and on the list");
    assert.ok(!f("kern.log").truncatable && f("kern.log").truncateListed, "on the list, too small");
    assert.ok(!f("auth.log").truncateListed);
    assert.equal(f("wtmp").binary, "logins");
    assert.equal(f("syslog.2.gz").compression, "gz");
    if (!isRoot) assert.equal(f("locked.log").readable, false);
  });
});

describe("readServerLog", () => {
  it("a plain file's tail, in whole lines, then older pages that meet it exactly", async () => {
    const full = numbered(20_000);
    const tail = page(await readServerLog(root, "plain.log", { bytes: 64 * 1024 }));
    assert.equal(tail.size, full.length);
    assert.equal(tail.end, full.length);
    assert.match(tail.content, /^line \d{6}\n/);
    assert.ok(tail.content.endsWith("line 019999\n"));
    let text = tail.content;
    let start = tail.start;
    while (start > 0) {
      const p = page(await readServerLog(root, "plain.log", { end: start, bytes: 64 * 1024 }));
      assert.equal(p.end, start);
      text = p.content + text;
      start = p.start;
    }
    assert.equal(text, full, "the pages, put together, are the file");
  });
  it("a newer page after an older one ends on a whole line", async () => {
    const p = page(await readServerLog(root, "plain.log", { end: 100_000, bytes: 4096 }));
    assert.ok(p.content.endsWith("\n"));
    assert.equal(p.end, 100_000 - (100_000 % 12));
  });
  it("a gz file streamed through: its tail with the whole length, an older page", async () => {
    const full = numbered(50_000, "old");
    const t = page(await readServerLog(root, "syslog.2.gz", { bytes: 8192 }));
    assert.equal(t.size, full.length);
    assert.equal(t.compression, "gz");
    assert.ok(t.content.endsWith("old 049999\n"));
    const o = page(await readServerLog(root, "syslog.2.gz", { end: t.start, bytes: 8192 }));
    assert.equal(o.end, t.start);
    assert.equal(o.size, null, "stopped before its end");
    assert.equal(full.slice(o.start, t.end), o.content + t.content);
  });
  it("an xz file, ANSI and control characters out, binary content not shown", async () => {
    assert.equal(page(await readServerLog(root, "apt/eipp.log.xz")).content, "xz line 1\nxz line 2\n");
    assert.equal(page(await readServerLog(root, "color.log")).content, "green ok\n");
    const b = page(await readServerLog(root, "blob.log"));
    assert.equal(b.content, "");
    assert.match(b.note ?? "", /binary/);
    assert.match(page(await readServerLog(root, "sysstat/sa22")).note ?? "", /sysstat/);
  });
  it("never through a link, out of the root, into the journal; not found and not readable said", async () => {
    for (const [rel, status] of [
      ["link.log", 400],
      ["linked-dir/x.log", 400],
      ["../outside.log", 400],
      ["/etc/passwd", 400],
      [`journal/${ID}/system.journal`, 400],
      ["nope.log", 404],
      ...(isRoot ? [] : [["locked.log", 403], ["private/secret.log", 403]]),
    ] as [string, number][]) {
      const r = await readServerLog(root, rel);
      assert.ok("error" in r, rel);
      assert.equal((r as { status: number }).status, status, rel);
      assert.ok(!JSON.stringify(r).includes("OUTSIDE-SECRET"));
    }
  });
  it("wtmp through last (a stand-in here), newest first", async () => {
    const stub = path.join(base, "last-stub");
    await fs.writeFile(stub, `#!/bin/sh\necho "args: $*"\necho "paul pts/0 Mon Dec 29"\n`, { mode: 0o755 });
    process.env.LAST_BIN = stub;
    const p = page(await readServerLog(root, "wtmp"));
    assert.equal(p.decoded, "last");
    assert.match(p.content, new RegExp(`^args: -F -w -i -x -n 2000 -f ${root}/wtmp\n`));
    delete process.env.LAST_BIN;
  });
});

describe("the journal", () => {
  it("its files by owner, the archived ones past the floor counted", async () => {
    const files = await journalFiles(root);
    assert.equal(files.length, 3);
    const owners = journalOwners(files, new Map([["user-1000", "genie"]]));
    const genie = owners.find((o) => o.owner === "user-1000")!;
    assert.equal(genie.name, "genie");
    assert.equal(genie.archived, 2);
    assert.equal(genie.pastFloor, 1);
    assert.equal(owners.find((o) => o.owner === "system")?.activeBytes, 8192);
  });
  it("a page from journalctl (a stand-in): its arguments, the limit, the next cursor; its error when it has nothing", async () => {
    const argsFile = path.join(base, "journalctl.args");
    const stub = path.join(base, "journalctl-stub");
    const lines = Array.from({ length: 5 }, (_, i) => JSON.stringify({ __CURSOR: `c${i}`, __REALTIME_TIMESTAMP: String((1798656907 - i) * 1e6), PRIORITY: "6", _SYSTEMD_UNIT: "nginx.service", MESSAGE: `m${i}` }));
    await fs.writeFile(stub, `#!/bin/sh\nprintf '%s\\n' "$@" > ${argsFile}\ncat <<'EOF'\n${lines.join("\n")}\nEOF\n`, { mode: 0o755 });
    process.env.JOURNALCTL_BIN = stub;
    const q = parseJournalQuery(new URLSearchParams("scope=system&unit=nginx.service&limit=3&q=a.b")) as JournalQuery;
    const r = await journalEntries(q);
    assert.deepEqual(r.entries.map((e) => e.message), ["m0", "m1", "m2"]);
    assert.equal(r.more, true);
    assert.equal(r.nextCursor, "c2");
    assert.equal(r.error, null);
    const args = (await fs.readFile(argsFile, "utf8")).trim().split("\n");
    for (const a of ["--reverse", "--lines=3", "--system", "--unit=nginx.service", "--grep=a\\.b"]) assert.ok(args.includes(a), a);

    await fs.writeFile(stub, `#!/bin/sh\necho "Failed to open journal: permission denied" >&2\nexit 1\n`, { mode: 0o755 });
    const e = await journalEntries(q);
    assert.deepEqual(e.entries, []);
    assert.match(e.error ?? "", /permission denied/);
    delete process.env.JOURNALCTL_BIN;
  });
});
