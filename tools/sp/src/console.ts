// `sp`: the box from a terminal, with the admin down or the CPUs pegged as well as on a quiet day. The break-glass
// tabs first (who's using the box, the processes, the agents, the services, Docker, the logs), then the Home
// widgets' twins (Load, Memory, Disk). It reads the box itself (sys.ts) and acts through sudo where it must.
//
// Where the keyboard is, is tui's: each part that takes keys registers as it's drawn (focus.ts Pane, the logs' list
// and view, the filter, the tabs), Tab and Shift+Tab go round them in the order the screen reads, and a confirmation
// holds the focus while it's open. The body is drawn before the header's tabs, so a tab's first part is where the
// focus goes when it opens; the round is the same, the tabs coming between the last part and the first.

import os from "node:os";

import {
  type AppOptions,
  createChart,
  type Frame,
  Input,
  type Key,
  Listbox,
  matchesShortcut,
  paint,
  type Rect,
  runApp,
  ScrollArea,
  scrollIntoView,
  split,
  type StyleInput,
  Tabs,
  text,
  truncate,
  widthOf,
} from "tui";

import { focusOn, freshPick, listMove, moveTo, Pane, paneId, type RowPick, settle, tabLabels } from "./focus.ts";
import { drawStats, GRAPH_MS, NEEDED, statsRows } from "./stats.ts";
import { squarify } from "./treemap.ts";
import { clock, localizeLine, shortZone, type Zone } from "./tz.ts";
import { createWisp, fit as wispFit, type Mood, MOODS, moodOf, pegged, type Reading, type WispArt } from "./wisp.ts";
import {
  agentWork,
  bucketHistory,
  byOwner,
  fmtBytes,
  fmtSpan,
  type Group,
  type Moment,
  type Owner,
  ownerKey,
  ownerLabel,
  parseDockerSize,
  type Proc,
  processTree,
  projectMemory,
  projectOf,
  protectedPids,
  reach,
  type Sample,
  shortCmd,
  targetsOf,
} from "./core.ts";
import {
  type Action,
  act,
  type Container,
  containerLog,
  containers,
  createHistory,
  createSampler,
  createZoneKeeper,
  DEPLOY_LOG,
  dockerDf,
  du,
  fileLog,
  follow,
  type LogSource,
  type Mount,
  mounts,
  type Pane as TmuxPane,
  paneRoots,
  panes,
  recentHistory,
  type Service,
  services,
  type Snapshot,
  type Ticket,
  tickets,
  unitLog,
} from "./sys.ts";
import {
  type Ask,
  ASK_NO,
  BOLD,
  boxStyle,
  C,
  coreStyle,
  DIM,
  drawAsk,
  drawTable,
  FILL,
  HALF,
  FOCUS,
  type Focus,
  GREEN,
  hints,
  MARK,
  meter,
  note,
  type Note,
  PICKED,
  pickedRow,
  RED,
  THEME,
  title,
  fullStyle,
  YELLOW,
} from "./ui.ts";

// ── What it shows ───────────────────────────────────────────────────────────

/** One of sp's own readings: the box's CPU and memory %, every 2 s. */
export type Reading2s = { t: number; cpu: number; mem: number; ms: number };

export type ConsoleData = {
  host: string;
  snap: Snapshot | null;
  /** The box's CPU and memory, a reading every 2 s (the last ten minutes). */
  readings: Reading2s[];
  /** The stats history's last minutes when sp started, so the Overview's graphs start full. */
  seed: Moment[];
  services: Service[];
  containers: Container[];
  panes: TmuxPane[];
  tickets: Ticket[];
  history: Moment[];
  mounts: Mount[];
  df: { type: string; size: number; reclaimable: string; count: string }[] | null;
  /** sp itself and what it runs in: never signalled. */
  self: Set<number>;
  /** The zone wall-clock times are shown in (the viewer's when known), and the server's own. */
  zone: Zone;
  serverZone: string;
  /** How the box is, as the wisp shows it. */
  mood: Mood;
};

export const emptyConsole = (): ConsoleData => ({
  host: os.hostname(),
  snap: null,
  readings: [],
  seed: [],
  services: [],
  containers: [],
  panes: [],
  tickets: [],
  history: [],
  mounts: [],
  df: null,
  self: new Set([process.pid]),
  zone: { name: "UTC", source: "server", viewer: false },
  serverZone: "UTC",
  mood: "calm",
});

/** What the console does to the box, besides reading it. */
export type ConsoleIO = {
  act: (a: Action) => Promise<string>;
  du: (dir: string, fresh?: boolean) => Promise<{ path: string; bytes: number }[]>;
  follow: (src: LogSource, onLines: (lines: string[]) => void) => () => void;
  /** The tab shown now, so the data it needs is fetched (history, docker stats, df). */
  showing: (tab: TabId) => void;
};

export const TABS = [
  { id: "overview", label: "Overview" },
  { id: "procs", label: "Processes" },
  { id: "agents", label: "Agents" },
  { id: "services", label: "Services" },
  { id: "docker", label: "Docker" },
  { id: "logs", label: "Logs" },
  { id: "load", label: "Load" },
  { id: "memory", label: "Memory" },
  { id: "disk", label: "Disk" },
] as const;
export type TabId = (typeof TABS)[number]["id"];

const RANGES = [
  { id: "1h", ms: 3600_000 },
  { id: "24h", ms: 24 * 3600_000 },
  { id: "7d", ms: 7 * 24 * 3600_000 },
  { id: "30d", ms: 30 * 24 * 3600_000 },
] as const;

const STATE_STYLE = (active: string): StyleInput => (active === "active" ? GREEN : active === "failed" ? RED : active === "activating" || active === "reloading" ? YELLOW : DIM);

/** A share as a line to the half cell (the meters' look; a tiny share still shows): read on the picked row too. */
function shareBar(share: number, width: number): string {
  const halves = Math.max(share > 0.005 ? 1 : 0, Math.round(share * width * 2));
  return FILL.repeat(halves >> 1) + (halves & 1 ? HALF : "");
}

/** The box's samples for the Overview's graphs: sp's own readings, and the history's minutes before them. */
export function samplesOf(d: Pick<ConsoleData, "readings" | "seed">, which: "cpu" | "mem"): Sample[] {
  const first = d.readings[0];
  const seed = d.seed.filter((m) => !first || m.t <= first.t).map((m) => ({ t: m.t, v: m[which], ms: 60_000 }));
  // the history's last minute holds until sp's first reading (a minute at most), so there's no gap between them
  const last = seed.at(-1);
  const gap = first && last ? first.t - first.ms - last.t : 0;
  if (last && gap > 0 && gap <= 60_000) seed.push({ t: first!.t - first!.ms, v: last.v, ms: gap });
  return [...seed, ...d.readings.map((r) => ({ t: r.t, v: r[which], ms: r.ms }))];
}

/** What the wisp's mood is read from: the CPU over the last readings (6 s), memory, the root disk, the load, services. */
export function boxReading(d: ConsoleData): Reading | null {
  const s = d.snap;
  if (!s) return null;
  const last = d.readings.slice(-3).map((r) => r.cpu);
  const root = d.mounts.find((m) => m.path === "/") ?? d.mounts[0];
  return {
    cpu: last.length ? last.reduce((n, c) => n + c, 0) / last.length : s.cpu,
    mem: (100 * (s.mem.total - s.mem.available)) / s.mem.total,
    disk: root ? (100 * root.used) / root.size : 0,
    load: s.load[0],
    cores: s.cores,
    down: d.services.filter((x) => x.active === "failed" || (NEEDED.test(x.unit) && x.active !== "active" && x.active !== "reloading")).length,
  };
}

/** What the header's tabs take in full, before anything else gets room. */
const tabsWidth = (host: string) => widthOf(` sp · ${host} `) + TABS.reduce((n, t, i) => n + widthOf(` ${i + 1} ${t.label} `), 0);

/**
 * The rows of the wisp at the header's left, 0 for none: 4 on a tall window (a row more for the header), else 3 (its
 * two rows and the blank one under them). Only where the tabs still fit beside it: they always win.
 */
export function wispRows(columns: number, rows: number, host: string): number {
  if (rows < 20) return 0;
  for (const size of rows >= 40 ? [4, 3] : [3]) if (columns >= tabsWidth(host) + wispFit(size).columns + 2) return size;
  return 0;
}

/** The wisp, as the host draws it now (at its time, in its mood), on `rows` rows; null for none. */
export type WispSource = (rows: number) => WispArt | null;

/** A wisp's cells at x, y. */
function drawWisp(frame: Frame, art: WispArt, x: number, y: number) {
  art.cells.forEach((line, r) => line.forEach((c, i) => c.ch !== " " && text(frame, x + i, y + r, c.ch, { fg: c.fg, inverse: c.inverse })));
}

/** The focus ids of the parts sp draws: a Pane's, tui's tabs, the logs' list and view, the filter. */
export const FOCUS_IDS = {
  tabs: "tabs/list",
  who: paneId("who"),
  procs: paneId("procs"),
  filter: "filter/field",
  agents: paneId("agents"),
  services: paneId("services"),
  docker: paneId("docker"),
  sources: "log-sources/content",
  range: paneId("range"),
  memory: paneId("memory"),
  disk: paneId("disk"),
} as const;

/** The console's own state, apart from the box's. */
type View = {
  tab: TabId;
  /** Each tab's part that last had the focus, to give it back when the tab opens again. */
  focus: Partial<Record<TabId, string>>;
  /** The focus is on the tabs only because the tab had nothing else to take it (yet). */
  tabsByDefault: boolean;
  /** Each list's picked row, on its item. */
  picks: Record<string, RowPick>;
  /** A question, and the part that had the focus before it. */
  ask: (Ask & { back: string }) | null;
  note: Note | null;
  /** Typing a filter (Processes): the filter's field has the focus. */
  typing: boolean;
  filter: string;
  /** Only one owner's processes (from Overview or Agents). */
  owner: Owner | null;
  tree: boolean;
  byMem: boolean;
  range: number;
  disk: { dir: string; entries: { path: string; bytes: number }[] | null; started: number; treemap: boolean; error: string };
  /** A log's lines as read (`raw`) and as shown, their times in `zone`. */
  logs: { sources: LogSource[]; id: string; raw: string[]; lines: string[]; zone: string; stop: (() => void) | null };
};

export const LOG_SOURCES: LogSource[] = [
  unitLog("admin.service"),
  unitLog("admin-dev.service"),
  fileLog(DEPLOY_LOG, "admin deploys"),
  unitLog("nginx.service"),
  fileLog("/var/log/nginx/error.log", "nginx errors"),
  unitLog("postgresql@17-main.service"),
  unitLog("docker.service"),
  unitLog("genie-stats.service"),
  unitLog("code-server.service"),
];

/** A list's rows and how each is known from one reading to the next. */
type List<T> = { id: string; rows: T[]; key: (x: T) => string };

/** The console as a tui app over `get()` (the box as last read). */
export function consoleApp(get: () => ConsoleData, io: ConsoleIO, quit: () => void, redraw: () => void, start: TabId = "overview", wisp: WispSource | null = null): AppOptions {
  const v: View = {
    tab: start,
    focus: {},
    tabsByDefault: false,
    picks: {},
    ask: null,
    note: null,
    typing: false,
    filter: "",
    owner: null,
    tree: false,
    byMem: false,
    range: 1,
    disk: { dir: "/", entries: null, started: 0, treemap: false, error: "" },
    logs: { sources: [...LOG_SOURCES], id: LOG_SOURCES[0].id, raw: [], lines: [], zone: "", stop: null },
  };
  const charts = { cpu: createChart(), mem: createChart() };
  /** tui's frame: the same one every frame, where the focus is kept. */
  let fr: Frame | null = null;
  /** The parts drawn in the tab's body this frame, by focus id, in the order drawn. */
  let parts: string[] = [];
  const focused = () => fr?.focused ?? "";
  const setFocus = (id: string) => fr && focusOn(fr, id);
  const say = (t: string) => ((v.note = note(t)), true);
  /** Who it's for, a container by its name. */
  const who = (o: Owner) => (o.kind === "container" ? `container ${get().containers.find((c) => c.id === o.name)?.name ?? o.name}` : ownerLabel(o));
  const later = (p: Promise<string>) => {
    v.note = note("…", 120_000);
    void p.then(
      (t) => ((v.note = note(t)), redraw()),
      (e: Error) => ((v.note = note(`failed: ${e.message}`)), redraw()),
    );
    return true;
  };
  /**
   * Asks first: the question takes the focus, on its safe answer (Enter alone cancels; y, or → then Enter, does it), and
   * gives it back after.
   */
  const confirm = (title: string, lines: string[], a: Action, verb: string) => {
    v.ask = { title, lines, verb, run: () => io.act(a), back: focused() };
    setFocus(ASK_NO);
    return true;
  };
  function answer(yes: boolean) {
    const ask = v.ask;
    if (!ask) return;
    v.ask = null;
    setFocus(ask.back);
    if (yes) later(ask.run());
  }
  /** Pids as targets, from the reading they were picked in. */
  const tg = (pids: number[]) => targetsOf(get().snap?.procs ?? new Map(), pids);

  // ── Picks: a list's row stays on its item as the list is read again ──

  /** The list's pick now, settled on its rows (its item where it went, or the nearest). */
  function pickOf<T>(l: List<T>): RowPick {
    v.picks[l.id] = settle(v.picks[l.id] ?? freshPick(), l.rows.map(l.key));
    return v.picks[l.id];
  }
  const picked = <T>(l: List<T>): T | undefined => l.rows[pickOf(l).index];
  const resetPick = (id: string) => (v.picks[id] = freshPick());
  /** The list keys (↑↓, the page keys, Home, End) on a list; true when it was one. */
  function moveIn<T>(l: List<T>, key: Key): boolean {
    const p = pickOf(l);
    const to = listMove(key, p.index, l.rows.length);
    if (to === null) return false;
    v.picks[l.id] = moveTo(p, p.keys, to);
    return true;
  }

  function open(tab: TabId) {
    const onTabs = focused() === FOCUS_IDS.tabs && !v.tabsByDefault;
    v.tab = tab;
    if (tab !== "procs") v.typing = false;
    io.showing(tab);
    if (tab === "disk" && !v.disk.entries && !v.disk.started) measure(v.disk.dir);
    if (tab === "logs" && !v.logs.stop) tail(v.logs.id);
    // the focus stays on the tabs if it was there; else the part the tab had it on, or its first ("")
    if (!onTabs) setFocus(remembered(tab));
  }

  /** The part a tab had the focus on (the log's view by the source shown now), "" for its first. */
  function remembered(tab: TabId): string {
    const id = v.focus[tab] ?? "";
    return id.startsWith("log-") && id.endsWith("/viewport") ? `log-${v.logs.id}/viewport` : id;
  }

  function measure(dir: string, fresh = false) {
    v.disk = { ...v.disk, dir, entries: null, started: Date.now(), error: "" };
    resetPick("disk");
    io.du(dir, fresh).then(
      (entries) => {
        if (v.disk.dir === dir) v.disk = { ...v.disk, entries, started: 0 };
        redraw();
      },
      (e: Error) => {
        if (v.disk.dir === dir) v.disk = { ...v.disk, entries: [], started: 0, error: e.message };
        redraw();
      },
    );
  }

  function tail(id: string, again = false) {
    if (!again && id === v.logs.id && v.logs.stop) return;
    v.logs.stop?.();
    const src = v.logs.sources.find((s) => s.id === id) ?? v.logs.sources[0];
    v.logs = { ...v.logs, id: src.id, raw: [], lines: [], stop: null };
    v.logs.stop = io.follow(src, (lines) => {
      if (v.logs.id !== src.id) return;
      v.logs.raw = v.logs.raw.concat(lines).slice(-5000);
      v.logs.lines = v.logs.lines.concat(lines.map(inZone)).slice(-5000);
      redraw();
    });
  }

  /** A log line with its times in the viewer's zone (as the server wrote it when that isn't known). */
  const inZone = (line: string) => {
    const d = get();
    return localizeLine(line, d.zone.name, d.serverZone);
  };

  function showLog(src: LogSource) {
    if (!v.logs.sources.some((s) => s.id === src.id)) v.logs.sources.push(src);
    tail(src.id, true);
    // the log itself, scrolled to its end
    v.focus.logs = `log-${src.id}/viewport`;
    open("logs");
    setFocus(remembered("logs"));
  }

  // ── The rows of each list ──

  const groups = (): Group[] => {
    const d = get();
    return d.snap ? byOwner(d.snap.procs.values()) : [];
  };
  const whoList = (): List<Group> => ({ id: "who", rows: groups(), key: (g) => g.key });
  const memList = (): List<Group> => ({ id: "memory", rows: groups().sort((x, y) => y.rss - x.rss), key: (g) => g.key });

  type ProcRow = { p: Proc; depth: number; cpu: number; rss: number };
  const procRows = (): ProcRow[] => {
    const d = get();
    if (!d.snap) return [];
    const want = (p: Proc) =>
      (!v.owner || ownerKey(p.owner) === ownerKey(v.owner)) &&
      (!v.filter || `${p.pid} ${p.user} ${p.cmd} ${who(p.owner)}`.toLowerCase().includes(v.filter.toLowerCase()));
    if (v.tree && !v.filter && !v.owner) return processTree(d.snap.procs).map((r) => ({ p: r.proc, depth: r.depth, cpu: r.cpu, rss: r.rss }));
    return [...d.snap.procs.values()]
      .filter((p) => p.owner.kind !== "kernel" && want(p))
      .sort((a, b) => (v.byMem ? b.rss - a.rss : b.cpu - a.cpu || b.rss - a.rss))
      .map((p) => ({ p, depth: 0, cpu: p.cpu, rss: p.rss }));
  };
  const procList = (): List<ProcRow> => ({ id: "procs", rows: procRows(), key: (r) => `${r.p.pid}:${r.p.startTicks}` });

  type Agent = { pane: TmuxPane; project: string; group: Group | null; ticket: Ticket | null };
  const agentRows = (): Agent[] => {
    const d = get();
    const gs = new Map(groups().map((g) => [g.key, g]));
    return d.panes
      .filter((p) => p.main && p.session.startsWith("admin-"))
      .map((pane) => ({
        pane,
        project: projectOf(pane.cwd) ?? "",
        group: gs.get(ownerKey({ kind: "terminal", name: pane.terminal })) ?? null,
        ticket: d.tickets.find((t) => t.assignee === pane.terminal && t.status === "in_progress") ?? d.tickets.find((t) => t.assignee === pane.terminal) ?? null,
      }))
      .sort((a, b) => (b.group?.cpu ?? 0) - (a.group?.cpu ?? 0) || a.pane.terminal.localeCompare(b.pane.terminal));
  };
  const agentList = (): List<Agent> => ({ id: "agents", rows: agentRows(), key: (a) => a.pane.session });
  const serviceList = (): List<Service> => ({ id: "services", rows: get().services, key: (s) => s.unit });
  const dockerList = (): List<Container> => ({ id: "docker", rows: get().containers, key: (c) => c.id });
  const diskList = (): List<{ path: string; bytes: number }> => ({ id: "disk", rows: v.disk.entries ?? [], key: (e) => e.path });

  // ── Acting on what's picked ──

  /** What acting on a group reaches: its processes, without sp and what it runs in, the terminals' own and Claude. */
  const groupPids = (g: Group) => {
    const d = get();
    const keep = protectedPids(d.snap?.procs ?? new Map(), d.panes);
    return g.pids.filter((pid) => !d.self.has(pid) && !keep.has(pid));
  };

  function onGroup(g: Group, k: string): boolean {
    if (g.owner.kind === "kernel") return say("Kernel threads can't be touched.");
    const pids = groupPids(g);
    if (!pids.length && ["n", "p", "k"].includes(k)) return say(`Nothing of ${who(g.owner)} to act on: a terminal's own shell and Claude stay.`);
    const procs = get().snap?.procs;
    const label = who(g.owner);
    if (k === "n") return later(io.act({ kind: "nice", targets: tg(pids), nice: pids.every((p) => (procs?.get(p)?.nice ?? 0) >= 19) ? 0 : 19 }));
    if (k === "p") return later(io.act({ kind: "signal", targets: tg(pids), signal: g.stopped ? "SIGCONT" : "SIGSTOP" }));
    if (k === "k") {
      if (g.owner.kind === "service") return say(`${label} is a service: restart or stop it on the Services tab.`);
      return confirm(`Stop everything of ${label}?`, [`${pids.length} process${pids.length === 1 ? "" : "es"}: SIGTERM, then SIGKILL after 3 s.`], { kind: "terminate", targets: tg(pids) }, "Stop all");
    }
    return false;
  }

  function onProc(p: Proc, k: string): boolean {
    const d = get();
    const procs = d.snap?.procs ?? new Map();
    const pids = reach(procs, p.pid, { self: d.self });
    if (!pids.length) return say("That's sp itself, or what it runs in.");
    const many = pids.length > 1 ? ` and ${pids.length - 1} under it` : "";
    if (k === "n") return later(io.act({ kind: "nice", targets: tg(pids), nice: p.nice < 19 ? 19 : 0 }));
    if (k === "p") return later(io.act({ kind: "signal", targets: tg(pids), signal: p.state === "T" ? "SIGCONT" : "SIGSTOP" }));
    // a terminal's own shell or its Claude: said, since stopping it closes the terminal
    const own = protectedPids(procs, d.panes).has(p.pid) ? [`It's ${who(p.owner)}'s own: its terminal goes with it.`] : [];
    if (k === "k") return confirm(`Stop ${p.pid}${many}?`, [truncate(p.cmd, 70, "…"), ...own, "SIGTERM, then SIGKILL after 3 s."], { kind: "terminate", targets: tg(pids) }, "Stop");
    if (k === "K") return confirm(`Kill ${p.pid}${many} now?`, [truncate(p.cmd, 70, "…"), ...own, "SIGKILL: no chance to clean up."], { kind: "signal", targets: tg(pids), signal: "SIGKILL" }, "Kill");
    return false;
  }

  /** The processes of an owner, on the Processes tab. */
  function processesOf(owner: Owner, byMem = v.byMem) {
    v.owner = owner;
    v.filter = "";
    v.byMem = byMem;
    if (byMem) v.tree = false;
    resetPick("procs");
    open("procs");
    return true;
  }

  function onAgent(a: Agent, k: string): boolean {
    const d = get();
    const procs = d.snap?.procs ?? new Map();
    // what it started, without Claude and the shell it may run in
    const pids = agentWork(procs, a.pane.pid).work.filter((pid) => !d.self.has(pid));
    if (k === "c") return later(io.act({ kind: "cockpit", session: a.pane.session, terminal: a.pane.terminal }));
    if (k === "enter") return processesOf({ kind: "terminal", name: a.pane.terminal });
    if (!pids.length && ["n", "p", "k"].includes(k)) return say(`${a.pane.terminal} hasn't started anything.`);
    if (k === "n") return later(io.act({ kind: "nice", targets: tg(pids), nice: pids.every((p) => (procs.get(p)?.nice ?? 0) >= 19) ? 0 : 19 }));
    if (k === "p") return later(io.act({ kind: "signal", targets: tg(pids), signal: pids.some((p) => procs.get(p)?.state === "T") ? "SIGCONT" : "SIGSTOP" }));
    if (k === "k") return confirm(`Stop what ${a.pane.terminal} started?`, [`${pids.length} process${pids.length === 1 ? "" : "es"}; Claude itself stays.`, "SIGTERM, then SIGKILL after 3 s."], { kind: "terminate", targets: tg(pids) }, "Stop its work");
    return false;
  }

  function onService(s: Service, k: string): boolean {
    if (k === "r") return confirm(`Restart ${s.unit}?`, [s.description, s.unit === "admin.service" ? "The admin blinks; its terminals and project servers keep running." : ""].filter(Boolean), { kind: "unit", unit: s.unit, verb: "restart" }, "Restart");
    if (k === "s") {
      const verb = s.active === "active" ? "stop" : "start";
      return confirm(`${verb === "stop" ? "Stop" : "Start"} ${s.unit}?`, [s.description], { kind: "unit", unit: s.unit, verb }, verb === "stop" ? "Stop" : "Start");
    }
    if (k === "l") {
      showLog(unitLog(s.unit));
      return true;
    }
    return false;
  }

  function onContainer(c: Container, k: string): boolean {
    if (k === "r") return confirm(`Restart ${c.name}?`, [c.image], { kind: "container", id: c.id, verb: "restart" }, "Restart");
    if (k === "s") {
      const verb = c.state === "running" ? "stop" : "start";
      return confirm(`${verb === "stop" ? "Stop" : "Start"} ${c.name}?`, [c.image], { kind: "container", id: c.id, verb }, verb === "stop" ? "Stop" : "Start");
    }
    if (k === "l") {
      showLog(containerLog(c));
      return true;
    }
    return false;
  }

  // ── Each part's keys (while it has the focus) ──

  /** A key as the actions know it: "enter", a letter, or "". */
  const letter = (key: Key) => (key.name === "enter" ? "enter" : key.name === "char" && !key.ctrl && !key.alt ? key.text : "");

  const KEYS: Record<string, (key: Key) => boolean> = {
    who: (key) => {
      const l = whoList();
      if (moveIn(l, key)) return true;
      const g = picked(l);
      if (!g) return false;
      return letter(key) === "enter" ? processesOf(g.owner) : onGroup(g, letter(key));
    },
    procs: (key) => {
      const l = procList();
      if (moveIn(l, key)) return true;
      const k = letter(key);
      if (key.name === "escape" && (v.owner || v.filter)) {
        v.owner = null;
        v.filter = "";
        return true;
      }
      if (k === "/") {
        v.typing = true;
        setFocus(FOCUS_IDS.filter);
        return true;
      }
      if (k === "t" || k === "m") {
        v.tree = k === "t" && !v.tree;
        v.byMem = k === "m" && !v.byMem;
        return true;
      }
      const x = picked(l)?.p;
      return x ? onProc(x, k) : false;
    },
    agents: (key) => {
      const l = agentList();
      if (moveIn(l, key)) return true;
      const a = picked(l);
      return a ? onAgent(a, letter(key)) : false;
    },
    services: (key) => {
      const l = serviceList();
      if (moveIn(l, key)) return true;
      const k = letter(key);
      if (k === "d" || k === "D")
        return confirm(k === "D" ? "Deploy the admin, with migrations?" : "Deploy the admin?", ["admin-ctl builds .next-prod, then restarts admin.service.", "Its log shows on the Logs tab."], { kind: "deploy", migrate: k === "D" }, "Deploy");
      const s = picked(l);
      return s ? onService(s, k) : false;
    },
    docker: (key) => {
      const l = dockerList();
      if (moveIn(l, key)) return true;
      const c = picked(l);
      return c ? onContainer(c, letter(key)) : false;
    },
    range: (key) => {
      const k = letter(key);
      const to = key.name === "left" ? v.range - 1 : key.name === "right" ? v.range + 1 : key.name === "home" ? 0 : key.name === "end" ? RANGES.length - 1 : ["h", "d", "w", "m"].indexOf(k);
      if (["left", "right", "home", "end"].includes(key.name) || to >= 0) {
        v.range = Math.max(0, Math.min(RANGES.length - 1, to));
        return true;
      }
      return false;
    },
    memory: (key) => {
      const l = memList();
      if (moveIn(l, key)) return true;
      const g = picked(l);
      return letter(key) === "enter" && g ? processesOf(g.owner, true) : false;
    },
    disk: (key) => {
      const l = diskList();
      if (moveIn(l, key)) return true;
      const k = letter(key);
      const e = picked(l);
      if (k === "v") v.disk.treemap = !v.disk.treemap;
      else if (k === "r") measure(v.disk.dir, true);
      else if (k === "enter" && e) measure(e.path);
      else if (key.name === "backspace" || key.name === "left") {
        if (v.disk.dir !== "/") measure(v.disk.dir.replace(/\/[^/]+\/?$/, "") || "/");
      } else return false;
      return true;
    },
  };

  /** A part of the tab's body that takes keys: registered with tui as it's drawn, `draw` told whether it has the focus. */
  function part(frame: Frame, id: keyof typeof KEYS, rect: Rect, draw: (focus: Focus) => void) {
    parts.push(paneId(id));
    Pane.Root(frame, { id, keys: KEYS[id] }, (root) => Pane.Body(root, rect, (b) => draw(b.focused ? "focused" : "idle")));
  }

  // ── Drawing ──

  /** The wisp's rows in the header now (0: none), and where the header's text starts beside it. */
  const wispSize = (frame: Frame) => (wisp ? wispRows(frame.rect.columns, frame.rect.rows, get().host) : 0);

  function header(frame: Frame) {
    const r = frame.rect;
    const d = get();
    const size = wispSize(frame);
    const art = size ? wisp?.(size) : null;
    if (art) drawWisp(frame, art, r.x + 1, r.y);
    // the header's text beside it, the bar from there: the same at every moment, so nothing moves
    const left = r.x + (size ? wispFit(size).columns + 2 : 0);
    const right = r.x + r.columns;
    paint(frame, { x: left, y: r.y, columns: right - left, rows: 1 }, { inverse: true });
    // the tabs: all in full when they fit, else the open one in full and the others by number (the host shortened
    // first), so the open tab always shows
    const at = TABS.findIndex((t) => t.id === v.tab);
    const labels = TABS.map((t) => t.label);
    const full = ` sp · ${d.host} `;
    const room = right - left - widthOf(full);
    const host = tabLabels(labels, at, room).join("").length <= room ? full : " sp ";
    let x = text(frame, left, r.y, host, { inverse: true, bold: true });
    const strip = { x, y: r.y, columns: right - x, rows: 1 };
    Tabs.Root(frame, { id: "tabs", label: "Tabs", items: TABS.map((t) => ({ value: t.id, label: t.label })), value: v.tab, onValueChange: (id) => open(id as TabId) }, (root) =>
      Tabs.List(root, strip, (list) => {
        tabLabels(labels, at, strip.columns).forEach((label, i) => {
          if (i !== at) return void (x = text(frame, x, r.y, label, { inverse: true }, strip));
          // the open tab is cut out of the bar; with the focus on the tabs it's in the keys' colour, marked
          x = list.focused ? text(frame, x, r.y, `${MARK}${label.slice(1)}`, FOCUS, strip) : text(frame, x, r.y, label, BOLD, strip);
        });
      }),
    );
    const s = d.snap;
    if (!s) return;
    const used = s.mem.total - s.mem.available;
    const line = `up ${fmtSpan(s.uptime)} · load ${s.load.map((n) => n.toFixed(1)).join(" ")} / ${s.cores} cores · CPU ${Math.round(s.cpu)}% · MEM ${Math.round((100 * used) / s.mem.total)}%`;
    // the time where the viewer is; when that isn't known, the server's, saying which zone it is if there's room
    const now = Date.now();
    const time = clock(now, d.zone.name);
    const named = d.zone.viewer ? time : `${time} ${shortZone(now, d.zone.name)}`;
    const shown = widthOf(line) + 2 + widthOf(named) <= r.x + r.columns - left - 2 ? named : time;
    text(frame, left + 1, r.y + 1, truncate(line, Math.max(1, r.x + r.columns - left - 3 - widthOf(shown)), "…"), s.load[0] > s.cores ? RED : DIM);
    text(frame, r.x + r.columns - widthOf(shown) - 1, r.y + 1, shown, DIM);
  }

  /** The keys of the part with the focus, then the ones that work everywhere. */
  function footer(frame: Frame, list: readonly (readonly [string, string])[], detail = "") {
    const r = frame.rect;
    const y = r.y + r.rows - 2;
    const f = focused();
    if (v.note && v.note.until > Date.now()) text(frame, r.x + 1, y, truncate(v.note.text, r.columns - 2, "…"), v.note.bad ? RED : GREEN);
    else if (detail) text(frame, r.x + 1, y, truncate(detail, r.columns - 2, "…"), DIM);
    const own: readonly (readonly [string, string])[] = v.ask
      ? [["y", v.ask.verb?.toLowerCase() ?? "do it"], ["n", "cancel"], ["←→", "choose"], ["↵", "answer"]]
      : f === FOCUS_IDS.tabs
        ? [["←→", "tab"], ["↓", "into it"]]
        : f === FOCUS_IDS.filter
          ? [["↵", "done"], ["esc", "clear"], ["↑↓", "pick"]]
          : list;
    hints(frame, { ...r, x: r.x + 1, columns: r.columns - 2 }, r.y + r.rows - 1, v.ask ? own : [...own, ["tab", "next"], ["1-9", "tabs"], ["q", "quit"]]);
  }

  function overview(frame: Frame, body: Rect) {
    const d = get();
    const s = d.snap;
    if (!s) return text(frame, body.x, body.y, "reading the box…", DIM);
    const root = d.mounts.find((m) => m.path === "/") ?? d.mounts[0] ?? null;
    const box = {
      cpu: s.cpu,
      perCore: s.perCore,
      cores: s.cores,
      mem: s.mem,
      disk: root,
      services: d.services,
      cpuSamples: samplesOf(d, "cpu"),
      memSamples: samplesOf(d, "mem"),
      now: Date.now(),
    };
    drawStats(frame, { x: body.x, y: body.y, columns: body.columns, rows: statsRows(box) }, box);
    const y = body.y + statsRows(box);
    // who's using it
    const l = whoList();
    const rect = { x: body.x, y, columns: body.columns, rows: body.y + body.rows - y };
    part(frame, "who", rect, (focus) => {
      const p = pickOf(l);
      p.offset = drawTable(
        frame,
        rect,
        [{ label: "WHO'S USING THE BOX" }, { label: "CPU%", width: 6, align: "right" }, { label: "MEM", width: 6, align: "right" }, { label: "PROCS", width: 5, align: "right" }, { label: "BUSIEST" }],
        l.rows.map((g) => ({
          cells: [
            who(g.owner),
            { text: Math.round(g.cpu).toString(), style: boxStyle(g.cpu, s.cores) },
            fmtBytes(g.rss),
            `${g.procs}${g.stopped ? " ⏸" : g.niced === g.procs ? " ↓" : ""}`,
            g.top ? shortCmd(g.top.cmd) : "",
          ],
          style: g.stopped ? YELLOW : g.niced === g.procs && g.owner.kind !== "user" ? DIM : undefined,
        })),
        p.index,
        p.offset,
        focus,
      );
    });
  }

  function processes(frame: Frame, body: Rect) {
    const l = procList();
    let top = body.y;
    if (v.typing) {
      // the filter's field, with the focus: typing narrows the list as it goes
      const f = focused() === FOCUS_IDS.filter;
      title(frame, body.x, top, "/", f);
      Input.Root(
        frame,
        {
          id: "filter",
          label: "Filter",
          value: v.filter,
          placeholder: "a pid, a user, part of a command or of who it's for",
          onValueChange: (t) => {
            v.filter = t;
            resetPick("procs");
          },
          onSubmit: () => ((v.typing = false), setFocus(FOCUS_IDS.procs)),
        },
        (root) => Input.Field(root, { x: body.x + 2, y: top, columns: body.columns - 2, rows: 1 }),
      );
      parts.push(FOCUS_IDS.filter);
      top++;
    } else if (v.owner || v.filter) {
      text(frame, body.x, top++, truncate(`${v.owner ? `only ${who(v.owner)}` : ""}${v.owner && v.filter ? " · " : ""}${v.filter ? `matching "${v.filter}"` : ""}  (esc: all · /: filter)`, body.columns, "…"), YELLOW);
    }
    const rect = { x: body.x, y: top, columns: body.columns, rows: body.y + body.rows - top };
    part(frame, "procs", rect, (focus) => {
      const p = pickOf(l);
      p.offset = drawTable(
        frame,
        rect,
        [
          { label: "PID", width: 7, align: "right" },
          { label: "USER", width: 8 },
          { label: "NI", width: 3, align: "right" },
          { label: "S", width: 1 },
          { label: v.byMem ? "CPU%" : "CPU%▾", width: 6, align: "right" },
          { label: v.byMem ? "MEM▾" : "MEM", width: 6, align: "right" },
          { label: "WHO", width: Math.min(24, Math.max(12, Math.floor(body.columns / 6))) },
          { label: "COMMAND" },
        ],
        l.rows.map(({ p: x, depth, cpu, rss }) => ({
          cells: [
            String(x.pid),
            x.user,
            { text: String(x.nice), style: x.nice > 0 ? DIM : x.nice < 0 ? YELLOW : {} },
            { text: x.state, style: x.state === "T" ? YELLOW : x.state === "R" ? GREEN : x.state === "D" ? RED : {} },
            { text: cpu >= 10 ? Math.round(cpu).toString() : cpu.toFixed(1), style: coreStyle(cpu) },
            fmtBytes(rss),
            who(x.owner),
            `${depth ? `${"  ".repeat(depth - 1)}└ ` : ""}${x.cmd}`,
          ],
          style: x.state === "T" ? YELLOW : undefined,
        })),
        p.index,
        p.offset,
        focus,
      );
    });
  }

  function agents(frame: Frame, body: Rect) {
    const d = get();
    const l = agentList();
    if (!l.rows.length) return text(frame, body.x, body.y, "No admin terminals open (or no tmux server).", DIM);
    part(frame, "agents", body, (focus) => {
      const p = pickOf(l);
      p.offset = drawTable(
        frame,
        body,
        [
          { label: "TERMINAL", width: 20 },
          { label: "PROJECT", width: 14 },
          { label: "CPU%", width: 6, align: "right" },
          { label: "MEM", width: 6, align: "right" },
          { label: "PROCS", width: 6, align: "right" },
          { label: "TICKET" },
        ],
        l.rows.map((a) => ({
          cells: [
            a.pane.terminal,
            a.project || a.pane.cwd.replace(/^\/opt\/project\/?/, "") || "–",
            { text: Math.round(a.group?.cpu ?? 0).toString(), style: boxStyle(a.group?.cpu ?? 0, d.snap?.cores ?? 1) },
            fmtBytes(a.group?.rss ?? 0),
            `${a.group?.procs ?? 0}${a.group?.stopped ? " ⏸" : a.group && a.group.niced > 1 ? " ↓" : ""}`,
            a.ticket ? `#${a.ticket.id} ${a.ticket.title}` : { text: "no ticket", style: DIM },
          ],
          style: a.group?.stopped ? YELLOW : undefined,
        })),
        p.index,
        p.offset,
        focus,
      );
    });
  }

  function servicesTab(frame: Frame, body: Rect) {
    const l = serviceList();
    if (!l.rows.length) return text(frame, body.x, body.y, "asking systemd…", DIM);
    part(frame, "services", body, (focus) => {
      const p = pickOf(l);
      p.offset = drawTable(
        frame,
        body,
        [
          { label: "UNIT", width: 28 },
          { label: "STATE", width: 18 },
          { label: "PID", width: 8, align: "right" },
          { label: "MEM", width: 6, align: "right" },
          { label: "CPU TIME", width: 9, align: "right" },
          { label: "UP", width: 7, align: "right" },
          { label: "WHAT" },
        ],
        l.rows.map((s) => ({
          cells: [
            s.unit,
            { text: `● ${s.active}${s.sub && s.sub !== s.active ? ` (${s.sub})` : ""}`, style: STATE_STYLE(s.active) },
            s.pid ? String(s.pid) : "",
            Number.isFinite(s.memory) ? fmtBytes(s.memory) : "",
            Number.isFinite(s.cpuNs) ? fmtSpan(s.cpuNs / 1e6) : "",
            s.active === "active" && s.since ? fmtSpan(Date.now() - s.since) : "",
            s.description,
          ],
        })),
        p.index,
        p.offset,
        focus,
      );
    });
  }

  function docker(frame: Frame, body: Rect) {
    const l = dockerList();
    if (!l.rows.length) return text(frame, body.x, body.y, "No containers (or Docker isn't answering).", DIM);
    part(frame, "docker", body, (focus) => {
      const p = pickOf(l);
      p.offset = drawTable(
        frame,
        body,
        [
          { label: "NAME", width: 24 },
          { label: "IMAGE", width: 28 },
          { label: "STATE", width: 10 },
          { label: "CPU%", width: 6, align: "right" },
          { label: "MEM", width: 6, align: "right" },
          { label: "STATUS / PORTS" },
        ],
        l.rows.map((c) => ({
          cells: [
            c.name,
            c.image,
            { text: c.state, style: c.state === "running" ? GREEN : c.state === "restarting" ? RED : DIM },
            { text: Number.isFinite(c.cpu) ? Math.round(c.cpu).toString() : "", style: coreStyle(c.cpu) },
            Number.isFinite(c.mem) ? fmtBytes(c.mem) : "",
            `${c.status}${c.ports ? ` · ${c.ports}` : ""}`,
          ],
        })),
        p.index,
        p.offset,
        focus,
      );
    });
  }

  function logs(frame: Frame, body: Rect) {
    const [left, right] = split(body, "columns", [Math.min(24, Math.floor(body.columns / 4)), -1], 2);
    const src = v.logs.sources.find((s) => s.id === v.logs.id);
    // the sources: tui's list, drawn in sp's look
    const items = v.logs.sources.map((s) => ({ value: s.id, label: s.label }));
    const listRect = { ...left, y: left.y + 1, rows: left.rows - 1 };
    Listbox.Root(frame, { id: "log-sources", label: "Logs", items, value: v.logs.id, highlighted: v.logs.id, activation: "automatic", onHighlight: (id) => tail(id) }, (root) =>
      Listbox.Content(root, listRect, (content) => {
        const focus: Focus = content.focused ? "focused" : "idle";
        title(frame, left.x, left.y, "LOGS", content.focused);
        const at = Math.max(0, items.findIndex((i) => i.value === v.logs.id));
        const top = scrollIntoView(0, at, listRect.rows, items.length);
        for (let i = 0; i < listRect.rows && top + i < items.length; i++) {
          const y = listRect.y + i;
          const style = pickedRow(frame, listRect, y, focus, top + i === at);
          text(frame, listRect.x, y, truncate(items[top + i].label, listRect.columns, "…"), style, listRect);
        }
      }),
    );
    parts.push(FOCUS_IDS.sources);
    // the viewer's zone changed (another browser attached): the times again
    if (v.logs.zone !== get().zone.name) {
      v.logs.zone = get().zone.name;
      v.logs.lines = v.logs.raw.map(inZone);
    }
    const lines = v.logs.lines.length ? v.logs.lines : ["(waiting for lines…)"];
    const view = { ...right, y: right.y + 1, rows: right.rows - 1 };
    const id = `log-${v.logs.id}`;
    ScrollArea.Root(frame, { id, label: "Log", lines, stickToEnd: true }, (root) =>
      ScrollArea.Viewport(root, view, (vp) => {
        // its title: which log, and where the view is in it
        const where = vp.api.isAtEnd() ? "following its end" : `lines ${vp.api.offset() + 1}–${Math.min(lines.length, vp.api.offset() + view.rows)} of ${lines.length} · End: follow`;
        const end = title(frame, right.x, right.y, truncate(src?.label ?? "log", Math.max(4, right.columns - widthOf(where) - 3), "…"), vp.focused, right);
        if (end + 2 + widthOf(where) <= right.x + right.columns) text(frame, end + 2, right.y, where, DIM);
        for (let row = 0; row < vp.rect.rows && vp.api.offset() + row < lines.length; row++) text(frame, vp.rect.x, vp.rect.y + row, lines[vp.api.offset() + row], {}, vp.rect);
      }),
    );
    parts.push(`${id}/viewport`);
  }

  function load(frame: Frame, body: Rect) {
    const d = get();
    const range = RANGES[v.range];
    // the range: a picker (←→, h d w m)
    part(frame, "range", { x: body.x, y: body.y, columns: body.columns, rows: 1 }, (focus) => {
      let x = title(frame, body.x, body.y, "RANGE ", focus === "focused");
      RANGES.forEach((r, i) => {
        const label = ` ${r.id} `;
        if (i !== v.range) return void (x = text(frame, x, body.y, label, DIM) + 1);
        // the chosen one, as a picked row is
        x = text(frame, x, body.y, focus === "focused" ? `${MARK}${label.slice(1)}` : label, focus === "focused" ? PICKED : { inverse: true, bold: true }) + 1;
      });
    });
    if (!d.history.length) return text(frame, body.x, body.y + 2, "reading the stats history…", DIM);
    const [cpuRect, memRect] = split({ x: body.x, y: body.y + 1, columns: body.columns, rows: body.rows - 1 }, "rows", [-1, -1], 1);
    const b = bucketHistory(d.history, Date.now(), range.ms, Math.max(10, (body.columns - 6) * 2));
    const avg = (a: number[]) => {
      const ok = a.filter(Number.isFinite);
      return ok.length ? ok.reduce((n, v) => n + v, 0) / ok.length : 0;
    };
    const peak = Math.max(0, ...b.peak.filter(Number.isFinite));
    text(frame, cpuRect.x, cpuRect.y, `CPU %  avg ${Math.round(avg(b.cpu))} · peak ${Math.round(peak)} (a minute's)`, BOLD);
    charts.cpu.draw(frame, { ...cpuRect, y: cpuRect.y + 1, rows: cpuRect.rows - 1 }, { series: [{ values: b.cpu, style: { fg: C.cyan } }], min: 0, max: 100, format: (n) => `${Math.round(n)}` });
    text(frame, memRect.x, memRect.y, `Memory %  avg ${Math.round(avg(b.mem))} · now ${Math.round(d.history.at(-1)?.mem ?? 0)}`, BOLD);
    charts.mem.draw(frame, { ...memRect, y: memRect.y + 1, rows: memRect.rows - 1 }, { series: [{ values: b.mem, style: { fg: C.magenta } }], min: 0, max: 100, format: (n) => `${Math.round(n)}` });
  }

  function memory(frame: Frame, body: Rect) {
    const d = get();
    const s = d.snap;
    if (!s) return;
    const used = s.mem.total - s.mem.available;
    meter(frame, body.x, body.y, body.columns, "RAM ", used / s.mem.total, `${fmtBytes(used)} of ${fmtBytes(s.mem.total)}`, fullStyle((100 * used) / s.mem.total));
    if (s.mem.swapTotal) meter(frame, body.x, body.y + 1, body.columns, "SWAP", (s.mem.swapTotal - s.mem.swapFree) / s.mem.swapTotal, `${fmtBytes(s.mem.swapTotal - s.mem.swapFree)} of ${fmtBytes(s.mem.swapTotal)}`, DIM);
    const area = { x: body.x, y: body.y + 3, columns: body.columns, rows: body.rows - 3 };
    const wide = area.columns >= 110;
    const [a, b] = wide ? split(area, "columns", [-1, -1], 3) : split(area, "rows", [-1, -1], 1);
    // by project, from the stats history's last minute, and its peak over a day: nothing to pick in it
    const day = d.history.filter((m) => m.t > Date.now() - 24 * 3600_000);
    const projects = projectMemory(day);
    const MB = 1024 * 1024;
    drawTable(
      frame,
      a,
      [{ label: "PROJECT" }, { label: "ITS OWN", width: 7, align: "right" }, { label: "AGENTS", width: 7, align: "right" }, { label: "24H PEAK", width: 8, align: "right" }],
      projects.length
        ? projects.map((x) => ({ cells: [x.slug, fmtBytes(x.now * MB), fmtBytes(x.agents * MB), fmtBytes(x.peak * MB)] }))
        : [{ cells: [{ text: d.history.length ? "nothing recorded by project" : "reading the stats history…", style: DIM }] }],
      -1,
      0,
      "none",
    );
    // by who, live
    const l = memList();
    part(frame, "memory", b, (focus) => {
      const p = pickOf(l);
      p.offset = drawTable(
        frame,
        b,
        [{ label: "WHO, NOW" }, { label: "MEM", width: 7, align: "right" }, { label: "OF RAM", width: 7, align: "right" }, { label: "PROCS", width: 5, align: "right" }],
        l.rows.map((g) => ({ cells: [who(g.owner), fmtBytes(g.rss), `${((100 * g.rss) / s.mem.total).toFixed(1)}%`, String(g.procs)] })),
        p.index,
        p.offset,
        focus,
      );
    });
  }

  const TILE_BG = [C.blue, C.magenta, C.cyan, C.green, C.yellow, C.red] as const;

  function disk(frame: Frame, body: Rect) {
    const d = get();
    let y = body.y;
    for (const m of d.mounts.slice(0, 3)) {
      meter(frame, body.x, y++, body.columns, truncate(m.path, 14, "…").padEnd(14), m.used / m.size, `${fmtBytes(m.used)} / ${fmtBytes(m.size)} · ${fmtBytes(m.free)} free`, fullStyle((100 * m.used) / m.size));
    }
    if (d.df?.length) {
      const parts = d.df.map((x) => `${x.type.toLowerCase()} ${fmtBytes(x.size)} (${fmtBytes(parseDockerSize(x.reclaimable))} reclaimable)`);
      text(frame, body.x, y++, truncate(`docker: ${parts.join(" · ")}`, body.columns, "…"), DIM);
    }
    y++;
    const head = y;
    y++;
    const area = { x: body.x, y, columns: body.columns, rows: body.y + body.rows - y };
    const l = diskList();
    // the folder and what's in it: one part (↵ opens, ⌫ goes up, v, r), its title the folder
    part(frame, "disk", { x: body.x, y: head, columns: body.columns, rows: body.y + body.rows - head }, (focus) => {
      title(frame, body.x, head, truncate(v.disk.dir, body.columns - 20, "…"), focus === "focused");
      text(frame, body.x + body.columns - 16, head, v.disk.treemap ? "[v] as a list" : "[v] as a map", DIM);
      const entries = v.disk.entries;
      if (!entries) return void text(frame, area.x, area.y, `measuring… ${fmtSpan(Date.now() - v.disk.started)} (du at the lowest priority)`, DIM);
      if (!entries.length) return void text(frame, area.x, area.y, v.disk.error || "nothing here, or nothing readable", DIM);
      const total = entries.reduce((n, e) => n + e.bytes, 0) || 1;
      const p = pickOf(l);
      const name = (e: { path: string }) => e.path.slice(v.disk.dir.replace(/\/$/, "").length + 1) || e.path;
      if (!v.disk.treemap) {
        const bar = Math.min(30, Math.floor(area.columns / 3));
        p.offset = drawTable(
          frame,
          area,
          [{ label: "NAME" }, { label: "SIZE", width: 7, align: "right" }, { label: "SHARE", width: 6, align: "right" }, { label: "", width: bar }],
          entries.map((e) => {
            const share = e.bytes / total;
            return { cells: [name(e), fmtBytes(e.bytes), `${(share * 100).toFixed(1)}%`, { text: shareBar(share, bar), style: { fg: C.blue } }] };
          }),
          p.index,
          p.offset,
          focus,
          // the folder's line has the edge: the table's header stays a header
          false,
        );
        return;
      }
      // a squarified map; cells are about twice as tall as wide, so it's laid out on a doubled height
      const tiles = squarify(entries.map((e, i) => ({ key: String(i), value: e.bytes })), 0, 0, area.columns, area.rows * 2);
      tiles.forEach((t) => {
        const i = Number(t.key);
        const x0 = area.x + Math.round(t.x);
        const y0 = area.y + Math.round(t.y / 2);
        const rect = { x: x0, y: y0, columns: area.x + Math.round(t.x + t.w) - x0, rows: area.y + Math.round((t.y + t.h) / 2) - y0 };
        if (rect.columns < 1 || rect.rows < 1) return;
        const chosen = i === p.index;
        // the picked tile as a picked row is: the keys' colour with the focus, its mark and bold without
        const style: StyleInput = chosen && focus === "focused" ? PICKED : chosen ? { bg: TILE_BG[i % TILE_BG.length], fg: 0, bold: true } : { bg: TILE_BG[i % TILE_BG.length], fg: 0 };
        paint(frame, rect, style);
        if (rect.columns >= 3) {
          text(frame, rect.x + 1, rect.y, truncate(`${chosen ? MARK : ""}${name(entries[i])}`, rect.columns - 1, "…"), style, rect);
          if (rect.rows >= 2) text(frame, rect.x + 1, rect.y + 1, fmtBytes(entries[i].bytes), style, rect);
        }
      });
    });
  }

  function view(frame: Frame) {
    fr = frame;
    parts = [];
    const r = frame.rect;
    // typing ends when the filter's field loses the focus (Tab, a tab switched)
    if (v.typing && frame.focused !== FOCUS_IDS.filter && frame.focused !== "") v.typing = false;
    // a 4-row wisp takes a row more
    const tall = wispSize(frame) === 4 ? 1 : 0;
    const body = { x: r.x + 1, y: r.y + 3 + tall, columns: r.columns - 2, rows: Math.max(1, r.rows - 5 - tall) };
    let hint: readonly (readonly [string, string])[] = [];
    let detail = "";
    switch (v.tab) {
      case "overview": {
        overview(frame, body);
        const g = picked(whoList());
        hint = [["↵", "its processes"], ["n", "nice"], ["p", "pause"], ["k", "stop all"]];
        detail = g ? `${who(g.owner)}: ${g.top?.cmd ?? ""}` : "";
        break;
      }
      case "procs": {
        processes(frame, body);
        const x = picked(procList())?.p;
        hint = [["n", "nice"], ["p", "pause"], ["k", "stop"], ["K", "kill"], ["t", v.tree ? "list" : "tree"], ["m", v.byMem ? "by cpu" : "by mem"], ["/", "filter"]];
        detail = x ? `${x.pid} ${x.cwd ? `in ${x.cwd} · ` : ""}${x.cmd}` : "";
        break;
      }
      case "agents": {
        agents(frame, body);
        const a = picked(agentList());
        hint = [["c", "cockpit"], ["↵", "processes"], ["n", "nice"], ["p", "pause"], ["k", "stop its work"]];
        detail = a ? `${a.pane.terminal} in ${a.pane.cwd}${a.ticket ? ` · #${a.ticket.id} ${a.ticket.title}` : ""}` : "";
        break;
      }
      case "services":
        servicesTab(frame, body);
        hint = [["r", "restart"], ["s", "stop/start"], ["l", "logs"], ["d", "deploy admin"], ["D", "deploy + migrate"]];
        break;
      case "docker": {
        docker(frame, body);
        const c = picked(dockerList());
        hint = [["r", "restart"], ["s", "stop/start"], ["l", "logs"]];
        detail = c ? `${c.id} ${c.image}` : "";
        break;
      }
      case "logs":
        logs(frame, body);
        hint = focused() === FOCUS_IDS.sources ? [["↑↓", "pick a log"]] : [["↑↓", "scroll"], ["PgUp PgDn", "a page"], ["End", "follow"]];
        detail = v.logs.sources.find((s) => s.id === v.logs.id)?.args.join(" ") ?? "";
        break;
      case "load":
        load(frame, body);
        hint = [["←→", "range"], ["h d w m", "1h 24h 7d 30d"]];
        break;
      case "memory":
        memory(frame, body);
        hint = [["↵", "its processes"]];
        break;
      case "disk":
        disk(frame, body);
        hint = [["↵", "open"], ["⌫", "up"], ["v", "map / list"], ["r", "measure again"]];
        break;
    }
    // the tabs last, so a tab's first part gets the focus when it opens (Tab still goes round in the screen's order)
    header(frame);
    footer(frame, hint, detail);
    if (v.ask) drawAsk(frame, v.ask, answer);
    // where the focus is now: remembered for the tab; on the tabs only because the tab had nothing to take it, into
    // the tab once it has
    const f = frame.focused;
    if (f === FOCUS_IDS.tabs) {
      if (!parts.length) v.tabsByDefault = true;
      else if (v.tabsByDefault) {
        v.tabsByDefault = false;
        focusOn(frame, parts.includes(remembered(v.tab)) ? remembered(v.tab) : parts[0]);
        frame.redraw();
      }
    } else if (parts.includes(f)) {
      v.tabsByDefault = false;
      if (f !== FOCUS_IDS.filter) v.focus[v.tab] = f;
    }
  }

  // ── Keys that no part took ──

  function keys(key: Key): boolean {
    const f = focused();
    // the filter's field: Escape clears it, Enter is its own, ↑↓ pick in the list it narrows
    if (f === FOCUS_IDS.filter) {
      if (key.name === "escape") {
        v.filter = "";
        v.typing = false;
        resetPick("procs");
        setFocus(FOCUS_IDS.procs);
        return true;
      }
      if (moveIn(procList(), key)) return true;
    }
    // from the tabs into the tab
    if (f === FOCUS_IDS.tabs && (key.name === "down" || key.name === "enter")) {
      setFocus(remembered(v.tab));
      return true;
    }
    // tabs
    if (key.name === "char" && /^[1-9]$/.test(key.text) && !key.ctrl && !key.alt) {
      open(TABS[Number(key.text) - 1].id);
      return true;
    }
    const at = TABS.findIndex((t) => t.id === v.tab);
    if (matchesShortcut(key, "]") || key.name === "right") {
      open(TABS[(at + 1) % TABS.length].id);
      return true;
    }
    if (matchesShortcut(key, "[") || key.name === "left") {
      open(TABS[(at + TABS.length - 1) % TABS.length].id);
      return true;
    }
    if (matchesShortcut(key, "q")) {
      v.logs.stop?.();
      quit();
      return true;
    }
    return false;
  }

  open(start);
  return { view, keys, theme: THEME };
}

// ── Running it ──────────────────────────────────────────────────────────────

/** sp itself and the processes it runs in (its shell, its pane…), up to init. */
function selfAndParents(procs: ReadonlyMap<number, { ppid: number }>): Set<number> {
  const out = new Set<number>();
  for (let p = process.pid; p > 1 && !out.has(p); p = procs.get(p)?.ppid ?? 0) out.add(p);
  return out;
}

export async function runConsole(start: TabId = "overview", sp: string, tz: string | null = null, motion = true) {
  const sampler = createSampler();
  const history = createHistory();
  const zones = createZoneKeeper(tz);
  // the Overview's graphs start from the stats history's last minutes (read from its end only), when it has them
  const data = { ...emptyConsole(), zone: zones.get(), serverZone: zones.server, seed: recentHistory(GRAPH_MS) };
  const want = { history: false, stats: false, df: false };
  let showing: TabId = start;
  const last = { services: 0, containers: 0, tickets: 0, history: 0, df: 0 };
  // (declared before the app: opening its first tab already asks for a reading)
  let busy = false;
  function tick(eager = false) {
    if (busy) return;
    busy = true;
    refresh(Date.now(), eager)
      .catch(() => {})
      .finally(() => (busy = false));
  }

  // The wisp: drawn at the host's clock in the box's mood, and drawn again only when its cells change (wisp.ts
  // nextChange), a few times a second at most, less as the box gets busy, and only with the data once it's pegged.
  // A plain output (a pipe, TERM=dumb) has none; no motion (--no-motion, SP_NO_MOTION, NO_COLOR), a still one.
  const t0 = performance.now();
  const wispNow = () => performance.now() - t0;
  const plain = !process.stdout.isTTY || (process.env.TERM ?? "").toLowerCase() === "dumb";
  const still = !motion || !!process.env.NO_COLOR;
  const wisp = createWisp(3, { still });
  // SP_WISP_MOOD=busy (strained, worried) holds a mood, to look at it
  const pinned = MOODS.find((m) => m === process.env.SP_WISP_MOOD) ?? null;
  /** The wisp's sizes drawn in the last frame (the header's, the first moment's), and how long that frame took. */
  const drawn = new Set<number>();
  let took = 0;
  let wispTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleWisp() {
    if (wispTimer) clearTimeout(wispTimer);
    wispTimer = null;
    if (still || !drawn.size) return;
    const reading = boxReading(data);
    if (reading && pegged(reading)) return;
    const t = wispNow();
    const at = Math.min(...[...drawn].map((rows) => wisp.next(t, rows)));
    if (!Number.isFinite(at)) return;
    // 8 frames a second at most (a blink, a glance), 4 while it flickers (busy, strained), and never more than a
    // tenth of the time drawing
    const gap = Math.max(wisp.mood === "busy" || wisp.mood === "strained" ? 250 : 125, took * 10);
    wispTimer = setTimeout(() => ((wispTimer = null), app.redraw()), Math.max(at - t, gap));
  }
  const parts = consoleApp(
    () => data,
    {
      act: (a) => act(a, sp),
      du,
      follow,
      showing: (tab) => {
        showing = tab;
        if (tab === "load" || tab === "memory") want.history = true;
        if (tab === "docker") want.stats = true;
        if (tab === "disk") want.df = true;
        tick(true);
      },
    },
    () => app.stop(),
    () => app.redraw(),
    start,
    plain ? null : (rows) => (drawn.add(rows), wisp.art(wispNow(), rows)),
  );
  const app = runApp({
    mouse: false,
    ...parts,
    view: (frame) => {
      const began = performance.now();
      drawn.clear();
      parts.view(frame);
      took = performance.now() - began;
      scheduleWisp();
    },
  });

  async function refresh(now: number, eager: boolean) {
    data.panes = await panes();
    data.snap = sampler.sample(paneRoots(data.panes));
    data.self = selfAndParents(data.snap.procs);
    // (the first reading has no CPU yet: it's the difference from the one before)
    const prev = data.readings.at(-1);
    if (prev || data.snap.cpu) {
      const mem = (100 * (data.snap.mem.total - data.snap.mem.available)) / data.snap.mem.total;
      data.readings = [...data.readings.filter((r) => r.t > now - GRAPH_MS - 10_000), { t: now, cpu: data.snap.cpu, mem, ms: prev ? Math.min(10_000, now - prev.t) : 2000 }];
    }
    data.mounts = mounts();
    app.redraw();
    // the browser's zone, now and then (another may have attached since)
    void zones.refresh(now).then((changed) => changed && ((data.zone = zones.get()), app.redraw()));
    if (eager || now - last.services > 5000) {
      last.services = now;
      data.services = await services();
    }
    // (their names too: a process in a container is shown by it)
    if (eager || now - last.containers > (showing === "docker" ? 4000 : 10_000)) {
      last.containers = now;
      data.containers = await containers(want.stats && showing === "docker");
    }
    if ((showing === "agents" || !last.tickets) && (eager || now - last.tickets > 15_000)) {
      last.tickets = now;
      data.tickets = await tickets();
    }
    if (want.history && (eager || now - last.history > 60_000)) {
      last.history = now;
      data.history = history();
    }
    // the wisp's mood, by sp's thresholds
    const reading = boxReading(data);
    if (reading) wisp.set((data.mood = pinned ?? moodOf(reading, data.mood)), wispNow());
    if (want.df && !data.df && !last.df) {
      last.df = now;
      void dockerDf().then((df) => ((data.df = df), app.redraw()));
    }
    app.redraw();
  }

  tick(true);
  const timer = setInterval(() => tick(), 2000);
  const code = await app.done();
  clearInterval(timer);
  if (wispTimer) clearTimeout(wispTimer);
  return code;
}
