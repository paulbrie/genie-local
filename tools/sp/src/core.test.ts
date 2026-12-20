import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  agentWork,
  attribute,
  bucketHistory,
  byOwner,
  cgroupOwner,
  claimText,
  cpuBusy,
  cpuShare,
  descendants,
  envValue,
  fmtBytes,
  fmtSpan,
  fmtTokens,
  modelEffort,
  shortCmd,
  targetsOf,
  type Owner,
  paneState,
  parseCoreTotals,
  parseCpuTotals,
  parseDockerSize,
  parseDu,
  parseHistory,
  parseMeminfo,
  parseStat,
  parseSystemctlShow,
  pgEnv,
  timeline,
  type Proc,
  processTree,
  projectMemory,
  protectedPids,
  projectOf,
  reach,
  reviewText,
} from "./core.ts";

const STAT = "4242 (node (worker) 1) R 4200 4242 4100 0 -1 4194304 100 0 0 0 1500 250 0 0 39 19 12 0 98765 1000000 2560 18446744073709551615";

const proc = (pid: number, ppid: number, o: Partial<Proc> = {}): Proc => ({
  pid,
  ppid,
  comm: "x",
  state: "S",
  pgid: pid,
  sid: pid,
  ticks: 0,
  nice: 0,
  threads: 1,
  startTicks: 0,
  rssPages: 0,
  user: "genie",
  cmd: `cmd${pid}`,
  cwd: "",
  cpu: 0,
  rss: 0,
  owner: { kind: "user", name: "genie" },
  ...o,
});

describe("formatting", () => {
  it("bytes, spans and tokens read short", () => {
    assert.equal(fmtBytes(980), "980B");
    assert.equal(fmtBytes(1536), "1.5K");
    assert.equal(fmtBytes(340 * 1024 ** 2), "340M");
    assert.equal(fmtBytes(1.25 * 1024 ** 3), "1.3G");
    assert.equal(fmtSpan(45_000), "45s");
    assert.equal(fmtSpan(23 * 60_000), "23m");
    assert.equal(fmtSpan(65 * 60_000), "1h05m");
    assert.equal(fmtSpan(76 * 3600_000), "3d4h");
    assert.equal(fmtTokens(980), "980");
    assert.equal(fmtTokens(1234), "1.2k");
    assert.equal(fmtTokens(45_600), "46k");
    assert.equal(fmtTokens(1_250_000), "1.3M");
  });
});

describe("command lines", () => {
  it("drop the program's folder and shorten long paths", () => {
    assert.equal(shortCmd("/usr/bin/node /opt/project/tools/local-genie-mcp/server.mjs --x"), "node …/local-genie-mcp/server.mjs --x");
    assert.equal(shortCmd("node scripts/bridge.mjs"), "node scripts/bridge.mjs");
    assert.equal(shortCmd("bash -c cd /tmp && ls"), "bash -c cd /tmp && ls");
  });
});

describe("/proc", () => {
  it("reads a process's stat line, a name with spaces and parentheses included", () => {
    const p = parseStat(4242, STAT)!;
    assert.equal(p.comm, "node (worker) 1");
    assert.equal(p.state, "R");
    assert.equal(p.ppid, 4200);
    assert.equal(p.pgid, 4242);
    assert.equal(p.ticks, 1750);
    assert.equal(p.nice, 19);
    assert.equal(p.threads, 12);
    assert.equal(p.startTicks, 98765);
    assert.equal(p.rssPages, 2560);
    assert.equal(parseStat(1, "garbage"), null);
  });

  it("works out the CPU from two readings", () => {
    const a = parseCpuTotals("cpu  100 0 100 700 100 0 0 0 0 0\ncpu0 1 2 3")!;
    const b = parseCpuTotals("cpu  400 0 200 1000 100 0 0 0 0 0\n")!;
    assert.deepEqual(a, { total: 1000, idle: 800 });
    assert.equal(cpuBusy(a, b), 57.142857142857146);
    assert.equal(cpuBusy(null, b), 0);
    // 2 s of CPU time in 1 s: two cores' worth
    assert.equal(cpuShare(1000, 1200, 1000), 200);
    assert.equal(cpuShare(undefined, 1200, 1000), 0);
    assert.equal(cpuShare(1200, 100, 1000), 0, "a pid reused since");
  });

  it("reads each core's time, for the Overview's strip of cores", () => {
    const text = "cpu  15 0 15 160 10 0 0 0 0 0\ncpu0 10 0 10 70 10 0 0 0 0 0\ncpu1 5 0 5 90 0 0 0 0 0 0\nintr 1 2 3\n";
    assert.deepEqual(parseCoreTotals(text), [
      { total: 100, idle: 80 },
      { total: 100, idle: 90 },
    ]);
    assert.deepEqual(parseCoreTotals("cpu  1 2 3 4 5\n"), []);
  });

  it("reads the memory in bytes", () => {
    const m = parseMeminfo("MemTotal:       32862264 kB\nMemFree: 1 kB\nMemAvailable:    8000000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n");
    assert.equal(m.total, 32862264 * 1024);
    assert.equal(m.available, 8000000 * 1024);
    assert.equal(m.swapTotal, 0);
  });
});

describe("who started what", () => {
  it("finds a project from a working directory", () => {
    assert.equal(projectOf("/opt/project/projects/carsim/apps/web"), "carsim");
    assert.equal(projectOf("/opt/project/projects/carsim"), "carsim");
    assert.equal(projectOf("/opt/project/admin"), null);
  });

  it("reads services, the admin's runs and containers from a cgroup", () => {
    assert.deepEqual(cgroupOwner("0::/system.slice/nginx.service\n"), { kind: "service", name: "nginx" });
    assert.deepEqual(cgroupOwner("0::/system.slice/docker-1a0e8a04c3139f2e.scope\n"), { kind: "container", name: "1a0e8a04c313" });
    assert.deepEqual(cgroupOwner("0::/user.slice/user-1000.slice/user@1000.service/app.slice/spiridus-shop-server-app-dev-ab12.scope\n"), {
      kind: "project",
      name: "shop-server-app-dev",
    });
    assert.equal(cgroupOwner("0::/user.slice/user-1000.slice/session-4.scope\n"), null);
  });

  it("puts a terminal's work under the terminal, though the admin's cgroup holds it", () => {
    const procs = new Map([
      [10, { ppid: 1, cwd: "/", user: "genie", comm: "tmux" }],
      [20, { ppid: 10, cwd: "/opt/project/projects/carsim", user: "genie", comm: "claude" }],
      [21, { ppid: 20, cwd: "/opt/project/projects/carsim", user: "genie", comm: "node" }],
      [30, { ppid: 1, cwd: "/opt/project/projects/carsim", user: "genie", comm: "next-server" }],
      [40, { ppid: 1, cwd: "/", user: "root", comm: "nginx" }],
      [50, { ppid: 2, cwd: "", user: "root", comm: "kworker" }],
      [60, { ppid: 1, cwd: "/", user: "genie", comm: "bash" }],
    ]);
    const admin: Owner = { kind: "service", name: "admin" };
    const owners = attribute(
      procs,
      new Map([[20, "carsim-284"]]),
      new Map<number, Owner | null>([
        [10, admin],
        [20, admin],
        [21, admin],
        [30, admin],
        [40, { kind: "service", name: "nginx" }],
      ]),
    );
    assert.deepEqual(owners.get(21), { kind: "terminal", name: "carsim-284" });
    assert.deepEqual(owners.get(20), { kind: "terminal", name: "carsim-284" });
    assert.deepEqual(owners.get(10), admin, "the tmux server is the admin's");
    assert.deepEqual(owners.get(30), { kind: "project", name: "carsim" }, "a project's server, though the admin started it");
    assert.deepEqual(owners.get(40), { kind: "service", name: "nginx" });
    assert.deepEqual(owners.get(50), { kind: "kernel", name: "kernel" });
    assert.deepEqual(owners.get(60), { kind: "user", name: "genie" });
  });

  it("walks a tree, parents first, and never loops", () => {
    const procs = [proc(1, 0), proc(10, 1), proc(11, 10), proc(12, 11), proc(13, 10), proc(20, 1)];
    assert.deepEqual(descendants(procs, 10), [11, 13, 12]);
    assert.deepEqual(descendants([proc(5, 6), proc(6, 5)], 5), [6]);
  });

  it("reaches a process and what's under it, never init, kernel threads or sp", () => {
    const procs = new Map([proc(1, 0), proc(10, 1), proc(11, 10), proc(12, 11), proc(99, 2)].map((p) => [p.pid, p]));
    assert.deepEqual(reach(procs, 10), [10, 11, 12]);
    assert.deepEqual(reach(procs, 10, { under: true }), [11, 12]);
    assert.deepEqual(reach(procs, 10, { self: new Set([12]) }), [10, 11]);
    assert.deepEqual(reach(procs, 1), [10, 11, 12]);
  });

  it("sums the processes by owner, the busiest first", () => {
    const t: Owner = { kind: "terminal", name: "trafficsim-277" };
    const groups = byOwner([
      proc(1, 0, { owner: { kind: "service", name: "admin" }, cpu: 9, rss: 100 }),
      proc(2, 1, { owner: t, cpu: 98, rss: 10, nice: 19 }),
      proc(3, 1, { owner: t, cpu: 97, rss: 20, nice: 19, state: "T" }),
      proc(4, 2, { owner: { kind: "kernel", name: "kernel" }, cpu: 50 }),
    ]);
    assert.equal(groups.length, 2);
    assert.equal(groups[0].key, "terminal:trafficsim-277");
    assert.equal(groups[0].cpu, 195);
    assert.equal(groups[0].rss, 30);
    assert.equal(groups[0].niced, 2);
    assert.equal(groups[0].stopped, 1);
    assert.equal(groups[0].top?.pid, 2);
  });

  it("lays out the busy part of the tree, siblings busiest first", () => {
    const procs = new Map(
      [
        proc(1, 0, { cpu: 0 }),
        proc(10, 1, { cpu: 1 }),
        proc(11, 10, { cpu: 0 }),
        proc(12, 11, { cpu: 90 }),
        proc(13, 10, { cpu: 0 }),
        proc(20, 1, { cpu: 120 }),
        proc(30, 1, { cpu: 0, rss: 1 }),
      ].map((p) => [p.pid, p]),
    );
    const rows = processTree(procs);
    assert.deepEqual(
      rows.map((r) => [r.proc.pid, r.depth]),
      [
        [1, 0],
        [20, 1],
        [10, 1],
        [11, 2],
        [12, 3],
      ],
    );
    assert.equal(rows[0].cpu, 211);
  });
});

describe("targets", () => {
  it("are the pids with when they started, the ones the reading has", () => {
    const procs = new Map([proc(10, 1, { startTicks: 500 }), proc(11, 10, { startTicks: 900 })].map((p) => [p.pid, p]));
    assert.deepEqual(targetsOf(procs, [11, 10, 12]), [
      { pid: 11, start: 900 },
      { pid: 10, start: 500 },
    ]);
  });
});

describe("an agent and its work", () => {
  const procs = new Map(
    [
      proc(10, 1, { comm: "bash", cmd: "-bash" }),
      proc(11, 10, { comm: "claude", cmd: "claude --model opus" }),
      proc(12, 11, { cmd: "node sim.js" }),
      proc(13, 12, { cmd: "node worker.js" }),
      proc(14, 10, { cmd: "sleep 600" }),
      proc(20, 1, { comm: "claude", cmd: "claude" }),
      proc(21, 20, { cmd: "npm test" }),
      proc(30, 1, { comm: "node", cmd: "node sp.ts cockpit x" }),
    ].map((p) => [p.pid, p]),
  );

  it("finds Claude under a shell, and leaves the shell out of its work", () => {
    const a = agentWork(procs, 10);
    assert.equal(a.agent?.pid, 11);
    assert.deepEqual(a.keep, [11, 10]);
    assert.deepEqual(a.work, [14, 12, 13]);
  });

  it("takes the pane's own process when that's Claude", () => {
    const a = agentWork(procs, 20);
    assert.equal(a.agent?.pid, 20);
    assert.deepEqual(a.work, [21]);
  });

  it("keeps the terminals' shells, their Claude and the cockpits out of what a group's action reaches", () => {
    const keep = protectedPids(procs, [
      { pid: 10, cockpit: false },
      { pid: 20, cockpit: false },
      { pid: 30, cockpit: true },
    ]);
    assert.deepEqual([...keep].sort((a, b) => a - b), [10, 11, 20, 30]);
  });
});

describe("history", () => {
  const line = (t: number, cpu: number, mem: number, pm = {}, pa = {}) => JSON.stringify({ t, cpu, mem, mu: 1, mt: 2, pm, pa });

  it("skips what isn't a moment, a half-written line included", () => {
    const m = parseHistory([line(1, 10, 20), "{not json", '{"t":2}', line(3, 30, 40), '{"t":4,"cpu":'].join("\n"));
    assert.deepEqual(
      m.map((x) => x.t),
      [1, 3],
    );
  });

  it("averages into buckets, with gaps where nothing was recorded", () => {
    const now = 1000_000;
    const ms = [line(now - 1000, 10, 50), line(now - 900, 30, 70), line(now - 100, 100, 60), line(now - 5000, 99, 99)].join("\n");
    const b = bucketHistory(parseHistory(ms), now, 1000, 4);
    assert.deepEqual(b.cpu.slice(0, 1), [20]);
    assert.ok(Number.isNaN(b.cpu[1]) && Number.isNaN(b.cpu[2]));
    assert.equal(b.cpu[3], 100);
    assert.equal(b.peak[0], 30);
    assert.equal(b.mem[0], 60);
  });

  it("lays samples out on whole stretches of time, sp's own readings over the history's minutes", () => {
    // ten columns of 10 s, the last the one now is in
    const now = 1_000_005;
    const samples = [
      { t: 960_000, v: 50, ms: 60_000 },
      { t: 950_000, v: 10, ms: 2000 },
      { t: 1_000_004, v: 80, ms: 2000 },
      { t: 800_000, v: 99, ms: 60_000 },
      { t: 990_000, v: Number.NaN, ms: 2000 },
    ];
    const line = timeline(samples, now, 100_000, 10);
    assert.deepEqual(
      line.map((v) => (Number.isNaN(v) ? null : v)),
      [50, 50, 50, 10, 50, null, null, null, 80, 80],
    );
    // the columns move on only when a stretch has passed
    assert.deepEqual(timeline(samples, now + 9000, 100_000, 10), line);
    assert.notDeepEqual(timeline(samples, now + 10_000, 100_000, 10), line);
    assert.deepEqual(timeline(samples, now, 100_000, 0), []);
  });

  it("gives each project's memory now and its peak", () => {
    const m = parseHistory([line(1, 1, 1, { a: 100, b: 10 }, { a: 50 }), line(2, 1, 1, { a: 80, b: 300 }, {})].join("\n"));
    assert.deepEqual(projectMemory(m), [
      { slug: "b", now: 300, agents: 0, peak: 300 },
      { slug: "a", now: 80, agents: 0, peak: 150 },
    ]);
  });
});

describe("services, Docker, du", () => {
  it("reads systemctl show for several units", () => {
    const units = parseSystemctlShow("Id=admin.service\nActiveState=active\nMainPID=12\n\nId=nginx.service\nActiveState=failed\nMainPID=0\n");
    assert.deepEqual(
      units.map((u) => [u.Id, u.ActiveState]),
      [
        ["admin.service", "active"],
        ["nginx.service", "failed"],
      ],
    );
  });

  it("reads Docker's sizes", () => {
    assert.equal(parseDockerSize("1.5GiB"), 1.5 * 1024 ** 3);
    assert.equal(parseDockerSize("512MB"), 512e6);
    assert.equal(parseDockerSize("6.359GB (71%)"), 6.359e9);
    assert.equal(parseDockerSize("0B"), 0);
  });

  it("reads du's lines without the folder itself, biggest first", () => {
    const text = "100\t/opt/a\n300\t/opt/b\n400\t/opt\n";
    assert.deepEqual(parseDu(text, "/opt/"), [
      { path: "/opt/b", bytes: 300 },
      { path: "/opt/a", bytes: 100 },
    ]);
    assert.deepEqual(parseDu("5\t/tmp\n9\t/\n", "/"), [{ path: "/tmp", bytes: 5 }]);
  });
});

describe("an agent's terminal", () => {
  it("tells working from asking from idle", () => {
    assert.equal(paneState("✻ Working… (5m · ↑ 1k tokens · esc to interrupt)"), "working");
    assert.equal(paneState("Do you want to proceed?\n❯ 1. Yes\n  2. No"), "asking");
    assert.equal(paneState("❯ \n⏵⏵ auto mode on"), "idle");
  });

  it("takes the model and effort from Claude's command line first", () => {
    const argv = ["claude", "--model", "opus", "--effort=high", "--permission-mode", "auto"];
    assert.deepEqual(modelEffort(argv, "Set model to Sonnet 5.5", "Delegated to Bob (haiku, low effort)"), { model: "opus", effort: "high" });
  });

  it("then from what its pane said, then from the ticket's delegation line", () => {
    assert.deepEqual(modelEffort(["claude"], "⎿ Set model to Sonnet 5.5 (claude-sonnet-5-5)\n⎿ Set effort level to max", null), { model: "Sonnet 5.5", effort: "max" });
    assert.deepEqual(modelEffort(["claude"], " Opus 5.5 with xhigh effort · Claude Ultra", null), { model: "Opus 5.5", effort: "xhigh" });
    assert.deepEqual(modelEffort(["claude"], "", "Delegated to Bob (fresh context, sonnet, high effort): start with the API"), { model: "sonnet", effort: "high" });
    assert.deepEqual(modelEffort(["claude"], "", "Delegated to Bob"), { model: null, effort: null });
  });

  it("says how a claim holds", () => {
    const now = Date.parse("2026-12-06T12:00:00Z");
    assert.equal(claimText({ status: "in_progress", claimed_until: null }, true, now), "held while open");
    assert.equal(claimText({ status: "in_progress", claimed_until: "2026-12-06T12:23:00Z" }, true, now), "held while open (+23m lease)");
    assert.equal(claimText({ status: "in_progress", claimed_until: "2026-12-06T12:23:00Z" }, false, now), "lease 23m left");
    assert.equal(claimText({ status: "in_progress", claimed_until: "2026-12-06T11:00:00Z" }, false, now), "lapsed 1h00m ago");
    assert.equal(claimText({ status: "done", claimed_until: null }, true, now), "done");
  });

  it("says how its last push review went", () => {
    const now = Date.parse("2026-12-06T12:00:00Z");
    assert.equal(reviewText({ verdict: "blocked", at: "2026-12-06T11:57:00Z", branch: "main" }, null, now), "blocked the push 3m ago · main");
    assert.equal(reviewText(null, { phase: "reviewing" }, now), "reviewing a push (reviewing)");
    assert.equal(reviewText(null, null, now), "no push reviewed");
  });
});

describe("the database", () => {
  it("reads DATABASE_URL from an env file", () => {
    assert.equal(envValue('# x\nDATABASE_URL="postgres://u:p@h/db"\n', "DATABASE_URL"), "postgres://u:p@h/db");
    assert.equal(envValue("export DATABASE_URL=postgres://a/b # local\n", "DATABASE_URL"), "postgres://a/b");
    assert.equal(envValue("OTHER=1\n", "DATABASE_URL"), null);
  });

  it("hands the URL to psql as its environment, the password included, never as an argument", () => {
    assert.deepEqual(pgEnv("postgres://admin_app:" + "s%40cret@127.0.0.1:5432/admin_dashboard?sslmode=disable"), {
      PGHOST: "127.0.0.1",
      PGPORT: "5432",
      PGUSER: "admin_app",
      PGPASSWORD: "s@cret",
      PGDATABASE: "admin_dashboard",
      PGSSLMODE: "disable",
    });
    assert.equal(pgEnv("mysql://x/y"), null);
    assert.equal(pgEnv("not a url"), null);
  });
});
