// The server logs' rules (#971): the floor and the allow-lists the same as the helper's, names and rotations, the
// paths a reader may ask for, the journal's query, the trims the page may ask for, and the helper's answer read back.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  binaryKind,
  checkRel,
  cleanText,
  collapseUnit,
  DAY_MS,
  grepLiteral,
  HELPER_VERSION,
  helperConstants,
  isDeletableRotation,
  isTruncatable,
  journalArgs,
  journaldLimitOf,
  journalEntryOf,
  journalFileOf,
  LOG_SUBDIRS,
  LOGS_FLOOR_DAYS,
  parseJournalQuery,
  parseTrimOutput,
  parseTrimRequest,
  pastFloor,
  pickerUnits,
  rotationOf,
  rotationOrder,
  TRUNCATE_ALLOW,
  TRUNCATE_MIN_BYTES,
  TRUNCATE_NEVER,
  trimArgs,
  trimKey,
  unitKeyOf,
  vacuumPlan,
  whoOf,
  type JournalFile,
} from "./server-logs-core";

const SCRIPT = readFileSync(path.join(import.meta.dirname, "..", "..", "ops", "ft-logs-trim"), "utf8");
const scriptValue = (name: string) => {
  const m = new RegExp(`^readonly ${name}=(?:"([^"]*)"|([0-9]+))$`, "m").exec(SCRIPT);
  assert.ok(m, `${name} in ops/ft-logs-trim`);
  return m[1] ?? m[2];
};
const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);

describe("the floor and the lists are the helper's own", () => {
  it("one floor: 30 days, here and in ops/ft-logs-trim", () => {
    assert.equal(LOGS_FLOOR_DAYS, 30);
    assert.equal(Number(scriptValue("FLOOR_DAYS")), LOGS_FLOOR_DAYS);
    assert.deepEqual(helperConstants(SCRIPT), { version: HELPER_VERSION, floorDays: LOGS_FLOOR_DAYS });
  });
  it("the folders, the logs that may be emptied, those never emptied, the minimum", () => {
    assert.deepEqual(scriptValue("SUBDIRS").split(" "), [...LOG_SUBDIRS]);
    assert.deepEqual(scriptValue("TRUNCATE_ALLOW").split(" "), [...TRUNCATE_ALLOW]);
    assert.deepEqual(scriptValue("TRUNCATE_NEVER").split(" "), [...TRUNCATE_NEVER]);
    assert.equal(Number(scriptValue("TRUNCATE_MIN_BYTES")), TRUNCATE_MIN_BYTES);
  });
  it("never empties auth.log nor the login records, and the two lists don't meet", () => {
    for (const n of ["auth.log", "wtmp", "btmp", "lastlog"]) assert.ok((TRUNCATE_NEVER as readonly string[]).includes(n), n);
    for (const a of TRUNCATE_ALLOW) assert.ok(!(TRUNCATE_NEVER as readonly string[]).includes(a.split("/").pop()!), a);
  });
  it("the helper's rotated-name rule is this one", () => {
    const m = /^readonly ROTATED_RE='(.*)'$/m.exec(SCRIPT);
    assert.equal(m?.[1], "^[A-Za-z0-9][A-Za-z0-9._+@-]*(\\.[0-9]{1,3}|-[0-9]{8})(\\.(gz|xz|bz2|zst))?$");
  });
});

describe("rotationOf", () => {
  it("live files and their rotations", () => {
    assert.deepEqual(rotationOf("syslog"), { base: "syslog", rotated: false, index: null, date: null, compression: null });
    assert.deepEqual(rotationOf("syslog.1"), { base: "syslog", rotated: true, index: 1, date: null, compression: null });
    assert.deepEqual(rotationOf("access.log.10.gz"), { base: "access.log", rotated: true, index: 10, date: null, compression: "gz" });
    assert.deepEqual(rotationOf("postgresql-17-main.log.2.gz"), { base: "postgresql-17-main.log", rotated: true, index: 2, date: null, compression: "gz" });
    assert.deepEqual(rotationOf("dmesg.0"), { base: "dmesg", rotated: true, index: 0, date: null, compression: null });
    assert.deepEqual(rotationOf("app.log-20261201.gz"), { base: "app.log", rotated: true, index: null, date: "20261201", compression: "gz" });
    assert.equal(rotationOf("eipp.log.xz").rotated, false);
    assert.equal(rotationOf("eipp.log.xz").compression, "xz");
    for (const live of ["sa30", "auth.log", "cloud-init-output.log", "lastlog", "access.log.1234"]) assert.equal(rotationOf(live).rotated, false, live);
  });
  it("orders a group: live, .0, .1, .2 …, dated newest first", () => {
    const names = ["s.3.gz", "s", "s.1", "s-20261101", "s.0", "s-20261201", "s.2.gz"];
    const sorted = [...names].sort((a, b) => rotationOrder(rotationOf(a), rotationOf(b)));
    assert.deepEqual(sorted, ["s", "s.0", "s.1", "s.2.gz", "s.3.gz", "s-20261201", "s-20261101"]);
  });
  it("binary kinds", () => {
    assert.equal(binaryKind("wtmp"), "logins");
    assert.equal(binaryKind("btmp.1"), "logins");
    assert.equal(binaryKind("lastlog"), "lastlog");
    assert.equal(binaryKind("sysstat/sa22"), "sysstat");
    assert.equal(binaryKind("sysstat/sar22"), null);
    assert.equal(binaryKind("journal/x/system.journal"), "journal");
    assert.equal(binaryKind("nginx/wtmp"), null);
  });
});

describe("the paths a reader and a trim may name", () => {
  it("checkRel: no traversal, no absolute path, no hidden or odd names, not too deep", () => {
    for (const ok of ["syslog", "nginx/access.log.2.gz", "apt/history.log", "a/b/c/d"]) assert.equal(checkRel(ok), ok);
    for (const bad of ["", "/etc/passwd", "../etc/passwd", "nginx/../auth.log", "./syslog", ".hidden", "a//b", "a/", "a\nb", "a b", "a/b/c/d/e", null, 3]) {
      assert.equal(checkRel(bad), null, String(bad));
    }
  });
  it("isDeletableRotation: rotated names, at the top or in a known folder, nothing deeper", () => {
    for (const ok of ["syslog.2.gz", "auth.log.1", "nginx/access.log.14.gz", "postgresql/postgresql-17-main.log.10.gz", "btmp.1", "apt/term.log.1.gz"]) {
      assert.ok(isDeletableRotation(ok), ok);
    }
    for (const bad of ["syslog", "auth.log", "nginx/access.log", "journal/x/system@a.journal", "private/x.1", "sysstat/sa22", "nginx/sub/a.1", "../x.1", "/var/log/syslog.1", "eipp.log.xz"]) {
      assert.ok(!isDeletableRotation(bad), bad);
    }
  });
  it("isTruncatable: the list only, never auth.log or the login records", () => {
    for (const ok of TRUNCATE_ALLOW) assert.ok(isTruncatable(ok), ok);
    for (const bad of ["auth.log", "wtmp", "btmp", "lastlog", "nginx/auth.log", "dpkg.log", "syslog.1", "code-server.log", "nginx/access.log.1"]) assert.ok(!isTruncatable(bad), bad);
  });
  it("pastFloor: older than 30 days, to the second", () => {
    assert.ok(pastFloor(NOW - 31 * DAY_MS, NOW));
    assert.ok(!pastFloor(NOW - 29 * DAY_MS, NOW));
    assert.ok(!pastFloor(NOW - 30 * DAY_MS, NOW)); // (exactly at the floor: kept)
    assert.ok(pastFloor(NOW - 30 * DAY_MS - 1000, NOW));
    assert.ok(!pastFloor(NOW - 40 * DAY_MS, NOW, 60));
  });
});

describe("the journal's files", () => {
  const id = "0123456789abcdef0123456789abcdef";
  it("journalFileOf: active, archived (its first entry's time from the name), corrupt, other", () => {
    assert.deepEqual(journalFileOf("system.journal"), { kind: "active", owner: "system", headMs: null });
    assert.deepEqual(journalFileOf("user-1000.journal"), { kind: "active", owner: "user-1000", headMs: null });
    const a = journalFileOf(`user-1000@${id}-0000000000112ae5-00065d725f5fae55.journal`);
    assert.equal(a.kind, "archived");
    assert.equal(a.owner, "user-1000");
    assert.equal(new Date(a.headMs!).toISOString().slice(0, 10), "2026-10-10");
    assert.equal(journalFileOf("system@00065c170c0b72ca-6093598841ccd626.journal~").kind, "archived");
    assert.equal(journalFileOf("notes.txt").kind, "other");
    assert.equal(journalFileOf("system@zz.journal").kind, "other");
  });
  const f = (name: string, daysAgo: number, bytes: number): JournalFile => ({ rel: `journal/${id}/${name}`, name, ...journalFileOf(name), bytes, mtimeMs: NOW - daysAgo * DAY_MS });
  const files = [
    f("system.journal", 0, 100),
    f(`system@${id}-0000000000000001-0006000000000000.journal`, 90, 1000),
    f(`user-1000@${id}-0000000000000002-0006000000000001.journal`, 60, 2000),
    f(`user-1000@${id}-0000000000000003-0006000000000002.journal`, 31, 4000),
    f(`user-1000@${id}-0000000000000004-0006000000000003.journal`, 10, 8000),
    f("user-1000.journal", 0, 500),
  ];
  it("vacuumPlan by days: the archived files older than that, never one inside the floor or an active one", () => {
    assert.deepEqual(vacuumPlan(files, { keepDays: 30 }, NOW).remove.map((x) => x.bytes), [1000, 2000, 4000]);
    assert.deepEqual(vacuumPlan(files, { keepDays: 61 }, NOW).remove.map((x) => x.bytes), [1000]);
    assert.equal(vacuumPlan(files, { keepDays: 30 }, NOW).bytes, 7000);
  });
  it("vacuumPlan by size: oldest first while over it, and the floor stops it", () => {
    // total 15600: under 13000 takes the 90- and 60-day ones (3000), under 1 takes all past the floor and no more
    assert.deepEqual(vacuumPlan(files, { maxSizeBytes: 13000 }, NOW).remove.map((x) => x.bytes), [1000, 2000]);
    assert.deepEqual(vacuumPlan(files, { maxSizeBytes: 1 }, NOW).remove.map((x) => x.bytes), [1000, 2000, 4000]);
    assert.deepEqual(vacuumPlan(files, { maxSizeBytes: 1_000_000 }, NOW).remove, []);
  });
  it("journald's own word on its limit", () => {
    assert.deepEqual(journaldLimitOf("System Journal (/var/log/journal/ed67c8f4b86a4130a906fa542a1da5af) is 3.9G, max 4.0G, 22.2M free."), {
      which: "System",
      used: "3.9G",
      max: "4.0G",
      free: "22.2M",
    });
    assert.equal(journaldLimitOf("Journal started"), null);
  });
});

describe("the journal's query", () => {
  const q = (s: string) => parseJournalQuery(new URLSearchParams(s));
  it("parses what the page sends, with defaults", () => {
    assert.deepEqual(q(""), { scope: "all", unit: null, since: null, until: null, priority: null, q: null, cursor: null, limit: 200 });
    assert.deepEqual(q("scope=user&unit=tmux-spawn-1.scope&since=100&until=200&priority=3&q=boom&cursor=s%3Dabc%3Bi%3D1&limit=50"), {
      scope: "user",
      unit: "tmux-spawn-1.scope",
      since: 100,
      until: 200,
      priority: 3,
      q: "boom",
      cursor: "s=abc;i=1",
      limit: 50,
    });
  });
  it("refuses anything else", () => {
    for (const bad of [
      "scope=root",
      "scope=all&unit=nginx.service",
      "scope=system&unit=-n1",
      "scope=system&unit=a%20b",
      "scope=system&unit=*",
      "since=yesterday",
      "since=200&until=100",
      "priority=8",
      "priority=-1",
      "limit=0",
      "limit=5000",
      `q=${"x".repeat(201)}`,
      "q=a%0Ab",
      "cursor=a%20b",
    ]) {
      assert.ok("error" in q(bad), bad);
    }
  });
  it("journalctl's arguments: newest first, one page, the unit by its own option, the text as text", () => {
    const parsed = q("scope=system&unit=nginx.service&since=100&priority=4&q=a.b(c)*&cursor=s%3D1");
    assert.ok(!("error" in parsed));
    const a = journalArgs(parsed as Exclude<typeof parsed, { error: string }>);
    assert.deepEqual(a.slice(0, 6), ["--no-pager", "--quiet", "--output=json", "--all", "--reverse", "--lines=200"]);
    for (const x of ["--system", "--unit=nginx.service", "--since=@100", "--priority=4", "--grep=a\\.b\\(c\\)\\*", "--case-sensitive=false", "--after-cursor=s=1"]) assert.ok(a.includes(x), x);
    const u = journalArgs({ scope: "user", unit: "x.scope", since: null, until: null, priority: null, q: null, cursor: null, limit: 10 });
    assert.ok(u.includes("--user") && u.includes("--user-unit=x.scope"));
    assert.ok(!u.some((x) => x.startsWith("--grep") || x.startsWith("--since")));
    assert.equal(grepLiteral("^a|b$[x]{2}\\"), "\\^a\\|b\\$\\[x\\]\\{2\\}\\\\");
  });
  it("reads an entry: time, priority, the unit (a user unit as such), the message cleaned and bounded", () => {
    const e = journalEntryOf(JSON.stringify({ __CURSOR: "c1", __REALTIME_TIMESTAMP: "1798656907629534", PRIORITY: "3", _SYSTEMD_UNIT: "user@1000.service", _SYSTEMD_USER_UNIT: "tmux-spawn-x.scope", _PID: "42", MESSAGE: "\u001b[31mred\u001b[0m and\u0007 bell" }));
    assert.deepEqual(e, { cursor: "c1", at: 1798656907629, priority: 3, source: "tmux-spawn-x.scope", user: true, pid: 42, message: "red and bell" });
    const k = journalEntryOf(JSON.stringify({ __CURSOR: "c2", __REALTIME_TIMESTAMP: "1000", MESSAGE: [104, 105], SYSLOG_IDENTIFIER: "kernel" }));
    assert.equal(k?.message, "hi");
    assert.equal(k?.source, "kernel");
    assert.equal(k?.priority, null);
    assert.match(journalEntryOf(JSON.stringify({ __CURSOR: "c3", __REALTIME_TIMESTAMP: "1", MESSAGE: "x".repeat(9000) }))!.message, /… \(808 more characters\)$/);
    assert.equal(journalEntryOf("not json"), null);
    assert.equal(journalEntryOf(JSON.stringify({ MESSAGE: "no cursor" })), null);
    assert.equal(cleanText("a\tb\nc\u001b]0;title\u0007d"), "a\tb\ncd");
  });
  it("the units: one-off ones collapsed for the counts, left out of the picker", () => {
    assert.equal(collapseUnit("session-1234.scope"), "session-*.scope");
    assert.equal(collapseUnit("admin-deploy-17.scope"), "admin-deploy-*.scope");
    assert.equal(collapseUnit("nginx.service"), "nginx.service");
    assert.equal(unitKeyOf({ _SYSTEMD_UNIT: "user@1000.service", _SYSTEMD_USER_UNIT: "tmux-spawn-0b1c2d3e-aaaa-bbbb.scope" }), "user: tmux-spawn-*.scope");
    assert.equal(unitKeyOf({ SYSLOG_IDENTIFIER: "kernel" }), "kernel");
    assert.deepEqual(pickerUnits(["nginx.service", "session-12.scope", "run-r1a2b3.scope", "", "bad unit", "admin.service", "nginx.service"]), ["admin.service", "nginx.service"]);
  });
});

describe("a trim the page asks for", () => {
  it("the journal: days at the floor or above, a size, at least one", () => {
    assert.deepEqual(parseTrimRequest({ action: "journal-vacuum", keepDays: 30 }), { action: "journal-vacuum", keepDays: 30, maxSize: null });
    assert.deepEqual(parseTrimRequest({ action: "journal-vacuum", maxSize: "2g" }), { action: "journal-vacuum", keepDays: null, maxSize: "2G" });
    assert.match((parseTrimRequest({ action: "journal-vacuum", keepDays: 29 }) as { error: string }).error, /last 30 days are always kept/);
    assert.match((parseTrimRequest({ action: "journal-vacuum", keepDays: 45 }, 60) as { error: string }).error, /last 60 days/);
    for (const bad of [{ action: "journal-vacuum" }, { action: "journal-vacuum", keepDays: 30.5 }, { action: "journal-vacuum", maxSize: "2 GB" }, { action: "journal-vacuum", maxSize: "0" }, { action: "journal-vacuum", maxSize: "-1G" }]) {
      assert.ok("error" in parseTrimRequest(bad), JSON.stringify(bad));
    }
  });
  it("rotated logs: each one a rotation the helper would take, at most 500, once each", () => {
    assert.deepEqual(parseTrimRequest({ action: "delete-rotated", paths: ["syslog.2.gz", "nginx/access.log.3.gz", "syslog.2.gz"] }), { action: "delete-rotated", paths: ["syslog.2.gz", "nginx/access.log.3.gz"] });
    for (const bad of [[], ["syslog"], ["auth.log"], ["../etc/shadow.1"], ["/var/log/syslog.1"], ["journal/x/a.1"], [3], Array(501).fill("syslog.1")]) {
      assert.ok("error" in parseTrimRequest({ action: "delete-rotated", paths: bad }), JSON.stringify(bad).slice(0, 80));
    }
  });
  it("emptying: only a listed live log", () => {
    assert.deepEqual(parseTrimRequest({ action: "truncate", path: "nginx/access.log" }), { action: "truncate", path: "nginx/access.log" });
    for (const bad of ["auth.log", "wtmp", "syslog.1", "/var/log/syslog", "../syslog", "dpkg.log"]) assert.ok("error" in parseTrimRequest({ action: "truncate", path: bad }), bad);
    assert.ok("error" in parseTrimRequest({ action: "rm", path: "syslog" }));
    assert.ok("error" in parseTrimRequest(null));
  });
  it("the helper's arguments, the paths under the root; a dry run's key for exactly that trim", () => {
    assert.deepEqual(trimArgs({ action: "journal-vacuum", keepDays: 30, maxSize: "2G" }, "/var/log", true), ["--dry-run", "journal-vacuum", "--keep-days", "30", "--max-size", "2G"]);
    assert.deepEqual(trimArgs({ action: "delete-rotated", paths: ["syslog.2.gz", "nginx/a.1"] }, "/var/log", false), ["delete-rotated", "/var/log/syslog.2.gz", "/var/log/nginx/a.1"]);
    assert.deepEqual(trimArgs({ action: "truncate", path: "syslog" }, "/t", false), ["truncate", "/t/syslog"]);
    assert.equal(trimKey({ action: "delete-rotated", paths: ["b.1", "a.1"] }), trimKey({ action: "delete-rotated", paths: ["a.1", "b.1"] }));
    assert.notEqual(trimKey({ action: "journal-vacuum", keepDays: 30, maxSize: null }), trimKey({ action: "journal-vacuum", keepDays: 31, maxSize: null }));
  });
});

describe("the helper's answer", () => {
  it("a dry run's lines, its total, an error, unknown lines skipped", () => {
    const out = parseTrimOutput(
      [
        "ft-logs-trim\t1\tfloor-days=30\tmode=dry-run\taction=delete-rotated",
        "remove\t20480\t/var/log/syslog.2.gz",
        "keep\t8192\t/var/log/syslog.1\tfloor",
        "keep\t0\t/var/log/x.1\tmissing",
        "nonsense line",
        "remove\tlots\t/var/log/bad",
        "total\t20480\t1",
        "",
      ].join("\n"),
    );
    assert.equal(out.version, 1);
    assert.equal(out.floorDays, 30);
    assert.equal(out.mode, "dry-run");
    assert.equal(out.action, "delete-rotated");
    assert.deepEqual(out.lines, [
      { kind: "remove", bytes: 20480, path: "/var/log/syslog.2.gz", reason: null },
      { kind: "keep", bytes: 8192, path: "/var/log/syslog.1", reason: "floor" },
      { kind: "keep", bytes: 0, path: "/var/log/x.1", reason: "missing" },
    ]);
    assert.deepEqual(out.total, { bytes: 20480, count: 1 });
    assert.equal(out.error, null);
    assert.equal(parseTrimOutput("ft-logs-trim\t1\tfloor-days=30\tmode=run\taction=truncate\nerror\tnever emptied: /var/log/auth.log\n").error, "never emptied: /var/log/auth.log");
  });
  it("info", () => {
    const out = parseTrimOutput("ft-logs-trim\t1\tfloor-days=30\tmode=info\taction=info\nroot\t/var/log\ntruncate-min\t10485760\nsubdirs\tapt\tnginx\ntruncate-allow\tsyslog\ntruncate-never\tauth.log\twtmp\n");
    assert.deepEqual(out.info, { root: "/var/log", truncateMin: 10485760, subdirs: ["apt", "nginx"], truncateAllow: ["syslog"], truncateNever: ["auth.log", "wtmp"] });
  });
  it("who, as the trims' record shows it", () => {
    assert.equal(whoOf("user:paul@example.com"), "paul@example.com");
    assert.equal(whoOf("admin"), "admin (password login)");
  });
});
