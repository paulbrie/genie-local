// Pure (tested, core.test.ts): what sp reads, parsed, and the sums and decisions made from it. The reading and the
// signals are sys.ts's; nothing here touches the box.

// ── Formatting ──────────────────────────────────────────────────────────────

/** Bytes as a person reads them: 980B, 12K, 340M, 1.2G, 3.4T. */
export function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "–";
  const units = ["B", "K", "M", "G", "T"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)}${units[i]}`;
}

/** A span of time, shortest first: 45s, 23m, 1h05m, 3d4h. */
export function fmtSpan(ms: number): string {
  if (!Number.isFinite(ms)) return "–";
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d${h % 24}h`;
}

/** A count of tokens: 980, 12k, 1.2M. */
export function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${n < 10_000 ? (n / 1000).toFixed(1) : Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

// ── /proc ───────────────────────────────────────────────────────────────────

/** What /proc/<pid>/stat says of a process (times in clock ticks; rss in pages). */
export type ProcStat = {
  pid: number;
  comm: string;
  state: string;
  ppid: number;
  pgid: number;
  sid: number;
  ticks: number;
  nice: number;
  threads: number;
  startTicks: number;
  rssPages: number;
};

/** /proc/<pid>/stat's line, robust to spaces and parentheses in the name. Null when it isn't one. */
export function parseStat(pid: number, text: string): ProcStat | null {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  // After "comm) ": field 3 (state) is index 0, so field n is at n − 3.
  const f = text.slice(close + 2).trim().split(/\s+/);
  const num = (i: number) => Number(f[i]);
  const p: ProcStat = {
    pid,
    comm: text.slice(open + 1, close),
    state: f[0] ?? "?",
    ppid: num(1),
    pgid: num(2),
    sid: num(3),
    ticks: num(11) + num(12),
    nice: num(16),
    threads: num(17),
    startTicks: num(19),
    rssPages: num(21),
  };
  return [p.ppid, p.ticks, p.nice, p.startTicks, p.rssPages].every(Number.isFinite) ? p : null;
}

/** The first line of /proc/stat: all the CPUs' time, and how much of it idle (iowait counts as idle). */
export function parseCpuTotals(text: string): { total: number; idle: number } | null {
  const line = text.split("\n", 1)[0];
  if (!line?.startsWith("cpu ")) return null;
  const v = line.trim().split(/\s+/).slice(1, 9).map(Number);
  if (v.length < 5 || !v.every(Number.isFinite)) return null;
  return { total: v.reduce((a, b) => a + b, 0), idle: v[3] + (v[4] ?? 0) };
}

/** /proc/stat's `cpuN` lines: each core's time and how much of it idle, in order. */
export function parseCoreTotals(text: string): { total: number; idle: number }[] {
  const out: { total: number; idle: number }[] = [];
  for (const line of text.split("\n")) {
    if (!/^cpu\d+ /.test(line)) continue;
    const v = line.trim().split(/\s+/).slice(1, 9).map(Number);
    if (v.length >= 5 && v.every(Number.isFinite)) out.push({ total: v.reduce((a, b) => a + b, 0), idle: v[3] + (v[4] ?? 0) });
  }
  return out;
}

/** The share of all the CPUs busy between two readings, 0–100. */
export function cpuBusy(prev: { total: number; idle: number } | null, cur: { total: number; idle: number }): number {
  if (!prev) return 0;
  const dt = cur.total - prev.total;
  if (dt <= 0) return 0;
  return Math.max(0, Math.min(100, (100 * (dt - (cur.idle - prev.idle))) / dt));
}

/** /proc/meminfo, in bytes: the RAM, what's still available, the swap. */
export function parseMeminfo(text: string): { total: number; available: number; swapTotal: number; swapFree: number } {
  const kb = (key: string) => Number(new RegExp(`^${key}:\\s*(\\d+)`, "m").exec(text)?.[1] ?? 0) * 1024;
  return { total: kb("MemTotal"), available: kb("MemAvailable"), swapTotal: kb("SwapTotal"), swapFree: kb("SwapFree") };
}

/** /proc/loadavg's three averages. */
export function parseLoadavg(text: string): [number, number, number] {
  const [a, b, c] = text.trim().split(/\s+/).map(Number);
  return [a || 0, b || 0, c || 0];
}

/** The real uid on /proc/<pid>/status's Uid line, or -1. */
export function parseUid(status: string): number {
  const m = /^Uid:\s*(\d+)/m.exec(status);
  return m ? Number(m[1]) : -1;
}

/** /etc/passwd as uid → name. */
export function parsePasswd(text: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of text.split("\n")) {
    const f = line.split(":");
    if (f.length > 2 && f[0]) out.set(Number(f[2]), f[0]);
  }
  return out;
}

/** /proc/<pid>/cmdline (NUL-separated) as a line; the name in brackets for a kernel thread, which has none. */
export function cmdLine(raw: string, comm: string): string {
  const s = raw.replace(/\0+$/, "").replaceAll("\0", " ").trim();
  return s || `[${comm}]`;
}

/** A command line short enough for a narrow column: the program without its folder, long paths by their last two parts. */
export function shortCmd(cmd: string): string {
  return cmd
    .split(" ")
    .map((w, i) => (i === 0 ? w.replace(/^\S*\//, "") : w.replace(/^\/(?:[^/\s]+\/){2,}([^/\s]+\/[^/\s]+)$/, "…/$1")))
    .join(" ");
}

/** A process's CPU between two readings, as a share of one core (a busy 4-thread process reads 400). */
export function cpuShare(prevTicks: number | undefined, ticks: number, ms: number, hz = 100): number {
  if (prevTicks === undefined || ms <= 0 || ticks < prevTicks) return 0;
  return ((ticks - prevTicks) / hz / (ms / 1000)) * 100;
}

// ── Who started what ────────────────────────────────────────────────────────

/** A process as sp shows it: /proc's figures and who it's for. */
export type Proc = ProcStat & {
  user: string;
  cmd: string;
  cwd: string;
  /** Share of one core, since the last reading. */
  cpu: number;
  rss: number;
  /** Who it's for: an admin terminal, a service, a project, a container, else its user. */
  owner: Owner;
};

export type Owner = { kind: "terminal" | "service" | "project" | "container" | "user" | "kernel"; name: string };

export const ownerLabel = (o: Owner) => (o.kind === "user" || o.kind === "kernel" ? o.name : `${o.kind} ${o.name}`);
export const ownerKey = (o: Owner) => `${o.kind}:${o.name}`;

/** The project a working directory is in (/opt/project/projects/<slug>/…), or null. */
export function projectOf(cwd: string, root = "/opt/project/projects"): string | null {
  if (!cwd.startsWith(`${root}/`)) return null;
  return cwd.slice(root.length + 1).split("/")[0] || null;
}

/**
 * What a process's cgroup (/proc/<pid>/cgroup, v2) says it belongs to: a system service, one of the admin's runs
 * (`spiridus-<slug>-<id>.scope`, run-isolation.ts) or a Docker container. Null for a user session or nothing known.
 */
export function cgroupOwner(text: string): Owner | null {
  const path = /^0::(.*)$/m.exec(text)?.[1] ?? "";
  const docker = /docker-([0-9a-f]{12})[0-9a-f]*\.scope/.exec(path) ?? /\/docker\/([0-9a-f]{12})/.exec(path);
  if (docker) return { kind: "container", name: docker[1] };
  const run = /spiridus-(.+)-[^-]+\.scope/.exec(path);
  if (run) return { kind: "project", name: run[1] };
  const svc = /^\/system\.slice\/([^/]+)\.service/.exec(path);
  if (svc) return { kind: "service", name: svc[1] };
  return null;
}

/**
 * Each process's owner. An admin terminal first: everything under the process of its pane (`panes`, pid → terminal),
 * since the admin's tmux server sits in admin.service's cgroup and every terminal would read as the admin. Then its
 * cgroup (`cgroups`, pid → owner), its project from the working directory, its user.
 */
export function attribute(
  procs: ReadonlyMap<number, { ppid: number; cwd: string; user: string; comm: string }>,
  panes: ReadonlyMap<number, string>,
  cgroups: ReadonlyMap<number, Owner | null>,
): Map<number, Owner> {
  const out = new Map<number, Owner>();
  const terminalOf = (pid: number): string | null => {
    const seen = new Set<number>();
    for (let p = pid; p > 1 && !seen.has(p); p = procs.get(p)?.ppid ?? 0) {
      seen.add(p);
      const t = panes.get(p);
      if (t) return t;
    }
    return null;
  };
  for (const [pid, p] of procs) {
    const term = terminalOf(pid);
    if (term) {
      out.set(pid, { kind: "terminal", name: term });
      continue;
    }
    if (p.ppid === 2 || pid === 2) {
      out.set(pid, { kind: "kernel", name: "kernel" });
      continue;
    }
    const cg = cgroups.get(pid);
    if (cg && cg.kind !== "service") {
      out.set(pid, cg);
      continue;
    }
    const proj = projectOf(p.cwd);
    if (proj) out.set(pid, { kind: "project", name: proj });
    else if (cg) out.set(pid, cg);
    else out.set(pid, { kind: "user", name: p.user || "?" });
  }
  return out;
}

/** `root`'s descendants (not `root` itself), parents before their children. */
export function descendants(procs: Iterable<{ pid: number; ppid: number }>, root: number): number[] {
  const kids = new Map<number, number[]>();
  for (const p of procs) {
    const list = kids.get(p.ppid);
    if (list) list.push(p.pid);
    else kids.set(p.ppid, [p.pid]);
  }
  const out: number[] = [];
  const seen = new Set<number>([root]);
  const queue = [...(kids.get(root) ?? [])];
  while (queue.length) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue; // (a pid reused mid-read can't loop us)
    seen.add(pid);
    out.push(pid);
    queue.push(...(kids.get(pid) ?? []));
  }
  return out;
}

/** What a group of processes adds up to. */
export type Group = { key: string; owner: Owner; cpu: number; rss: number; procs: number; pids: number[]; top: Proc | null; niced: number; stopped: number };

/** The processes summed by owner, the busiest first (by CPU, then memory). Kernel threads are left out. */
export function byOwner(procs: Iterable<Proc>): Group[] {
  const groups = new Map<string, Group>();
  for (const p of procs) {
    if (p.owner.kind === "kernel") continue;
    const key = ownerKey(p.owner);
    const g = groups.get(key) ?? { key, owner: p.owner, cpu: 0, rss: 0, procs: 0, pids: [], top: null, niced: 0, stopped: 0 };
    g.cpu += p.cpu;
    g.rss += p.rss;
    g.procs++;
    g.pids.push(p.pid);
    if (p.nice > 0) g.niced++;
    if (p.state === "T") g.stopped++;
    if (!g.top || p.cpu > g.top.cpu) g.top = p;
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.cpu - a.cpu || b.rss - a.rss);
}

/** A row of the process tree: the process, how deep, and its subtree's CPU and memory. */
export type TreeRow = { proc: Proc; depth: number; cpu: number; rss: number; kids: number };

/**
 * The processes as a forest, depth-first, siblings busiest first. Only the subtrees worth seeing (`keep`: at least
 * that CPU or memory under them) are in it, with what leads to them. Kernel threads are left out.
 */
export function processTree(procs: ReadonlyMap<number, Proc>, keep = { cpu: 0.5, rss: 64 * 1024 * 1024 }): TreeRow[] {
  const kids = new Map<number, Proc[]>();
  for (const p of procs.values()) {
    if (p.owner.kind === "kernel") continue;
    const parent = procs.has(p.ppid) ? p.ppid : 0;
    const list = kids.get(parent);
    if (list) list.push(p);
    else kids.set(parent, [p]);
  }
  const sums = new Map<number, { cpu: number; rss: number }>();
  const sum = (p: Proc, seen: Set<number>): { cpu: number; rss: number } => {
    const known = sums.get(p.pid);
    if (known) return known;
    const s = { cpu: p.cpu, rss: p.rss };
    seen.add(p.pid);
    for (const k of kids.get(p.pid) ?? []) {
      if (seen.has(k.pid)) continue;
      const ks = sum(k, seen);
      s.cpu += ks.cpu;
      s.rss += ks.rss;
    }
    sums.set(p.pid, s);
    return s;
  };
  const out: TreeRow[] = [];
  const walk = (list: Proc[], depth: number, seen: Set<number>) => {
    const shown = list
      .map((p) => ({ p, s: sum(p, new Set()) }))
      .filter(({ s }) => s.cpu >= keep.cpu || s.rss >= keep.rss)
      .sort((a, b) => b.s.cpu - a.s.cpu || b.s.rss - a.s.rss);
    for (const { p, s } of shown) {
      if (seen.has(p.pid)) continue;
      seen.add(p.pid);
      const children = kids.get(p.pid) ?? [];
      out.push({ proc: p, depth, cpu: s.cpu, rss: s.rss, kids: children.length });
      walk(children, depth + 1, seen);
    }
  };
  walk(kids.get(0) ?? [], 0, new Set());
  return out;
}

// ── History (/opt/project/.stats-history/history.jsonl) ──────────────────────

/** One minute of the stats history: CPU and memory %, memory by project and by its agents (MB). */
export type Moment = { t: number; cpu: number; mem: number; pm: Record<string, number>; pa: Record<string, number> };

/** The history's lines (one JSON object a minute); a line that isn't one is skipped. */
export function parseHistory(text: string): Moment[] {
  const out: Moment[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const o = JSON.parse(line) as Partial<Moment>;
      if (typeof o.t === "number" && typeof o.cpu === "number" && typeof o.mem === "number")
        out.push({ t: o.t, cpu: o.cpu, mem: o.mem, pm: o.pm ?? {}, pa: o.pa ?? {} });
    } catch {
      // a line being written as we read
    }
  }
  return out;
}

/**
 * CPU and memory over `spanMs` before `now`, averaged into `buckets` evenly spaced points (NaN where nothing was
 * recorded: a gap in the chart), with each bucket's peak CPU.
 */
export function bucketHistory(moments: readonly Moment[], now: number, spanMs: number, buckets: number): { cpu: number[]; mem: number[]; peak: number[] } {
  const n = Math.max(1, buckets);
  const from = now - spanMs;
  const acc = Array.from({ length: n }, () => ({ k: 0, cpu: 0, mem: 0, peak: 0 }));
  for (const m of moments) {
    if (m.t < from || m.t > now) continue;
    const i = Math.min(n - 1, Math.floor(((m.t - from) / spanMs) * n));
    const a = acc[i];
    a.k++;
    a.cpu += m.cpu;
    a.mem += m.mem;
    a.peak = Math.max(a.peak, m.cpu);
  }
  return {
    cpu: acc.map((a) => (a.k ? a.cpu / a.k : Number.NaN)),
    mem: acc.map((a) => (a.k ? a.mem / a.k : Number.NaN)),
    peak: acc.map((a) => (a.k ? a.peak : Number.NaN)),
  };
}

/** A value over a stretch of time: `v` for the `ms` before `t` (one of sp's 2-s readings, a minute of the history). */
export type Sample = { t: number; v: number; ms: number };

/**
 * A value over the `spanMs` before `now` in `columns` (oldest first; NaN where nothing was read), for a short graph.
 * The columns are whole stretches of time, so they move on only when one has passed, not at every frame. Each is the
 * average of the samples over it, only the finest of them where there are several kinds: sp's own readings take over
 * from the history's minutes as they come.
 */
export function timeline(samples: readonly Sample[], now: number, spanMs: number, columns: number): number[] {
  const n = Math.max(0, Math.floor(columns));
  if (!n) return [];
  const w = spanMs / n;
  // the last column is the one `now` is in
  const start = (Math.floor(now / w) + 1 - n) * w;
  const acc = Array.from({ length: n }, () => ({ ms: Number.POSITIVE_INFINITY, sum: 0, k: 0 }));
  for (const s of samples) {
    if (!Number.isFinite(s.v)) continue;
    const from = s.t - Math.max(1, s.ms);
    if (s.t <= start || from >= start + n * w) continue;
    const c0 = Math.max(0, Math.floor((from - start) / w));
    const c1 = Math.min(n - 1, Math.ceil((s.t - start) / w) - 1);
    for (let c = c0; c <= c1; c++) {
      const a = acc[c];
      if (s.ms < a.ms) Object.assign(a, { ms: s.ms, sum: 0, k: 0 });
      if (s.ms === a.ms) {
        a.sum += s.v;
        a.k++;
      }
    }
  }
  return acc.map((a) => (a.k ? a.sum / a.k : Number.NaN));
}

/** Each project's memory now (its processes and its agents', MB) and its peak over the moments given, biggest first. */
export function projectMemory(moments: readonly Moment[]): { slug: string; now: number; agents: number; peak: number }[] {
  const last = moments.at(-1);
  if (!last) return [];
  const peak = new Map<string, number>();
  for (const m of moments) {
    for (const slug of new Set([...Object.keys(m.pm), ...Object.keys(m.pa)])) {
      peak.set(slug, Math.max(peak.get(slug) ?? 0, (m.pm[slug] ?? 0) + (m.pa[slug] ?? 0)));
    }
  }
  return [...new Set([...Object.keys(last.pm), ...Object.keys(last.pa)])]
    .map((slug) => ({ slug, now: last.pm[slug] ?? 0, agents: last.pa[slug] ?? 0, peak: peak.get(slug) ?? 0 }))
    .sort((a, b) => b.now + b.agents - (a.now + a.agents));
}

// ── Services and Docker ─────────────────────────────────────────────────────

/** `systemctl show` for several units: one record per unit, its properties by name. */
export function parseSystemctlShow(text: string): Record<string, string>[] {
  return text
    .split(/\n\s*\n/)
    .map((block) => {
      const rec: Record<string, string> = {};
      for (const line of block.split("\n")) {
        const at = line.indexOf("=");
        if (at > 0) rec[line.slice(0, at)] = line.slice(at + 1);
      }
      return rec;
    })
    .filter((r) => r.Id);
}

/** A size as Docker writes it ("1.2GiB", "512MB", "0B"), in bytes. */
export function parseDockerSize(s: string): number {
  const m = /^([\d.]+)\s*([kKMGTP]?i?B)?/.exec(s.trim());
  if (!m) return 0;
  const n = Number(m[1]);
  const unit = (m[2] ?? "B").toUpperCase();
  const pow = { B: 0, KB: 1, KIB: 1, MB: 2, MIB: 2, GB: 3, GIB: 3, TB: 4, TIB: 4, PB: 5, PIB: 5 }[unit] ?? 0;
  const base = unit.includes("I") ? 1024 : 1000;
  return Math.round(n * base ** pow);
}

/** Lines of `docker … --format '{{json .}}'`, each an object; the ones that aren't are skipped. */
export function parseJsonLines<T>(text: string): T[] {
  const out: T[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // skipped
    }
  }
  return out;
}

/** `du -B1 -d1 <dir>`'s lines as entries (the folder itself left out), biggest first. */
export function parseDu(text: string, dir: string): { path: string; bytes: number }[] {
  const norm = (p: string) => p.replace(/\/+$/, "") || "/";
  const base = norm(dir);
  return text
    .split("\n")
    .map((line) => {
      const tab = line.indexOf("\t");
      return tab > 0 ? { bytes: Number(line.slice(0, tab)), path: line.slice(tab + 1) } : null;
    })
    .filter((e): e is { path: string; bytes: number } => !!e && Number.isFinite(e.bytes) && norm(e.path) !== base)
    .sort((a, b) => b.bytes - a.bytes);
}

// ── An agent's terminal (the cockpit) ───────────────────────────────────────

/** What a Claude pane shows it's doing: working (its "esc to interrupt"), asking (a choice to make), idle. */
export function paneState(text: string): "working" | "asking" | "idle" {
  if (/esc to interrupt/i.test(text)) return "working";
  if (/❯\s+\d+\.\s|Do you want to proceed|Would you like to proceed|Enter to confirm · Esc to cancel/i.test(text)) return "asking";
  return "idle";
}

const MODEL_RE = /\b(fable|opus|sonnet|haiku)\b/i;
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/**
 * The model and effort an agent runs with, from what's known, surest first: Claude's own command line (`--model`,
 * `--effort`), what its pane last said (`/model`, `/effort`, the banner), the ticket's delegation line ("Delegated to
 * Bob (sonnet, high effort)"). Null for what none says: the defaults.
 */
export function modelEffort(argv: readonly string[], pane: string, delegation: string | null): { model: string | null; effort: string | null } {
  let model: string | null = null;
  let effort: string | null = null;
  const flag = (name: string) => {
    const i = argv.findIndex((a) => a === name || a.startsWith(`${name}=`));
    if (i < 0) return null;
    return argv[i].includes("=") ? argv[i].slice(name.length + 1) : (argv[i + 1] ?? null);
  };
  model = flag("--model");
  effort = flag("--effort");
  const lastMatch = (re: RegExp) => [...pane.matchAll(re)].at(-1);
  if (!model) model = lastMatch(/Set model to ([^\n(·]+)/g)?.[1]?.trim() ?? lastMatch(/\b((?:Fable|Opus|Sonnet|Haiku) [\d.]+) with \w+ effort/g)?.[1] ?? null;
  if (!effort) {
    const e = lastMatch(/Set effort level to (\w+)/gi)?.[1] ?? lastMatch(/with (\w+) effort/g)?.[1] ?? lastMatch(/[◉○◐◑●] (\w+) · \/effort/g)?.[1];
    effort = e && EFFORTS.includes(e.toLowerCase()) ? e.toLowerCase() : null;
  }
  if (delegation) {
    const how = /^Delegated to [^(:]+\(([^)]*)\)/.exec(delegation)?.[1] ?? "";
    for (const part of how.split(",").map((s) => s.trim())) {
      if (!model && MODEL_RE.test(part) && !part.endsWith("effort")) model = part;
      const e = /^(\w+) effort$/.exec(part)?.[1];
      if (!effort && e && EFFORTS.includes(e)) effort = e;
    }
  }
  return { model, effort };
}

/** A task's claim, from its agent's terminal: held while it's open; else its lease, or lapsed. */
export function claimText(t: { status: string; claimed_until: string | null }, terminalOpen: boolean, now = Date.now()): string {
  if (t.status === "done") return "done";
  if (terminalOpen) {
    const lease = t.claimed_until ? new Date(t.claimed_until).getTime() - now : 0;
    return lease > 0 ? `held while open (+${fmtSpan(lease)} lease)` : "held while open";
  }
  if (!t.claimed_until) return "unclaimed";
  const left = new Date(t.claimed_until).getTime() - now;
  return left > 0 ? `lease ${fmtSpan(left)} left` : `lapsed ${fmtSpan(-left)} ago`;
}

/** A review's verdict, as a word and how it went. */
export function reviewText(r: { verdict: string; at: string; branch?: string } | null, live: { phase: string } | null, now = Date.now()): string {
  if (live) return `reviewing a push (${live.phase})`;
  if (!r) return "no push reviewed";
  const ago = fmtSpan(now - new Date(r.at).getTime());
  const word = { passed: "passed", warned: "passed with notes", blocked: "blocked the push", error: "couldn't run", timeout: "timed out", overridden: "skipped (REVIEW=skip)" }[r.verdict] ?? r.verdict;
  return `${word} ${ago} ago${r.branch ? ` · ${r.branch}` : ""}`;
}

/** DATABASE_URL in an .env file's text (quotes and `export` allowed), or null. */
export function envValue(text: string, key: string): string | null {
  const m = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=\\s*(.*)$`, "m").exec(text);
  if (!m) return null;
  const v = m[1].trim();
  return /^(['"]).*\1$/.test(v) ? v.slice(1, -1) : v.replace(/\s+#.*$/, "");
}

/** A postgres:// URL as libpq's environment, so the password never shows in a process list. Null if it isn't one. */
export function pgEnv(url: string): Record<string, string> | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") return null;
  const env: Record<string, string> = {};
  if (u.hostname) env.PGHOST = decodeURIComponent(u.hostname);
  if (u.port) env.PGPORT = u.port;
  if (u.username) env.PGUSER = decodeURIComponent(u.username);
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
  const db = u.pathname.replace(/^\//, "");
  if (db) env.PGDATABASE = decodeURIComponent(db);
  const ssl = u.searchParams.get("sslmode");
  if (ssl) env.PGSSLMODE = ssl;
  return env;
}

// ── Acting on processes ─────────────────────────────────────────────────────

/** A process to act on: its pid and when it started (clock ticks after boot), so a pid reused since is left alone. */
export type Target = { pid: number; start: number };

/** The targets for some pids, from the reading they were picked in (a pid it doesn't have is dropped). */
export function targetsOf(procs: ReadonlyMap<number, { startTicks: number }>, pids: readonly number[]): Target[] {
  return pids.flatMap((pid) => {
    const p = procs.get(pid);
    return p ? [{ pid, start: p.startTicks }] : [];
  });
}

/** Whether a process is Claude Code. */
export const isClaude = (p: { cmd: string; comm: string }) => p.comm === "claude" || /(^|\/)claude(\s|$)/.test(p.cmd);

/**
 * A terminal pane's agent and its work: Claude (the pane's process, or the first Claude under it, a shell's child)
 * and everything else under the pane, without Claude and what leads to it (the pane's shell: stopping that would
 * close the terminal, Claude with it).
 */
export function agentWork(procs: ReadonlyMap<number, Proc>, pane: number): { agent: Proc | null; keep: number[]; work: number[] } {
  const root = procs.get(pane) ?? null;
  const under = descendants(procs.values(), pane);
  const agent = root && isClaude(root) ? root : (under.map((pid) => procs.get(pid)!).find((p) => p && isClaude(p)) ?? root);
  const keep: number[] = [];
  for (let p = agent?.pid ?? 0; p && !keep.includes(p); p = p === pane ? 0 : (procs.get(p)?.ppid ?? 0)) keep.push(p);
  if (!keep.includes(pane)) keep.push(pane);
  return { agent, keep, work: under.filter((pid) => !keep.includes(pid)) };
}

/**
 * What acting on a whole group (a terminal's processes, a user's) never reaches: each terminal pane's process, its
 * Claude and what leads to it, and the cockpits (sp, watching).
 */
export function protectedPids(procs: ReadonlyMap<number, Proc>, panes: readonly { pid: number; cockpit: boolean }[]): Set<number> {
  const out = new Set<number>();
  for (const pane of panes) {
    if (pane.cockpit) {
      out.add(pane.pid);
      for (const pid of descendants(procs.values(), pane.pid)) out.add(pid);
    } else for (const pid of agentWork(procs, pane.pid).keep) out.add(pid);
  }
  return out;
}

/**
 * The processes an action on `root` reaches: it and everything under it, or only what's under it (`under`: an
 * agent's work without the agent). Never pid 1, a kernel thread or `self` (sp itself, and what it runs in).
 */
export function reach(procs: ReadonlyMap<number, { pid: number; ppid: number }>, root: number, o: { under?: boolean; self?: ReadonlySet<number> } = {}): number[] {
  const all = [...(o.under ? [] : [root]), ...descendants(procs.values(), root)];
  return all.filter((pid) => pid > 1 && procs.get(pid)?.ppid !== 2 && !o.self?.has(pid));
}
