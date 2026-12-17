// The console and the cockpit on a screen of their own (tui's createTestApp), over made-up data: what they show, and
// what each key asks the box to do.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createTestApp } from "tui";

import { cockpitApp, type CockpitData, emptyCockpit } from "./cockpit.ts";
import { consoleApp, type ConsoleData, type ConsoleIO, emptyConsole } from "./console.ts";
import type { Owner, Proc } from "./core.ts";
import type { Action } from "./sys.ts";
import { frame } from "./wisp.ts";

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
  rss: 50 * 1024 * 1024,
  owner: { kind: "user", name: "genie" },
  ...o,
});

/** Targets as the apps make them (the made-up processes all started at 0). */
const tg = (...pids: number[]) => pids.map((pid) => ({ pid, start: 0 }));

const flush = () => new Promise((r) => setImmediate(r));
const screen = (t: { screen: () => string[] }) => t.screen().join("\n");

describe("the cockpit", () => {
  const data = (): CockpitData => ({
    ...emptyCockpit("trafficsim-277"),
    open: true,
    state: "working",
    ticket: { id: 277, title: "Run the traffic simulation on twelve workers", status: "in_progress", assignee: "trafficsim-277", claimed_until: null, assigned_at: null, project: "trafficsim" },
    claim: "held while open",
    model: "opus",
    effort: "high",
    tokens: 1_250_000,
    review: "passed 3m ago · main",
    agent: proc(100, 1, { cmd: "claude --model opus", cpu: 4 }),
    claude: true,
    work: [proc(101, 100, { cmd: "node sim.js", cpu: 98 }), proc(102, 101, { cmd: "node worker.js", cpu: 97 }), proc(103, 100, { cmd: "bash", cpu: 0 })],
    history: [10, 200, 195],
    cores: 16,
  });

  function setup(d = data()) {
    const did: Action[] = [];
    let quit = false;
    const t = createTestApp({
      columns: 42,
      rows: 30,
      ...cockpitApp(
        () => d,
        async (a) => (did.push(a), "done."),
        () => (quit = true),
        () => {},
      ),
    });
    return { t, did, quit: () => quit };
  }

  it("shows what the agent is on and what it costs", () => {
    const { t } = setup();
    const s = screen(t);
    assert.match(s, /◆ trafficsim-277\s+● working/);
    assert.match(s, /#277 Run the traffic simulation on/);
    assert.match(s, /trafficsim · in progress · held while open/);
    assert.match(s, /opus · high effort\s+1\.3M tok/);
    assert.match(s, /review: passed 3m ago · main/);
    assert.match(s, /CPU .* 199% · 12% of box/);
    assert.match(s, /100\s+4\s+50M\s+0 S Claude \(agent\)/);
    assert.match(s, /N P K the same, all of it {2}q close/);
    assert.match(s, /101\s+98\s+50M\s+0 S node sim\.js/);
  });

  it("nices a process and what's under it, and leaves Claude be", async () => {
    const { t, did } = setup();
    t.press("n"); // on Claude
    assert.equal(did.length, 0);
    assert.match(screen(t), /own process stays as it is/);
    t.press("down");
    t.press("n");
    await flush();
    assert.deepEqual(did, [{ kind: "nice", targets: tg(101, 102), nice: 19 }]);
  });

  it("asks before stopping, and stops nothing when told no", async () => {
    const { t, did } = setup();
    t.press("down");
    t.press("k");
    assert.match(screen(t), /Stop this\?/);
    t.press("n");
    assert.doesNotMatch(screen(t), /Stop this\?/);
    t.press("k");
    t.press("y");
    await flush();
    assert.deepEqual(did, [{ kind: "terminate", targets: tg(101, 102) }]);
  });

  it("puts the question's focus on its safe answer, gives it back after, and keeps the pick on its process", async () => {
    const d = data();
    const { t, did } = setup(d);
    assert.equal(t.focused(), "procs/body");
    t.press("down");
    t.press("k");
    assert.equal(t.focused(), "ask/no");
    t.press("enter");
    await flush();
    assert.deepEqual(did, []);
    assert.equal(t.focused(), "procs/body");
    // the picked process goes first: still the one picked
    const picked = screen(t).split("\n").find((l) => l.startsWith("▸"))!;
    d.work.reverse();
    t.frame.redraw();
    t.settle();
    assert.equal(screen(t).split("\n").find((l) => l.startsWith("▸")), picked);
  });

  it("pauses and resumes everything it started, never Claude", async () => {
    const d = data();
    const { t, did } = setup(d);
    t.press("P");
    d.work[1].state = "T";
    t.press("P");
    await flush();
    assert.deepEqual(did, [
      { kind: "signal", targets: tg(101, 102, 103), signal: "SIGSTOP" },
      { kind: "signal", targets: tg(101, 102, 103), signal: "SIGCONT" },
    ]);
  });

  it("wraps a question to fit a narrow pane", () => {
    const { t } = setup();
    t.press("K");
    const s = screen(t);
    assert.match(s, /Stop everything it started\?/);
    assert.match(s, /Claude itself stays\./);
  });

  it("calls a terminal without Claude what it runs", () => {
    const { t } = setup({ ...data(), claude: false, agent: proc(100, 1, { comm: "bash", cmd: "-bash" }) });
    const s = screen(t);
    assert.match(s, /○ bash/);
    assert.match(s, /no Claude in it/);
    assert.match(s, /bash \(terminal\)/);
  });

  it("closes on q", () => {
    const { t, quit } = setup();
    t.press("q");
    assert.equal(quit(), true);
  });

  it("says when the terminal is gone", () => {
    const { t } = setup(emptyCockpit("gone-1"));
    assert.match(screen(t), /○ closed/);
    assert.match(screen(t), /its terminal is closed/);
  });
});

describe("the console", () => {
  const term: Owner = { kind: "terminal", name: "trafficsim-277" };
  const data = (): ConsoleData => {
    const procs = [
      proc(1, 0, { owner: { kind: "user", name: "root" }, user: "root", cmd: "/sbin/init" }),
      proc(500, 1, { owner: { kind: "service", name: "admin" }, cmd: "node server.mjs", cpu: 9 }),
      proc(600, 500, { owner: term, comm: "claude", cmd: "claude --model opus", cpu: 2 }),
      proc(601, 600, { owner: term, cmd: "node sim.js", cpu: 780 }),
      proc(602, 601, { owner: term, cmd: "node worker.js 1", cpu: 99 }),
      proc(900, 500, { owner: { kind: "service", name: "admin" }, cmd: "sp" }),
    ];
    return {
      ...emptyConsole(),
      host: "box",
      snap: {
        at: 0,
        cores: 16,
        cpu: 62,
        perCore: [],
        load: [17, 12, 8],
        mem: { total: 32 * 1024 ** 3, available: 8 * 1024 ** 3, swapTotal: 0, swapFree: 0 },
        uptime: 3600_000,
        procs: new Map(procs.map((p) => [p.pid, p])),
      },
      services: [
        { unit: "admin.service", description: "the admin", active: "active", sub: "running", pid: 500, memory: 1e9, cpuNs: 1e12, since: Date.now() - 60_000 },
        { unit: "nginx.service", description: "nginx", active: "failed", sub: "failed", pid: 0, memory: Number.NaN, cpuNs: Number.NaN, since: 0 },
      ],
      panes: [{ session: "admin-trafficsim-277", terminal: "trafficsim-277", id: "%3", pid: 600, main: true, cockpit: false, cwd: "/opt/project/projects/trafficsim", command: "claude" }],
      tickets: [{ id: 277, title: "Twelve workers", status: "in_progress", assignee: "trafficsim-277", claimed_until: null, assigned_at: null, project: "trafficsim" }],
      self: new Set([900, 500, 1]),
    };
  };

  function setup(start: Parameters<typeof consoleApp>[4] = "overview", d = data()) {
    const did: Action[] = [];
    const io: ConsoleIO = {
      act: async (a) => (did.push(a), "done."),
      du: async () => [],
      follow: () => () => {},
      showing: () => {},
    };
    const t = createTestApp({ columns: 140, rows: 30, ...consoleApp(() => d, io, () => {}, () => {}, start) });
    return { t, did, d };
  }

  it("says who's using the box, the busiest first", () => {
    const { t } = setup();
    const s = screen(t);
    assert.match(s, /load 17\.0 12\.0 8\.0 \/ 16 cores · CPU 62%/);
    // a service down stands out, first; the running ones are quiet
    assert.match(s, /✗ nginx failed {2}● admin/);
    const rows = t.screen().filter((l) => /^[ ▸](terminal|service|root)/.test(l));
    assert.match(rows[0], /terminal trafficsim-277\s+881\s+150M\s+3 node sim\.js/);
  });

  it("goes from a group to its processes, and stops one with what's under it", async () => {
    const { t, did } = setup();
    t.press("enter");
    let s = screen(t);
    assert.match(s, /only terminal trafficsim-277/);
    assert.doesNotMatch(s, /node server\.mjs/);
    // busiest first: sim.js
    t.press("k");
    assert.match(screen(t), /Stop 601 and 1 under it\?/);
    t.press("y");
    await flush();
    assert.deepEqual(did, [{ kind: "terminate", targets: tg(601, 602) }]);
    t.press("escape");
    s = screen(t);
    assert.match(s, /node server\.mjs/);
  });

  it("never signals sp or what it runs in", async () => {
    const { t, did } = setup("procs");
    t.press("/");
    t.type("server.mjs");
    t.press("enter");
    assert.match(screen(t), /matching "server\.mjs"/);
    t.press("p");
    await flush();
    // the admin's server holds sp: only its other children are reached
    assert.deepEqual(did, [{ kind: "signal", targets: tg(600, 601, 602), signal: "SIGSTOP" }]);
  });

  it("stops a terminal's work from Overview, never its Claude", async () => {
    const { t, did } = setup();
    t.press("k");
    assert.match(screen(t), /Stop everything of terminal trafficsim-277\?/);
    assert.match(screen(t), /2 processes/);
    t.press("y");
    await flush();
    assert.deepEqual(did, [{ kind: "terminate", targets: tg(601, 602) }]);
  });

  it("restarts a service once asked", async () => {
    const { t, did } = setup("services");
    assert.match(screen(t), /nginx\.service\s+● failed/);
    t.press("down");
    t.press("r");
    t.press("y");
    await flush();
    assert.deepEqual(did, [{ kind: "unit", unit: "nginx.service", verb: "restart" }]);
  });

  it("deploys the admin from the Services tab", async () => {
    const { t, did } = setup("services");
    t.press("D");
    assert.match(screen(t), /Deploy the admin, with migrations\?/);
    // the focus starts on the safe answer: Enter there deploys nothing
    t.press("enter");
    await flush();
    assert.deepEqual(did, []);
    assert.doesNotMatch(screen(t), /Deploy the admin/);
    t.press("D");
    t.press("right");
    t.press("enter");
    await flush();
    assert.deepEqual(did, [{ kind: "deploy", migrate: true }]);
  });

  it("lists the agents with their tickets, and opens a cockpit", async () => {
    const { t, did } = setup("agents");
    assert.match(screen(t), /trafficsim-277\s+trafficsim\s+881\s+150M\s+3 #277 Twelve workers/);
    t.press("c");
    await flush();
    assert.deepEqual(did, [{ kind: "cockpit", session: "admin-trafficsim-277", terminal: "trafficsim-277" }]);
    t.press("n");
    await flush();
    assert.deepEqual(did[1], { kind: "nice", targets: tg(601, 602), nice: 19 }, "what it started, not Claude");
  });

  it("shows the time where the viewer is, or says which zone it is", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-17T19:20:05Z") });
    const viewer = setup("overview", { ...data(), zone: { name: "Europe/Bucharest", source: "browser", viewer: true }, serverZone: "Etc/UTC" });
    assert.match(viewer.t.screen()[1], /MEM 75% +21:20:05$/);
    const server = setup("overview", { ...data(), zone: { name: "Etc/UTC", source: "server", viewer: false }, serverZone: "Etc/UTC" });
    assert.match(server.t.screen()[1], /MEM 75% +19:20:05 UTC$/);
  });

  it("shows log lines' times in the viewer's zone, again when it changes", () => {
    const d = { ...data(), zone: { name: "Europe/Bucharest", source: "browser" as const, viewer: true }, serverZone: "Etc/UTC" };
    const io: ConsoleIO = {
      act: async () => "",
      du: async () => [],
      follow: (_src, onLines) => (onLines(["2026-12-17T18:57:29+00:00 box nginx[1]: reloaded"]), () => {}),
      showing: () => {},
    };
    const t = createTestApp({ columns: 140, rows: 30, ...consoleApp(() => d, io, () => {}, () => {}, "logs") });
    assert.match(screen(t), /2026-12-17T20:57:29\+02:00 box nginx\[1\]: reloaded/);
    d.zone = { name: "America/New_York", source: "browser", viewer: true };
    t.press("tab");
    assert.match(screen(t), /2026-12-17T13:57:29-05:00 box nginx\[1\]: reloaded/);
  });

  it("has the wisp at the header's left where the tabs still fit, and moves nothing for it", () => {
    const io: ConsoleIO = { act: async () => "", du: async () => [], follow: () => () => {}, showing: () => {} };
    const at = (columns: number, rows: number, wisp: boolean) =>
      createTestApp({ columns, rows, ...consoleApp(() => data(), io, () => {}, () => {}, "overview", wisp ? (n) => frame(0, "calm", n) : null) }).screen();
    const blocks = (lines: string[], n: number) => lines.slice(0, n).some((l) => /[▀-▟]/.test(l.slice(0, 8)));
    // 120 × 32: three rows (the header's two and the blank one), the tabs beside it, the body where it was
    const wide = at(120, 32, true);
    const plain = at(120, 32, false);
    assert.ok(blocks(wide, 3), "the wisp");
    assert.match(wide[0], /^ [ ▀-▟]{4} {2}sp · box +1 Overview .*9 Disk/);
    assert.deepEqual(wide.slice(3), plain.slice(3));
    // tall: four rows, and the body a row lower
    const tall = at(200, 55, true);
    assert.ok(blocks(tall, 4));
    assert.equal(tall.findIndex((l) => /^ CPU/.test(l)), at(200, 55, false).findIndex((l) => /^ CPU/.test(l)) + 1);
    // the tabs win: none at 80 or 45 columns, or under 20 rows
    for (const [c, r] of [[80, 24], [45, 30], [140, 18]]) assert.deepEqual(at(c, r, true), at(c, r, false), `${c} × ${r}`);
  });

  describe("the focus", () => {
    const LIST = "who/body";
    const STRIP = "tabs/list";

    it("goes round what takes keys with Tab, in reading order, the tabs last, and back with Shift+Tab", () => {
      const { t } = setup();
      assert.equal(t.focused(), LIST);
      t.press("tab");
      assert.equal(t.focused(), STRIP);
      t.press("tab");
      assert.equal(t.focused(), LIST);
      t.press("shift+tab");
      assert.equal(t.focused(), STRIP);
      // Logs: the list of logs, the log, the tabs
      const logs = setup("logs").t;
      assert.equal(logs.focused(), "log-sources/content");
      logs.press("tab");
      assert.match(logs.focused(), /^log-.*\/viewport$/);
      logs.press("tab");
      assert.equal(logs.focused(), STRIP);
      logs.press("tab");
      assert.equal(logs.focused(), "log-sources/content");
    });

    it("shows where it is: the part's title with its edge and its row lit, the others' row marked and quiet", () => {
      const { t } = setup();
      const title = t.find("WHO'S USING THE BOX")!;
      assert.equal(t.cell(title.x - 1, title.y).text, "▌");
      const row = t.screen().findIndex((l) => l.startsWith("▸terminal trafficsim-277"));
      assert.ok(row > 0);
      assert.equal(t.cell(5, row).inverse, true);
      t.press("tab");
      // the tabs have it: the open tab marked, the list's row only marked and bold
      assert.match(t.screen()[0], /▸1 Overview/);
      assert.equal(t.cell(title.x - 1, title.y).text, " ");
      assert.ok(t.screen()[row].startsWith("▸terminal"));
      assert.notEqual(t.cell(5, row).inverse, true);
      assert.equal(t.cell(5, row).bold, true);
    });

    it("says the keys of the part that has it", () => {
      const { t } = setup();
      assert.match(t.screen().at(-1)!, /↵ its processes .* tab next {2}1-9 tabs {2}q quit/);
      t.press("tab");
      assert.match(t.screen().at(-1)!, /←→ tab {2}↓ into it {2}tab next/);
      t.press("down");
      assert.equal(t.focused(), LIST);
    });

    it("is where it was on each tab when you come back", () => {
      const { t } = setup("logs");
      t.press("tab");
      const log = t.focused();
      t.press("1");
      assert.equal(t.focused(), LIST);
      t.press("6");
      assert.equal(t.focused(), log);
      // moving through the tabs from the tabs keeps it on them
      t.press("tab");
      t.press("right");
      assert.equal(t.focused(), STRIP);
      assert.match(t.screen()[0], /▸7 Load/);
    });

    it("keeps the picked row on its item as the list is read again", () => {
      const d = data();
      const { t } = setup("overview", d);
      t.press("down");
      assert.ok(t.screen().some((l) => l.startsWith("▸service admin")));
      // admin gets busier than the terminal: it's first now, and still the one picked
      d.snap!.procs.get(500)!.cpu = 2000;
      t.frame.redraw();
      t.settle();
      const rows = t.screen().filter((l) => /^[ ▸](terminal|service|root)/.test(l));
      assert.match(rows[0], /^▸service admin/);
      assert.match(rows[1], /^ terminal trafficsim-277/);
    });

    it("goes to the question while it's open, on its safe answer, and back after", async () => {
      const { t, did } = setup();
      t.press("k");
      assert.equal(t.focused(), "ask/no");
      assert.match(screen(t), /▸n {2}Cancel +y {2}Stop all/);
      // it holds the focus: Tab goes between its answers, nothing behind it gets a key
      t.press("tab");
      assert.equal(t.focused(), "ask/yes");
      t.press("tab");
      assert.equal(t.focused(), "ask/no");
      t.press("2");
      assert.match(screen(t), /Stop everything of terminal trafficsim-277\?/);
      t.press("enter");
      await flush();
      assert.deepEqual(did, []);
      assert.equal(t.focused(), LIST);
      // y does it, from either answer
      t.press("k");
      t.press("y");
      await flush();
      assert.equal(did.length, 1);
      assert.equal(t.focused(), LIST);
    });

    it("types in the filter, picks in the list under it, and Escape clears it", () => {
      const { t } = setup("procs");
      t.press("/");
      assert.equal(t.focused(), "filter/field");
      assert.match(t.screen().at(-1)!, /↵ done {2}esc clear {2}↑↓ pick/);
      t.type("sim");
      assert.ok(t.screen().some((l) => /node sim\.js/.test(l)));
      assert.ok(!t.screen().some((l) => /server\.mjs/.test(l)));
      t.press("enter");
      assert.equal(t.focused(), "procs/body");
      assert.match(screen(t), /matching "sim"/);
      t.press("escape");
      assert.ok(t.screen().some((l) => /server\.mjs/.test(l)));
    });

    it("keeps the open tab named in the header on a narrow screen", () => {
      for (const columns of [80, 45]) {
        const did: Action[] = [];
        const io: ConsoleIO = { act: async (a) => (did.push(a), ""), du: async () => [], follow: () => () => {}, showing: () => {} };
        const t = createTestApp({ columns, rows: 30, ...consoleApp(() => data(), io, () => {}, () => {}, "memory") });
        const head = t.screen()[0];
        assert.match(head, / 8 Memory /, `${columns} columns`);
        assert.match(head, / 1 {2}2 {2}3 /);
        assert.ok(head.length <= columns);
      }
    });
  });

  it("switches tabs by number and by brackets", () => {
    const { t } = setup();
    t.press("4");
    assert.match(screen(t), /UNIT\s+STATE/);
    t.press("]");
    assert.match(screen(t), /No containers/);
    t.press("[");
    t.press("[");
    assert.match(screen(t), /TERMINAL\s+PROJECT/);
  });
});
