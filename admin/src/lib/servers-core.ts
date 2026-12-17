// A project's work servers (the Servers tab; src/lib/servers.ts reads them): pure and tested. The configuration
// (/opt/project/.machines/<project>.json, outside git), the ssh command, the program sent to a server, and what its
// answer says, made into plain words: free / working / unreachable, what runs and since when, its progress and time
// left only where its log says them, who started it and for which ticket, recent jobs and how they ended. The
// server-side command is tools/servers (its README); its remote.py writes the answers read here. Nothing from a
// server is trusted: every field is checked and bounded, log lines are stripped of control characters and
// redacted, and nothing is ever rendered as HTML.

import { z } from "zod";

import { redactTerminal } from "@/lib/claude-comms-parse";

export { span } from "@/lib/servers-words";

// ── configuration ───────────────────────────────────────────────────────────

export type ServerConf = { name: string; host: string; user: string; key: string | null; port: number; note: string };

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const HOSTNAME_RE = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const IPV6_RE = /^[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}$/;
const USER_RE = /^[a-z_][a-z0-9_.-]{0,31}$/;
const KEY_RE = /^(?:~\/|\/)[A-Za-z0-9._/@+-]{1,255}$/;
const NOTE_RE = /^[^\x00-\x1f\x7f]{0,120}$/;
export const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const JOB_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/;

/** A host ssh can't take as an option or a command: an IPv4 or IPv6 address, or a host name. */
export function validHost(host: string): boolean {
  return IPV4_RE.test(host) || (HOSTNAME_RE.test(host) && !/^[\d.]+$/.test(host)) || IPV6_RE.test(host);
}

/** A project's servers from its configuration file's JSON (the same rules as tools/servers), or why not. */
export function parseServersConfig(raw: unknown): { servers: ServerConf[] } | { error: string } {
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as { servers?: unknown }).servers))
    return { error: 'needs a "servers" list' };
  const r = raw as { ssh?: unknown; servers: unknown[] };
  const base = (r.ssh ?? {}) as Record<string, unknown>;
  if (typeof base !== "object" || Array.isArray(base)) return { error: '"ssh" must be an object' };
  const servers: ServerConf[] = [];
  const names = new Set<string>();
  for (const [i, item] of r.servers.slice(0, 64).entries()) {
    const at = `servers[${i}]`;
    if (!item || typeof item !== "object") return { error: `${at} must be an object` };
    const s = item as Record<string, unknown>;
    const { name, host } = s;
    if (typeof name !== "string" || !NAME_RE.test(name)) return { error: `${at}: bad name` };
    if (names.has(name)) return { error: `${at}: the name ${name} is used twice` };
    names.add(name);
    if (typeof host !== "string" || !validHost(host)) return { error: `${at}: bad host` };
    const user = s.user ?? base.user ?? "genie";
    const key = s.key ?? base.key ?? null;
    const port = s.port ?? base.port ?? 22;
    const note = s.note ?? "";
    if (typeof user !== "string" || !USER_RE.test(user)) return { error: `${at}: bad user` };
    if (key !== null && (typeof key !== "string" || !KEY_RE.test(key) || key.split("/").includes("..")))
      return { error: `${at}: key must be a path (~/… or /…)` };
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) return { error: `${at}: bad port` };
    if (typeof note !== "string" || !NOTE_RE.test(note)) return { error: `${at}: note must be one short line` };
    servers.push({ name, host, user, key: key as string | null, port, note });
  }
  if (!servers.length) return { error: "no servers" };
  return { servers };
}

/** The ssh command for one server: options, then `--`, the host, and the one fixed remote command. */
export function sshArgs(s: ServerConf, home: string, connectTimeout = 4): string[] {
  const argv = ["-T", "-o", "BatchMode=yes", "-o", `ConnectTimeout=${connectTimeout}`, "-o", "ServerAliveInterval=5"];
  argv.push("-o", "ServerAliveCountMax=1", "-o", "LogLevel=ERROR");
  if (s.key) argv.push("-i", s.key.startsWith("~/") ? `${home.replace(/\/$/, "")}/${s.key.slice(2)}` : s.key, "-o", "IdentitiesOnly=yes");
  argv.push("-p", String(s.port), "-l", s.user, "--", s.host, "python3 -I -");
  return argv;
}

/**
 * remote.py with its request appended as a Python string literal: the request's JSON, JSON-encoded again (as
 * tools/servers does), which Python reads as the same text. ASCII only: every quote, backslash and line break escaped.
 */
export function remoteProgram(source: string, request: Record<string, unknown>): string {
  const literal = JSON.stringify(JSON.stringify(request)).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `${source}\n\nmain(${literal})\n`;
}

/** Why ssh brought no answer, in a few plain words (never its own text: nothing from there is shown as it came). */
export function sshFailure(stderr: string, code: number | null, timedOut: boolean, seconds: number): string {
  if (timedOut) return `no answer in ${seconds} s`;
  if (/Connection timed out|Operation timed out|timed out during banner/i.test(stderr)) return "no answer (timed out)";
  if (/Connection refused/i.test(stderr)) return "refused the connection";
  if (/No route to host|Network is unreachable/i.test(stderr)) return "no route to it";
  if (/Could not resolve hostname|Name or service not known/i.test(stderr)) return "unknown host name";
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(stderr)) return "its host key isn't the one known here";
  if (/Permission denied/i.test(stderr)) return "refused our key";
  if (/python3: (?:command )?not found|No such file or directory/i.test(stderr)) return "has no python3";
  if (/Connection (?:closed|reset)/i.test(stderr)) return "closed the connection";
  return code === null ? "ssh failed" : `ssh failed (exit ${code})`;
}

// ── a server's answer ───────────────────────────────────────────────────────

const str = (max: number) => z.string().max(max * 4).transform((s) => s.slice(0, max));
const nonNeg = z.number().finite().nonnegative();
const logView = z
  .object({ size: nonNeg, mtime: nonNeg, from: nonNeg.nullish(), head: str(8192).nullish(), tail: str(32768).nullish() })
  .nullish();
const agentRec = z
  .object({
    name: str(64),
    session: z.string().regex(/^\$\d{1,9}$/).nullish().catch(null),
    created: z.number().int().nonnegative().nullish().catch(null),
    kind: z.enum(["claude", "codex", "shell"]).nullish().catch(null),
    model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,63}$/).nullish().catch(null),
  })
  .nullish()
  .catch(null);
const jobRec = z.object({
  id: z.string().regex(JOB_ID_RE),
  what: str(200).nullish().catch(null),
  ticket: z.number().int().positive().lt(1e9).nullish().catch(null),
  project: z.string().regex(SLUG_RE).nullish().catch(null),
  agent: agentRec,
  folder: str(512).nullish().catch(null),
  command: z.array(str(512)).max(256).transform((a) => a.slice(0, 64)).nullish().catch(null),
  log: str(512).nullish().catch(null),
  started: nonNeg,
  pid: z.number().int().nullish().catch(null),
});
const jobEntry = z.object({
  job: jobRec,
  state: z.enum(["running", "ended", "lost"]),
  exit: z
    .object({ code: z.number().int().nullish(), signal: z.number().int().nullish(), error: str(300).nullish(), ended: nonNeg.nullish() })
    .nullish()
    .catch(null),
  stop: z.object({ by: str(64).nullish().catch(null), at: nonNeg.nullish().catch(null), kill: z.boolean().nullish().catch(null) }).nullish().catch(null),
  log: logView.catch(null),
  last: z.array(str(500)).max(20).nullish().catch(null),
  procs: z.number().int().nonnegative().nullish().catch(null),
  cpuTicks: nonNeg.nullish().catch(null),
  rss: nonNeg.nullish().catch(null),
});
const foundEntry = z.object({
  pid: z.number().int().positive(),
  user: str(32).nullish().catch(null),
  argv: z.array(str(512)).max(64),
  top: z.array(str(512)).max(64).nullish().catch(null),
  cwd: str(512).nullish().catch(null),
  started: nonNeg,
  cpuTicks: nonNeg.nullish().catch(null),
  rss: nonNeg.nullish().catch(null),
  procs: z.number().int().nonnegative().nullish().catch(null),
  via: str(100).nullish().catch(null),
  logPath: str(512).nullish().catch(null),
  log: logView.catch(null),
});
const probeTop = z.object({
  v: z.literal(1),
  now: nonNeg,
  host: str(64).catch(""),
  cores: z.number().int().positive().max(4096),
  uptime: nonNeg.catch(0),
  load: z.array(nonNeg).max(3).catch([]),
  cpu: z.number().finite().min(0).max(100).nullable().catch(null),
  windowTicks: nonNeg.catch(0),
  mem: z.object({ total: nonNeg, available: nonNeg }),
  disks: z.array(z.object({ path: str(256), total: nonNeg, free: nonNeg })).max(8),
  jobs: z.array(z.unknown()).max(200),
  found: z.array(z.unknown()).max(64),
});

export type JobEntry = z.infer<typeof jobEntry>;
export type FoundEntry = z.infer<typeof foundEntry>;
export type Probe = Omit<z.infer<typeof probeTop>, "jobs" | "found"> & { jobs: JobEntry[]; found: FoundEntry[]; dropped: number };

/** A probe's answer (its last line of stdout), checked: null when it isn't one; entries that don't read are dropped. */
export function parseProbe(stdout: string): Probe | null {
  const line = stdout.trimEnd().split("\n").at(-1) ?? "";
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  const top = probeTop.safeParse(raw);
  if (!top.success) return null;
  let dropped = 0;
  const jobs: JobEntry[] = [];
  for (const j of top.data.jobs) {
    const p = jobEntry.safeParse(j);
    if (p.success) jobs.push(p.data);
    else dropped++;
  }
  const found: FoundEntry[] = [];
  for (const f of top.data.found) {
    const p = foundEntry.safeParse(f);
    if (p.success) found.push(p.data);
    else dropped++;
  }
  return { ...top.data, jobs, found, dropped };
}

// ── log lines ───────────────────────────────────────────────────────────────

/** A log line made safe to show: escapes and control characters out, a JSON log's message for its JSON, redacted, capped. */
export function cleanLine(line: string, max = 300): string {
  let s = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  s = s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").replace(/\t/g, "  ");
  if (s.startsWith("{") && s.includes('"msg"')) {
    try {
      const o = JSON.parse(s) as { msg?: unknown; level?: unknown };
      if (typeof o.msg === "string") s = `${typeof o.level === "string" && o.level !== "info" ? `${o.level}: ` : ""}${o.msg}`;
    } catch {
      /* as it is */
    }
  }
  s = redactTerminal(s).trimEnd();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** A log's last `n` lines that say something, cleaned (a head that the tail doesn't reach is joined to it). */
export function lastLines(text: string, n: number): string[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n").filter((l) => l.trim());
  return lines.slice(-n).map((l) => cleanLine(l));
}

type LogView = { from?: number | null; head?: string | null; tail?: string | null };

/** A log as read: its tail (whole when it starts at 0), and with a head before a tail that starts further on, the two
 *  joined, the tail's first line (cut) dropped. */
function logText(log: LogView | null | undefined): { head: string; tail: string; all: string } {
  const head = log?.head ?? "";
  const tail = log?.tail ?? "";
  if (!head || !log?.from) return { head: head || tail.slice(0, 4096), tail: tail || head, all: tail || head };
  return { head, tail, all: `${head}\n${tail.slice(tail.indexOf("\n") + 1)}` };
}

// ── what a command is, in plain words ──────────────────────────────────────

export type JobKind = "train" | "final" | "duel" | "clone" | "other";

function flagOf(argv: string[], name: string): string | null {
  for (const [i, a] of argv.entries()) {
    if (a === name) return argv[i + 1] ?? null;
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
  }
  return null;
}

/** "runs/g-s1.json" → "g-s1"; "file:runs/G.2-save.json" → "G.2-save"; "script:phalanx" → "the Phalanx". */
function sideName(spec: string | null): string | null {
  if (!spec) return null;
  const script = /^script:([a-z-]+)$/i.exec(spec);
  if (script) return `the ${script[1][0].toUpperCase()}${script[1].slice(1)}`;
  if (/^ai(?::(\w+))?$/i.test(spec)) return `Armata's AI${spec.includes(":") ? ` (${spec.split(":")[1]})` : ""}`;
  const base = spec.replace(/^(?:file|save):/, "").split("/").at(-1) ?? spec;
  return base.replace(/\.json$/, "").slice(0, 40) || null;
}

/** What a command does, in a few words, from its arguments (armata's lite scripts by name; anything else shortened). */
export function describeCommand(argv: string[]): { kind: JobKind; what: string } {
  const line = argv.join(" ");
  const out = sideName(flagOf(argv, "--out"));
  const from = sideName(flagOf(argv, "--from"));
  if (/scripts\/lite-train\b|\blite:train\b/.test(line)) return { kind: "train", what: out ? `Training run ${out}` : "A training run" };
  if (/scripts\/lite-final\b|\blite:final\b/.test(line))
    return { kind: "final", what: from ? `Final check of ${from}'s finalists` : "A final check of a run's finalists" };
  if (/scripts\/lite-duel\b|\blite:duel\b/.test(line)) {
    const west = sideName(flagOf(argv, "--west"));
    const east = sideName(flagOf(argv, "--east"));
    const army = flagOf(argv, "--army");
    return { kind: "duel", what: `Test battles${west && east ? `: ${west} against ${east}` : ""}${army ? `, as ${army}` : ""}` };
  }
  if (/scripts\/lite-clone\b|\blite:clone\b/.test(line)) return { kind: "clone", what: out ? `Cloning a doctrine into ${out}` : "Cloning a doctrine" };
  return { kind: "other", what: shortCommand(argv) };
}

/** A command as one short line: the program's name, not its path, and the first arguments. */
export function shortCommand(argv: string[], max = 90): string {
  const [exe = "", ...rest] = argv;
  const s = cleanLine([exe.split("/").at(-1) ?? exe, ...rest].join(" "), max);
  return s || "a command";
}

// ── progress ────────────────────────────────────────────────────────────────

export type Progress = {
  /** what's done and of how many (total null: open-ended, as a training run until stopped) */
  done: number;
  total: number | null;
  unit: string;
  /** in words: "27 of 81 battles", "generation 304 (runs until stopped)" */
  text: string;
  /** the latest result the log gives, in words ("last test: won 67 of 100 · best 80 of 100 at generation 205") */
  score: string | null;
  /** seconds left, only where the log's own pace gives it */
  etaSeconds: number | null;
  /** seconds a step takes, as the log tells (between two progress lines): what counts as gone quiet */
  stepSeconds: number | null;
};

const FINAL_DONE = /^Map (\d+) done \((\d+)\/(\d+) battles\)\s*$/;
const FINAL_PLAN = /^(\d+) battles across (\d+) maps/;
const TRAIN_HEAD = /: generation (\d+), hidden .*; (\d+|until stopped) generations → /;
const TRAIN_GEN = /^gen (\d+): won (\d+)\/(\d+).*; (\d+) s\s*$/;
const TRAIN_BEST = /, best (\d+)\/(\d+) at (\d+)/;
const DUEL_ONE = /^\d+: West (?:won|lost|drew|\w+) \d+[–-]\d+/;
const GENERIC = /^progress:?\s+(\d+)\s*\/\s*(\d+)(?:\s+([A-Za-z][\w -]{0,30}?))?\s*$/i;
/** a training run with this many generations or more runs until stopped, in practice (the lab passes 100000) */
const OPEN_ENDED = 10_000;

const plural = (n: number, unit: string) => (n === 1 ? unit.replace(/s$/, "") : unit);

/**
 * How far a job is, only from what its log says: lite:final's "Map 3001 done (27/81 battles)", lite:train's
 * "gen N: …; S s" lines against its first line's start and generations, lite:duel's battle lines against its
 * --maps, and any "progress 3/10 maps" line. Time left from the log's own pace, never guessed. Null: the log
 * doesn't tell.
 */
export function progressOf(log: LogView | null | undefined, argv: string[], startedAt: number, now: number): Progress | null {
  const { head, all } = logText(log);
  const lines = all.replace(/\r\n?/g, "\n").split("\n");
  const elapsed = Math.max(0, now - startedAt);
  const paced = (done: number, total: number | null) => (total !== null && done > 0 && total > done && elapsed > 0 ? Math.round((elapsed / done) * (total - done)) : null);

  // a generic "progress a/b unit" wins: a script that prints it means it
  for (let i = lines.length - 1; i >= 0; i--) {
    const g = GENERIC.exec(lines[i].trim());
    if (!g) continue;
    const [done, total] = [Number(g[1]), Number(g[2])];
    if (total <= 0 || done > total) break;
    const unit = (g[3] ?? "steps").trim().slice(0, 30);
    return { done, total, unit, text: `${done} of ${total} ${plural(total, unit)}`, score: null, etaSeconds: paced(done, total), stepSeconds: done > 0 ? Math.round(elapsed / done) : null };
  }

  // lite:final: maps one after the other, each a block of battles
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = FINAL_DONE.exec(lines[i]);
    if (!m) continue;
    const [done, total] = [Number(m[2]), Number(m[3])];
    if (total <= 0 || done > total) break;
    const maps = lines.filter((l) => FINAL_DONE.test(l)).length;
    return { done, total, unit: "battles", text: `${done} of ${total} battles`, score: null, etaSeconds: paced(done, total), stepSeconds: maps > 0 ? Math.round(elapsed / maps) : null };
  }
  const plan = lines.map((l) => FINAL_PLAN.exec(l)).find(Boolean);
  if (plan) return { done: 0, total: Number(plan[1]), unit: "battles", text: `0 of ${plan[1]} battles (starting)`, score: null, etaSeconds: null, stepSeconds: null };

  // lite:train: a generation at a time, its line ending in its seconds
  const gens = lines.map((l) => TRAIN_GEN.exec(l)).filter((m): m is RegExpExecArray => !!m);
  const headM = TRAIN_HEAD.exec(head.split("\n").find((l) => TRAIN_HEAD.test(l)) ?? "");
  if (gens.length || headM) {
    const start = headM ? Number(headM[1]) : null;
    const asked = headM && headM[2] !== "until stopped" ? Number(headM[2]) : null;
    const total = asked !== null && asked < OPEN_ENDED ? asked : null;
    const last = gens.at(-1);
    const gen = last ? Number(last[1]) : start ?? 0;
    const done = start !== null ? Math.max(0, gen - start) : gens.length;
    const recent = gens.slice(-5).map((m) => Number(m[4]));
    const step = recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : null;
    const best = last ? TRAIN_BEST.exec(last[0]) : null;
    const score = last ? `last test: won ${last[2]} of ${last[3]}${best ? ` · best ${best[1]} of ${best[2]} at generation ${best[3]}` : ""}` : null;
    const text = total !== null ? `generation ${gen} · ${done} of ${total} ${plural(total, "generations")}` : `generation ${gen} (runs until stopped)`;
    return {
      done,
      total,
      unit: "generations",
      text,
      score,
      etaSeconds: total !== null && step !== null && total > done ? Math.round(step * (total - done)) : null,
      stepSeconds: step !== null ? Math.round(step) : null,
    };
  }

  // lite:duel: a line a battle (today all printed at the end, so nothing while it plays), of as many as --maps lists
  const battles = lines.filter((l) => DUEL_ONE.test(l)).length;
  const maps = flagOf(argv, "--maps");
  const total = maps ? maps.split(",").filter(Boolean).length : null;
  if (battles > 0) {
    const t = total !== null && total >= battles ? total : null;
    return { done: battles, total: t, unit: "battles", text: t !== null ? `${battles} of ${t} battles` : `${battles} ${plural(battles, "battles")} played`, score: null, etaSeconds: paced(battles, t), stepSeconds: null };
  }
  return null;
}

/** How a job ended, in words, from its log's last lines (lite:train's pause or stop, lite:duel's result), or null. */
export function outcomeOf(lines: string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    const paused = /^paused at generation (\d+)/.exec(l);
    if (paused) return `paused at generation ${paused[1]}`;
    const stopped = /^training stopped: (.*)$/.exec(l);
    if (stopped) return `training stopped: ${stopped[1].slice(0, 200)}`;
    const duel = /^West won (\d+) of (\d+)/.exec(l);
    if (duel) return `won ${duel[1]} of ${duel[2]} battles`;
    const saved = /^Saved generation (\d+) to/.exec(l);
    if (saved) return `kept generation ${saved[1]}`;
  }
  return null;
}

// ── a server, for the page ──────────────────────────────────────────────────

/** Gone quiet: running, its log silent for longer than this (at least 20 minutes, or three of its steps). */
export function quietAfterSeconds(progress: Progress | null): number {
  return Math.max(20 * 60, 3 * (progress?.stepSeconds ?? 0));
}

/** A disk that stands out: 90 % used or more, or under 5 GB left. */
export function diskFull(total: number, free: number): boolean {
  return total > 0 && (free / total <= 0.1 || free < 5 * 1024 ** 3);
}

export type AgentRef = { name: string; session: string | null; created: number | null; kind: "claude" | "codex" | "shell" | null; model: string | null };

export type JobView = {
  /** the job's id on the server; null for work found running without the command */
  id: string | null;
  found: boolean;
  what: string;
  /** the command, shortened */
  command: string | null;
  state: "running" | "ok" | "failed" | "stopped" | "lost";
  /** how it ended, in words ("exit 1", "paused at generation 304", "stopped by Ramona") */
  outcome: string | null;
  startedAt: number;
  endedAt: number | null;
  agent: AgentRef | null;
  ticket: number | null;
  project: string | null;
  progress: Progress | null;
  /** its log has said nothing for this long (seconds), past what's usual for it */
  quietFor: number | null;
  lines: string[];
  logPath: string | null;
  logAt: number | null;
  /** its share of the server's CPU while it was looked at (0–100), and its memory */
  cpu: number | null;
  rss: number | null;
  /** how found work was started (systemd unit, tmux, detached, ssh) and whose it is */
  via: string | null;
  user: string | null;
  folder: string | null;
};

export type ServerState = "free" | "working" | "unreachable" | "asking";

export type ServerView = {
  name: string;
  host: string;
  note: string;
  state: ServerState;
  /** the answer shown is the last one: this round's hasn't come yet */
  late: boolean;
  /** when the figures shown were read, and when the server last answered at all (ms) */
  readAt: number | null;
  lastSeen: number | null;
  error: string | null;
  cpu: number | null;
  cores: number | null;
  mem: { used: number; total: number } | null;
  disk: { used: number; total: number; full: boolean } | null;
  jobs: JobView[];
  recent: JobView[];
};

const ms = (s: number) => Math.round(s * 1000);

function shareOf(ticks: number | null | undefined, window: number): number | null {
  return ticks != null && window > 0 ? Math.min(100, Math.round((ticks / window) * 1000) / 10) : null;
}

function agentOf(a: JobEntry["job"]["agent"]): AgentRef | null {
  if (!a?.name) return null;
  return { name: cleanLine(a.name, 64), session: a.session ?? null, created: a.created ?? null, kind: a.kind ?? null, model: a.model ?? null };
}

/** A recorded job as the page shows it. */
export function recordedJob(e: JobEntry, probe: Pick<Probe, "now" | "windowTicks">): JobView {
  const j = e.job;
  const argv = j.command ?? [];
  const startedAt = j.started;
  const running = e.state === "running";
  const log = running ? logText(e.log) : null;
  const progress = running ? progressOf(e.log, argv, startedAt, probe.now) : null;
  const silent = running && e.log?.mtime ? probe.now - e.log.mtime : null;
  const lines = running && log ? lastLines(log.tail, 6) : (e.last ?? []).map((l) => cleanLine(l));
  let state: JobView["state"] = "running";
  let outcome: string | null = null;
  if (e.state === "lost") {
    state = "lost";
    outcome = "ended without a word (its server restarted, or its keeper was killed)";
  } else if (e.state === "ended") {
    const x = e.exit;
    const said = outcomeOf(lines);
    if (e.stop || x?.signal) {
      state = "stopped";
      outcome = [e.stop?.by ? `stopped by ${cleanLine(e.stop.by, 64)}` : x?.signal ? `ended by signal ${x.signal}` : "stopped", said].filter(Boolean).join(" · ");
    } else if (x?.code === 0) {
      state = "ok";
      outcome = said;
    } else {
      state = "failed";
      outcome = [x?.error ? cleanLine(x.error, 200) : `exit ${x?.code ?? "?"}`, said].filter(Boolean).join(" · ");
    }
  }
  return {
    id: j.id,
    found: false,
    what: j.what ? cleanLine(j.what, 200) : describeCommand(argv).what,
    command: argv.length ? shortCommand(argv, 200) : null,
    state,
    outcome,
    startedAt: ms(startedAt),
    endedAt: e.exit?.ended ? ms(e.exit.ended) : null,
    agent: agentOf(j.agent),
    ticket: j.ticket ?? null,
    project: j.project ?? null,
    progress,
    quietFor: silent !== null && silent > quietAfterSeconds(progress) ? Math.round(silent) : null,
    lines,
    logPath: j.log ?? null,
    logAt: e.log?.mtime ? ms(e.log.mtime) : null,
    cpu: running ? shareOf(e.cpuTicks, probe.windowTicks) : null,
    rss: running ? (e.rss ?? null) : null,
    via: null,
    user: null,
    folder: j.folder ?? null,
  };
}

/** Work found running that no record covers: agent unknown. */
export function foundJob(f: FoundEntry, probe: Pick<Probe, "now" | "windowTicks">): JobView {
  const argv = f.argv;
  const log = f.log ? logText(f.log) : null;
  const progress = f.log ? progressOf(f.log, argv, f.started, probe.now) : null;
  const silent = f.log?.mtime ? probe.now - f.log.mtime : null;
  return {
    id: null,
    found: true,
    what: describeCommand(argv).what,
    command: shortCommand(argv, 200),
    state: "running",
    outcome: null,
    startedAt: ms(f.started),
    endedAt: null,
    agent: null,
    ticket: null,
    project: null,
    progress,
    quietFor: silent !== null && silent > quietAfterSeconds(progress) ? Math.round(silent) : null,
    lines: log ? lastLines(log.tail, 6) : [],
    logPath: f.logPath ?? null,
    logAt: f.log?.mtime ? ms(f.log.mtime) : null,
    cpu: shareOf(f.cpuTicks, probe.windowTicks),
    rss: f.rss ?? null,
    via: f.via ? cleanLine(f.via, 100) : null,
    user: f.user ? cleanLine(f.user, 32) : null,
    folder: f.cwd ?? null,
  };
}

/**
 * What a server is doing, for the page, from its last answer and how the last attempt went (`error`: it failed;
 * `pending`: this round's answer hasn't come). Unreachable once an attempt failed, the figures and jobs of its
 * last answer still shown, marked late; asking while there's been no answer nor failure yet.
 */
export function serverView(
  conf: Pick<ServerConf, "name" | "host" | "note">,
  r: { probe: Probe | null; readAt: number | null; error: string | null; lastSeen: number | null; pending: boolean },
): ServerView {
  const base = { name: conf.name, host: conf.host, note: conf.note, readAt: r.readAt, lastSeen: r.lastSeen, error: r.error };
  if (!r.probe) {
    return { ...base, state: r.error ? "unreachable" : "asking", late: false, cpu: null, cores: null, mem: null, disk: null, jobs: [], recent: [] };
  }
  const p = r.probe;
  const jobs = [
    ...p.jobs.filter((e) => e.state === "running").map((e) => recordedJob(e, p)),
    ...p.found.map((f) => foundJob(f, p)),
  ];
  const recent = p.jobs
    .filter((e) => e.state !== "running")
    .map((e) => recordedJob(e, p))
    .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))
    .slice(0, 8);
  const disk = p.disks[0];
  // (no answer last time, after an earlier one: unreachable, the figures shown are the last ones read)
  const state: ServerState = r.error ? "unreachable" : jobs.length ? "working" : "free";
  return {
    ...base,
    state,
    late: r.pending || !!r.error,
    cpu: p.cpu,
    cores: p.cores,
    mem: { used: Math.max(0, p.mem.total - p.mem.available), total: p.mem.total },
    disk: disk ? { used: Math.max(0, disk.total - disk.free), total: disk.total, full: diskFull(disk.total, disk.free) } : null,
    jobs,
    recent,
  };
}

/** "8 servers · 2 working · 6 free", with the unreachable and those still answering when there are some. */
export function summaryLine(views: Pick<ServerView, "state">[]): string {
  const count = (s: ServerState) => views.filter((v) => v.state === s).length;
  const parts = [`${views.length} ${views.length === 1 ? "server" : "servers"}`, `${count("working")} working`, `${count("free")} free`];
  if (count("unreachable")) parts.push(`${count("unreachable")} unreachable`);
  if (count("asking")) parts.push(`${count("asking")} still answering`);
  return parts.join(" · ");
}

/**
 * Who started a job now: the terminal it was started in, found by tmux's session id and creation time (the same
 * through a rename; a session closed, or a tmux server started since, matches nothing). Its name now, or null when
 * that terminal isn't open; a job started outside a terminal (`--as`) matches a terminal of that name, if one is open.
 */
export function currentTerminal(agent: AgentRef, sessions: { id: string; created: number; name: string }[]): string | null {
  if (agent.session && agent.created !== null) return sessions.find((s) => s.id === agent.session && s.created === agent.created)?.name ?? null;
  if (!agent.session) return sessions.find((s) => s.name === agent.name)?.name ?? null;
  return null;
}
