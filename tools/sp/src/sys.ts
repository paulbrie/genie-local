// What sp reads from the box and does to it. Everything is read from where it lives (/proc, tmux, systemd, Docker,
// the admin's database and files), never through the admin, so it all works with the admin down. Pure parts: core.ts.

import { execFile, execFileSync, spawn } from "node:child_process";
import { closeSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, statfsSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  attribute,
  cgroupOwner,
  cmdLine,
  cpuBusy,
  cpuShare,
  envValue,
  type Moment,
  type Owner,
  parseCoreTotals,
  parseCpuTotals,
  parseDockerSize,
  parseDu,
  parseHistory,
  parseJsonLines,
  parseLoadavg,
  parseMeminfo,
  parsePasswd,
  parseStat,
  parseSystemctlShow,
  parseUid,
  pgEnv,
  type Proc,
  type ProcStat,
  type Target,
} from "./core.ts";
import { pickZone, TZ_OPTION, validZone } from "./tz.ts";

/** The repo sp is part of (tools/sp/src/ → the root), where the admin, the projects and their history live. */
export const ROOT = process.env.SP_ROOT ?? path.resolve(import.meta.dirname, "../../..");
const HISTORY = process.env.SP_HISTORY ?? `${ROOT}/.stats-history/history.jsonl`;
const REVIEW_DIR = process.env.REVIEW_DIR ?? `${ROOT}/.review`;
const TOKENS_FILE = "/tmp/projects/terminal-tokens.json";
export const DEPLOY_LOG = "/tmp/projects/admin-deploy.log";
const ADMIN_CTL = "/usr/local/bin/admin-ctl";
/** The tag on a terminal's cockpit pane: the admin's terminals.ts uses the same one. */
export const COCKPIT_TAG = "@spiridus-cockpit";
export const COCKPIT_COLUMNS = 42;

// ── Running things ──────────────────────────────────────────────────────────

type Run = { ok: boolean; out: string; err: string };

/** A program (never a shell) with a timeout; what it printed either way. */
export function run(cmd: string, args: readonly string[], o: { timeout?: number; env?: NodeJS.ProcessEnv; input?: string } = {}): Promise<Run> {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: o.timeout ?? 10_000, maxBuffer: 32 * 1024 * 1024, env: o.env ?? process.env }, (err, out, errOut) =>
      resolve({ ok: !err, out: String(out), err: String(errOut || (err ? err.message : "")) }),
    );
    if (o.input !== undefined) child.stdin?.end(o.input);
  });
}

let sudoChecked: Promise<boolean> | null = null;
/** Whether sudo works here without a password (genie's does). */
export const canSudo = () => (sudoChecked ??= run("sudo", ["-n", "true"], { timeout: 3000 }).then((r) => r.ok));

const read = (path: string) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

// ── Processes ───────────────────────────────────────────────────────────────

/** The box now: CPU, load, memory and every process with its owner. */
export type Snapshot = {
  at: number;
  cores: number;
  /** Share of all the cores busy, 0–100. */
  cpu: number;
  /** Each core's, 0–100 (empty on the first reading). */
  perCore: number[];
  load: [number, number, number];
  mem: { total: number; available: number; swapTotal: number; swapFree: number };
  uptime: number;
  procs: Map<number, Proc>;
};

type Meta = { user: string; uid: number; cmd: string; cwd: string; cgroup: Owner | null; argv: string[] };

/** The size of a memory page, which /proc counts resident memory in. */
const PAGE = (() => {
  try {
    return Number(execFileSync("getconf", ["PAGESIZE"], { encoding: "utf8", timeout: 2000 })) || 4096;
  } catch {
    return 4096;
  }
})();

/** Reads /proc again and again: each reading's CPU is from the one before. */
export function createSampler() {
  let users = parsePasswd(read("/etc/passwd") ?? "");
  let prevCpu: { total: number; idle: number } | null = null;
  let prevCores: { total: number; idle: number }[] = [];
  let prevTicks = new Map<string, number>();
  let prevAt = 0;
  const meta = new Map<string, Meta>();

  const metaOf = (p: ProcStat): Meta => {
    const key = `${p.pid}:${p.startTicks}`;
    const known = meta.get(key);
    if (known) return known;
    const uid = parseUid(read(`/proc/${p.pid}/status`) ?? "");
    if (!users.has(uid) && uid >= 0) users = parsePasswd(read("/etc/passwd") ?? "");
    const rawCmd = read(`/proc/${p.pid}/cmdline`) ?? "";
    let cwd = "";
    try {
      cwd = readlinkSync(`/proc/${p.pid}/cwd`);
    } catch {
      // another user's: not ours to see
    }
    const m: Meta = {
      user: users.get(uid) ?? String(uid),
      uid,
      cmd: cmdLine(rawCmd, p.comm),
      cwd,
      cgroup: cgroupOwner(read(`/proc/${p.pid}/cgroup`) ?? ""),
      argv: rawCmd.split("\0").filter(Boolean),
    };
    meta.set(key, m);
    return m;
  };

  /** `panes`: each terminal pane's process, pid → the terminal's name. */
  function sample(panes: ReadonlyMap<number, string> = new Map()): Snapshot {
    const at = Date.now();
    const statText = read("/proc/stat") ?? "";
    const cpuNow = parseCpuTotals(statText);
    const coresNow = parseCoreTotals(statText);
    const stats: ProcStat[] = [];
    for (const name of readdirSync("/proc")) {
      const pid = Number(name);
      if (!Number.isInteger(pid)) continue;
      const s = read(`/proc/${pid}/stat`);
      const p = s && parseStat(pid, s);
      if (p) stats.push(p);
    }
    const ms = prevAt ? at - prevAt : 0;
    const ticks = new Map<string, number>();
    const base = new Map<number, ProcStat & Meta>();
    for (const p of stats) base.set(p.pid, { ...p, ...metaOf(p) });
    const owners = attribute(base, panes, new Map([...base].map(([pid, p]) => [pid, p.cgroup])));
    const procs = new Map<number, Proc>();
    for (const p of base.values()) {
      const key = `${p.pid}:${p.startTicks}`;
      ticks.set(key, p.ticks);
      procs.set(p.pid, {
        ...p,
        cpu: cpuShare(prevTicks.get(key), p.ticks, ms),
        rss: p.rssPages * PAGE,
        owner: owners.get(p.pid) ?? { kind: "user", name: p.user },
      });
    }
    // what's gone is forgotten
    for (const key of meta.keys()) if (!ticks.has(key)) meta.delete(key);
    const cpu = cpuNow ? cpuBusy(prevCpu, cpuNow) : 0;
    const perCore = prevCores.length === coresNow.length ? coresNow.map((c, i) => cpuBusy(prevCores[i], c)) : [];
    prevCpu = cpuNow;
    prevCores = coresNow;
    prevTicks = ticks;
    prevAt = at;
    return {
      at,
      cores: os.availableParallelism(),
      cpu,
      perCore,
      load: parseLoadavg(read("/proc/loadavg") ?? ""),
      mem: parseMeminfo(read("/proc/meminfo") ?? ""),
      uptime: os.uptime() * 1000,
      procs,
    };
  }

  return { sample, argvOf: (pid: number, start: number) => meta.get(`${pid}:${start}`)?.argv ?? [] };
}

export type Sampler = ReturnType<typeof createSampler>;

// ── Terminals (tmux) ────────────────────────────────────────────────────────

/** A tmux pane: the admin's terminals are the sessions "admin-<name>". */
export type Pane = { session: string; terminal: string; id: string; pid: number; main: boolean; cockpit: boolean; cwd: string; command: string };

const terminalName = (session: string) => (session.startsWith("admin-") ? session.slice("admin-".length) : `tmux ${session}`);

/** Every tmux pane on the default server (none without one). */
export async function panes(): Promise<Pane[]> {
  const r = await run("tmux", ["list-panes", "-a", "-F", `#{session_name}\t#{pane_id}\t#{pane_pid}\t#{pane_at_top}#{pane_at_left}\t#{${COCKPIT_TAG}}\t#{pane_current_path}\t#{pane_current_command}`], { timeout: 3000 });
  if (!r.ok) return [];
  return r.out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [session, id, pid, at, tag, cwd, command] = line.split("\t");
      return { session, terminal: terminalName(session), id, pid: Number(pid), main: at === "11", cockpit: tag === "1", cwd: cwd ?? "", command: command ?? "" };
    });
}

/** pid → terminal, for attribute(). */
export const paneRoots = (list: readonly Pane[]) => new Map(list.map((p) => [p.pid, p.terminal]));

// ── Time zones ──────────────────────────────────────────────────────────────

/**
 * The zone of the browser last attached to the terminal sp runs in (TZ_OPTION on its tmux session, which the admin's
 * pty bridge sets), as said: null outside tmux, with an admin that doesn't send it, or when nothing is set.
 */
export async function browserZone(env = process.env): Promise<string | null> {
  if (!env.TMUX || !env.TMUX_PANE) return null;
  const r = await run("tmux", ["display-message", "-p", "-t", env.TMUX_PANE, `#{${TZ_OPTION}}`], { timeout: 2000 });
  return r.ok ? r.out.trim() || null : null;
}

/** The server's own zone: /etc/timezone, else the zone /etc/localtime links to, else what Node was started in. */
export function serverZone(): string {
  const named = read("/etc/timezone")?.trim();
  if (validZone(named)) return named!;
  try {
    const linked = /zoneinfo\/(.+)$/.exec(readlinkSync("/etc/localtime"))?.[1];
    if (validZone(linked)) return linked!;
  } catch {
    // not a link
  }
  // (with TZ set, Node's own zone is that one, not the server's)
  return process.env.TZ ? "UTC" : Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * Keeps the zone sp shows times in: told (--tz, SP_TZ) or sent (TZ, LC_TZ) once, the browser's read again at most
 * every `everyMs`, so another browser attaching, or the zone set after sp started, is followed.
 */
export function createZoneKeeper(flag: string | null, env = process.env, everyMs = 15_000) {
  const server = serverZone();
  const told = { flag, spTz: env.SP_TZ, tz: env.TZ, lcTz: env.LC_TZ, server };
  let zone = pickZone(told);
  let at = 0;
  return {
    get: () => zone,
    server,
    /** Reads the browser's zone again if it's time; true when the zone changed. */
    async refresh(now = Date.now()): Promise<boolean> {
      if (now - at < everyMs) return false;
      at = now;
      const next = pickZone({ ...told, browser: await browserZone(env) });
      const changed = next.name !== zone.name || next.viewer !== zone.viewer;
      zone = next;
      return changed;
    },
  };
}

/** A terminal's own pane's text, the last `lines` of it with its scrollback. */
export async function capture(session: string, lines = 200): Promise<string> {
  const r = await run("tmux", ["capture-pane", "-p", "-J", "-S", `-${lines}`, "-t", `${session}:.{top-left}`], { timeout: 3000 });
  return r.ok ? r.out : "";
}

/**
 * Opens a terminal's cockpit at the right of its own pane, without the focus, or closes it (what the admin's
 * toggleCockpit does, for sp's Agents tab). Whether it's open after.
 */
export async function toggleCockpit(session: string, terminal: string, sp: string): Promise<boolean> {
  const open = (await panes()).find((p) => p.session === session && p.cockpit);
  if (open) {
    await run("tmux", ["kill-pane", "-t", open.id]);
    return false;
  }
  const r = await run("tmux", ["split-window", "-h", "-d", "-l", String(COCKPIT_COLUMNS), "-t", `${session}:.{top-left}`, "-P", "-F", "#{pane_id}", sp, "cockpit", terminal]);
  if (!r.ok) throw new Error(r.err.trim() || "tmux wouldn't split the pane");
  const id = r.out.trim();
  await run("tmux", ["set-option", "-p", "-t", id, COCKPIT_TAG, "1", ";", "set-option", "-p", "-t", id, "remain-on-exit", "off"]);
  return true;
}

// ── The admin's database (through psql: no driver to install, works with the admin down) ──

let pgEnvCache: Record<string, string> | null | undefined;
function dbEnv(): Record<string, string> | null {
  if (pgEnvCache !== undefined) return pgEnvCache;
  const url = process.env.DATABASE_URL ?? envValue(read(process.env.ADMIN_ENV_FILE ?? `${ROOT}/admin/.env.local`) ?? "", "DATABASE_URL");
  return (pgEnvCache = url ? pgEnv(url) : null);
}

/**
 * Rows of a query as JSON, `vars` given to psql as variables (`:'name'` in the SQL, quoted by psql). Empty when
 * there's no database to ask or it won't answer.
 */
export async function query<T>(sql: string, vars: Record<string, string> = {}): Promise<T[]> {
  const env = dbEnv();
  if (!env) return [];
  const args = ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", ...Object.entries(vars).flatMap(([k, v]) => ["-v", `${k}=${v}`]), "-f", "-"];
  const r = await run("psql", args, { timeout: 8000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env }, input: `select coalesce(json_agg(q), '[]') from (${sql}) q;\n` });
  if (!r.ok) return [];
  try {
    return JSON.parse(r.out.trim() || "[]") as T[];
  } catch {
    return [];
  }
}

/** A ticket an agent holds. */
export type Ticket = { id: number; title: string; status: string; assignee: string; claimed_until: string | null; assigned_at: string | null; project: string };

/** The tickets in progress with an agent on them (all, or one terminal's). */
export const tickets = (assignee?: string) =>
  query<Ticket>(
    `select t.id, t.title, t.status, t.assignee, t.claimed_until, t.assigned_at, p.slug as project
       from tasks t join projects p on p.id = t.project_id
      where t.assignee is not null and t.status <> 'done' ${assignee ? "and t.assignee = :'who'" : ""}
      order by t.status = 'in_progress' desc, t.updated_at desc`,
    assignee ? { who: assignee } : {},
  );

/** The ticket's latest "Delegated to …" line, or null. */
export async function delegation(taskId: number): Promise<string | null> {
  const rows = await query<{ body: string }>(
    `select body from task_comments where task_id = :'id' and body like 'Delegated to %' order by created_at desc limit 1`,
    { id: String(taskId) },
  );
  return rows[0]?.body ?? null;
}

// ── Files the admin keeps ───────────────────────────────────────────────────

/** A terminal's tokens over its session, as the admin counts them. */
export function tokensOf(session: string): number | null {
  try {
    const all = JSON.parse(read(TOKENS_FILE) ?? "{}") as Record<string, { counted?: { total?: number } }>;
    return all[session]?.counted?.total ?? null;
  } catch {
    return null;
  }
}

type ReviewResult = { at: string; project: string; repo: string; branch: string; verdict: string };

/** A project's latest push review, and one under way now (its hook's live file, while its process lives). */
export function reviewOf(project: string): { last: ReviewResult | null; live: { phase: string } | null } {
  let last: ReviewResult | null = null;
  try {
    const names = readdirSync(`${REVIEW_DIR}/results`).filter((n) => n.endsWith(".json")).sort().reverse().slice(0, 60);
    for (const n of names) {
      const r = JSON.parse(read(`${REVIEW_DIR}/results/${n}`) ?? "null") as ReviewResult | null;
      if (r?.project === project) {
        last = r;
        break;
      }
    }
  } catch {
    // no reviews here
  }
  let live: { phase: string } | null = null;
  try {
    for (const n of readdirSync(`${REVIEW_DIR}/live`)) {
      const l = JSON.parse(read(`${REVIEW_DIR}/live/${n}`) ?? "null") as { project?: string; phase?: string; pid?: number } | null;
      if (l?.project !== project || !l.pid) continue;
      try {
        process.kill(l.pid, 0);
        live = { phase: l.phase ?? "reviewing" };
      } catch {
        // its hook is gone
      }
    }
  } catch {
    // none under way
  }
  return { last, live };
}

/** The stats history, read once and then only what's been added since. */
export function createHistory(path = HISTORY) {
  let moments: Moment[] = [];
  let offset = 0;
  let rest = "";
  return function history(): Moment[] {
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      return moments;
    }
    if (size < offset) {
      moments = [];
      offset = 0;
      rest = "";
    }
    if (size === offset) return moments;
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(size - offset);
      readSync(fd, buf, 0, buf.length, offset);
      offset = size;
      const text = rest + buf.toString("utf8");
      const cut = text.lastIndexOf("\n");
      rest = text.slice(cut + 1);
      moments = moments.concat(parseHistory(text.slice(0, cut + 1)));
      const keep = Date.now() - 31 * 24 * 3600_000;
      if (moments[0] && moments[0].t < keep) moments = moments.filter((m) => m.t >= keep);
    } finally {
      closeSync(fd);
    }
    return moments;
  };
}

/**
 * The stats history's last minutes (the `spanMs` before now), read from its end only (a minute is a line of about
 * 400 bytes): what the Overview's graphs start from, so they aren't empty for the first minutes. Nothing when the
 * history is older than that (genie-stats stopped) or not there.
 */
export function recentHistory(spanMs: number, path = HISTORY, now = Date.now()): Moment[] {
  let fd: number | null = null;
  try {
    const size = statSync(path).size;
    const want = Math.min(size, Math.max(8192, Math.ceil(spanMs / 60_000) * 600 + 4096));
    fd = openSync(path, "r");
    const buf = Buffer.alloc(want);
    readSync(fd, buf, 0, want, size - want);
    const text = buf.toString("utf8");
    // the first line is cut unless it's the file's start
    const lines = want < size ? text.slice(text.indexOf("\n") + 1) : text;
    return parseHistory(lines).filter((m) => m.t > now - spanMs && m.t <= now + 60_000);
  } catch {
    return [];
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

// ── Services ────────────────────────────────────────────────────────────────

export type Service = { unit: string; description: string; active: string; sub: string; pid: number; memory: number; cpuNs: number; since: number };

const FIXED_UNITS = ["admin.service", "admin-dev.service", "nginx.service", "docker.service", "genie-stats.service", "code-server.service"];
let unitList: Promise<string[]> | null = null;

/** The units sp watches: the box's own, and each PostgreSQL cluster. */
const units = () =>
  (unitList ??= run("systemctl", ["list-units", "--type=service", "--all", "--plain", "--no-legend", "postgresql@*"], { timeout: 4000 }).then((r) => [
    ...FIXED_UNITS.slice(0, 3),
    ...r.out.split("\n").map((l) => l.trim().split(/\s+/)[0]).filter((u) => u?.endsWith(".service")),
    ...FIXED_UNITS.slice(3),
  ]));

export async function services(): Promise<Service[]> {
  const r = await run("systemctl", ["show", "--no-pager", "-p", "Id,Description,ActiveState,SubState,MainPID,MemoryCurrent,CPUUsageNSec,ActiveEnterTimestampMonotonic,LoadState", ...(await units())], { timeout: 5000 });
  const bootMono = Date.now() - os.uptime() * 1000;
  return parseSystemctlShow(r.out)
    .filter((u) => u.LoadState !== "not-found")
    .map((u) => ({
      unit: u.Id,
      description: u.Description ?? "",
      active: u.ActiveState ?? "?",
      sub: u.SubState ?? "",
      pid: Number(u.MainPID) || 0,
      memory: /^\d+$/.test(u.MemoryCurrent ?? "") ? Number(u.MemoryCurrent) : Number.NaN,
      cpuNs: /^\d+$/.test(u.CPUUsageNSec ?? "") ? Number(u.CPUUsageNSec) : Number.NaN,
      since: Number(u.ActiveEnterTimestampMonotonic) ? bootMono + Number(u.ActiveEnterTimestampMonotonic) / 1000 : 0,
    }));
}

// ── Docker ──────────────────────────────────────────────────────────────────

export type Container = { id: string; name: string; image: string; state: string; status: string; ports: string; cpu: number; mem: number };

let lastStats = new Map<string, { cpu: number; mem: number }>();
let statsRunning = false;

/** The containers, with the CPU and memory `docker stats` last said (it takes a couple of seconds: in the background). */
export async function containers(withStats: boolean): Promise<Container[]> {
  const r = await run("docker", ["ps", "-a", "--no-trunc", "--format", "{{json .}}"], { timeout: 6000 });
  if (withStats && !statsRunning) {
    statsRunning = true;
    void run("nice", ["-n", "10", "docker", "stats", "--no-stream", "--format", "{{json .}}"], { timeout: 20_000 }).then((s) => {
      statsRunning = false;
      if (!s.ok) return;
      lastStats = new Map(
        parseJsonLines<{ ID: string; CPUPerc: string; MemUsage: string }>(s.out).map((x) => [
          x.ID.slice(0, 12),
          { cpu: Number.parseFloat(x.CPUPerc) || 0, mem: parseDockerSize(x.MemUsage.split("/")[0] ?? "") },
        ]),
      );
    });
  }
  return parseJsonLines<{ ID: string; Names: string; Image: string; State: string; Status: string; Ports: string }>(r.out).map((c) => {
    const s = lastStats.get(c.ID.slice(0, 12));
    return { id: c.ID.slice(0, 12), name: c.Names, image: c.Image, state: c.State, status: c.Status, ports: c.Ports, cpu: s?.cpu ?? Number.NaN, mem: s?.mem ?? Number.NaN };
  });
}

/** `docker system df`: images, containers, volumes and the build cache, with what could be reclaimed. */
export async function dockerDf(): Promise<{ type: string; size: number; reclaimable: string; count: string }[]> {
  const r = await run("docker", ["system", "df", "--format", "{{json .}}"], { timeout: 20_000 });
  return parseJsonLines<{ Type: string; Size: string; Reclaimable: string; TotalCount: string }>(r.out).map((d) => ({
    type: d.Type,
    size: parseDockerSize(d.Size),
    reclaimable: d.Reclaimable,
    count: d.TotalCount,
  }));
}

// ── Disk ────────────────────────────────────────────────────────────────────

export type Mount = { path: string; device: string; type: string; size: number; used: number; free: number };

const REAL_FS = new Set(["ext2", "ext3", "ext4", "xfs", "btrfs", "zfs", "vfat", "f2fs", "ntfs", "ntfs3", "exfat", "jfs"]);

/** The mounted disks (no pseudo-filesystems, each device once). */
export function mounts(): Mount[] {
  const out: Mount[] = [];
  const seen = new Set<string>();
  for (const line of (read("/proc/mounts") ?? "").split("\n")) {
    const [device, path, type] = line.split(" ");
    if (!path || !REAL_FS.has(type) || seen.has(device) || path.startsWith("/snap/")) continue;
    seen.add(device);
    try {
      const s = statfsSync(path.replace(/\\040/g, " "));
      const size = s.blocks * s.bsize;
      const free = s.bavail * s.bsize;
      out.push({ path, device, type, size, used: size - s.bfree * s.bsize, free });
    } catch {
      // gone, or not ours
    }
  }
  return out;
}

const duCache = new Map<string, { at: number; entries: { path: string; bytes: number }[] }>();

/** What's in a folder by size, two minutes old at most (du at the lowest priority, as root when sudo lets it see all). */
export async function du(dir: string, fresh = false): Promise<{ path: string; bytes: number }[]> {
  const known = duCache.get(dir);
  if (known && !fresh && Date.now() - known.at < 120_000) return known.entries;
  const args = ["nice", "-n", "19", "ionice", "-c3", "du", "-x", "-d1", "-B1", "--", dir];
  const r = (await canSudo()) ? await run("sudo", ["-n", ...args], { timeout: 180_000 }) : await run(args[0], args.slice(1), { timeout: 180_000 });
  // du says what it couldn't read and fails, but what it could is still right
  const entries = parseDu(r.out, dir);
  duCache.set(dir, { at: Date.now(), entries });
  return entries;
}

// ── Logs ────────────────────────────────────────────────────────────────────

export type LogSource = { id: string; label: string; cmd: string; args: string[] };

export const unitLog = (unit: string): LogSource => ({ id: `unit:${unit}`, label: unit.replace(/\.service$/, ""), cmd: "journalctl", args: ["-u", unit, "-n", "400", "-f", "-o", "short-iso", "--no-pager"] });
export const fileLog = (path: string, label: string): LogSource => ({ id: `file:${path}`, label, cmd: "tail", args: ["-n", "400", "-F", path] });
export const containerLog = (c: { id: string; name: string }): LogSource => ({ id: `docker:${c.id}`, label: `docker ${c.name}`, cmd: "docker", args: ["logs", "-n", "400", "-f", "--timestamps", c.id] });

/** Follows a log: its lines as they come, `onLines` with each batch. Returns the stop. */
export function follow(src: LogSource, onLines: (lines: string[]) => void): () => void {
  const child = spawn(src.cmd, src.args, { stdio: ["ignore", "pipe", "pipe"] });
  let rest = "";
  const take = (chunk: Buffer) => {
    const text = rest + chunk.toString("utf8");
    const cut = text.lastIndexOf("\n");
    rest = text.slice(cut + 1);
    if (cut >= 0) onLines(text.slice(0, cut).split("\n"));
  };
  child.stdout.on("data", take);
  child.stderr.on("data", take);
  child.on("error", (e) => onLines([`(${src.cmd}: ${e.message})`]));
  return () => child.kill("SIGTERM");
}

// ── Acting ──────────────────────────────────────────────────────────────────

// Processes are acted on as targets (a pid and when it started), checked again just before each signal: one that's
// gone since it was picked, its pid now someone else's, is left alone (as root too, through sudo).
export type Action =
  | { kind: "signal"; targets: Target[]; signal: "SIGTERM" | "SIGKILL" | "SIGSTOP" | "SIGCONT" }
  /** SIGTERM, then SIGKILL for what's still the same process 3 s later. */
  | { kind: "terminate"; targets: Target[] }
  | { kind: "nice"; targets: Target[]; nice: number }
  | { kind: "unit"; unit: string; verb: "restart" | "stop" | "start" }
  | { kind: "deploy"; migrate: boolean }
  | { kind: "container"; id: string; verb: "restart" | "stop" | "start" }
  | { kind: "cockpit"; session: string; terminal: string };

const own = (pid: number) => {
  try {
    return statSync(`/proc/${pid}`).uid === process.getuid?.();
  } catch {
    return false;
  }
};

/** Whether a target is still the process it was: there, and started when it did. */
export function sameProcess(t: Target): boolean {
  const s = read(`/proc/${t.pid}/stat`);
  const p = s ? parseStat(t.pid, s) : null;
  return !!p && p.startTicks === t.start;
}

async function signal(targets: readonly Target[], sig: NodeJS.Signals): Promise<{ done: number; failed: string[] }> {
  let done = 0;
  const failed: string[] = [];
  const others: number[] = [];
  for (const { pid } of targets.filter(sameProcess)) {
    if (!own(pid)) {
      others.push(pid);
      continue;
    }
    try {
      process.kill(pid, sig);
      done++;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") failed.push(`${pid}: ${(e as Error).message}`);
    }
  }
  if (others.length) {
    const r = await run("sudo", ["-n", "kill", `-${sig.replace(/^SIG/, "")}`, ...others.map(String)]);
    if (r.ok) done += others.length;
    else failed.push(r.err.trim().split("\n")[0] || "sudo kill failed");
  }
  return { done, failed };
}

/** Does it; says what happened, in a line. */
export async function act(a: Action, sp = `${ROOT}/tools/sp/bin/sp`): Promise<string> {
  switch (a.kind) {
    case "signal": {
      const r = await signal(a.targets, a.signal);
      const verb = { SIGTERM: "Asked to stop", SIGKILL: "Killed", SIGSTOP: "Paused", SIGCONT: "Resumed" }[a.signal];
      return r.failed.length ? `${verb} ${r.done}; ${r.failed[0]}` : `${verb} ${r.done} process${r.done === 1 ? "" : "es"}.`;
    }
    case "terminate": {
      const live = a.targets.filter(sameProcess);
      const gone = a.targets.length - live.length;
      if (!live.length) return `Nothing to stop: ${gone === 1 ? "it had" : "they had all"} gone already.`;
      const first = await signal(live, "SIGTERM");
      await new Promise((res) => setTimeout(res, 3000));
      const left = live.filter(sameProcess);
      if (left.length) await signal(left, "SIGKILL");
      const more = [left.length ? `killed ${left.length} that held on` : "", gone ? `${gone} had gone already` : ""].filter(Boolean).join(", ");
      return `Stopped ${live.length - left.length} of ${live.length} at once${more ? `, ${more}` : ""}.${first.failed[0] ? ` ${first.failed[0]}` : ""}`;
    }
    case "nice": {
      // Raising one's own processes' nice needs nothing; lowering it, or someone else's, needs root.
      const mine: number[] = [];
      const rest: number[] = [];
      for (const { pid } of a.targets.filter(sameProcess)) {
        if (a.nice > 0 && own(pid)) mine.push(pid);
        else rest.push(pid);
      }
      let done = 0;
      for (const pid of mine) {
        try {
          os.setPriority(pid, a.nice);
          done++;
        } catch {
          rest.push(pid);
        }
      }
      if (rest.length) {
        const r = await run("sudo", ["-n", "renice", "-n", String(a.nice), "-p", ...rest.map(String)]);
        if (!r.ok) return `Set ${done} to nice ${a.nice}; the rest need root: ${r.err.trim().split("\n")[0]}`;
        done += rest.length;
      }
      return `Set ${done} process${done === 1 ? "" : "es"} to nice ${a.nice}.`;
    }
    case "unit": {
      const r = await run("sudo", ["-n", "systemctl", a.verb, a.unit], { timeout: 90_000 });
      return r.ok ? `${a.unit}: ${a.verb} done.` : `${a.unit}: ${r.err.trim().split("\n")[0]}`;
    }
    case "deploy": {
      const r = await run("sudo", ["-n", ADMIN_CTL, "deploy", ...(a.migrate ? ["--migrate"] : [])], { timeout: 30_000 });
      return r.ok ? `Deploy started${a.migrate ? " (with migrations)" : ""}: its log is on the Logs tab.` : `Deploy: ${r.err.trim().split("\n")[0]}`;
    }
    case "container": {
      const r = await run("docker", [a.verb, a.id], { timeout: 60_000 });
      return r.ok ? `Container ${a.id}: ${a.verb} done.` : `Container ${a.id}: ${r.err.trim().split("\n")[0]}`;
    }
    case "cockpit": {
      const open = await toggleCockpit(a.session, a.terminal, sp);
      return open ? `${a.terminal}'s cockpit is open at the right of its terminal.` : `${a.terminal}'s cockpit is closed.`;
    }
  }
}
