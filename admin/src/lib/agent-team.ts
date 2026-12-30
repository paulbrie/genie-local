import "server-only";

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  AGENT_ID_RE,
  AGENT_LINK_RE,
  AGENT_OUTPUT_RE,
  type AgentDetail,
  type AgentParse,
  type AgentSummary,
  agentDetail,
  agentSummary,
  ingestLine,
  newParse,
  resolveParents,
  SESSION_ID_RE,
  terminalOf,
} from "@/lib/agent-team-core";
import { CLAUDE_HOME } from "@/lib/claude";
import { readRegistry } from "@/lib/claude-comms";
import { paneFor } from "@/lib/panes";

/**
 * The Agents overlay's data (agent-team-overlay.tsx, GET /api/claude/team): the Claude sessions that started agents,
 * and one session's agents, read from the transcripts Claude Code links under
 * /tmp/claude-<uid>/<project-slug>/<session-id>/tasks/<agentId>.output (CLAUDE_TASKS_ROOT overrides the root).
 * Read-only. A transcript is read once and then only what was appended (`refresh`); one too big to read whole is read
 * from its tail (its brief from its head), counted as partial. The session's name, terminal and whether it still runs
 * come from the live registry (claude-comms.ts) and tmux.
 */

const execFileAsync = promisify(execFile);

const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
export const TASKS_ROOT = process.env.CLAUDE_TASKS_ROOT ?? path.join(os.tmpdir(), `claude-${uid}`);

const CHUNK = 4 * 1024 * 1024;
/** a transcript bigger than this is read from its last TAIL_BYTES (and its first HEAD_BYTES, for the brief) */
const FULL_MAX = 64 * 1024 * 1024;
const TAIL_BYTES = 8 * 1024 * 1024;
const HEAD_BYTES = 512 * 1024;
/** a line longer than this (a huge tool result) is skipped, not held */
const LINE_MAX = 16 * 1024 * 1024;
/** agents sent for one session: the latest */
const MAX_AGENTS = 48;
const MAX_TRACKED = 400;
const LIST_TTL = 2000;
const NAMES_TTL = 5000;

export type TeamSessionRow = {
  id: string;
  /** the tasks root's folder for it: the project's path, slashes as dashes ("-opt-project") */
  project: string;
  agents: number;
  /** when one of its agents last wrote, ms */
  lastMs: number;
  live: boolean;
  /** its name in the registry (the admin's terminal names it), or null */
  name: string | null;
  /** the admin terminal it runs in, or null */
  terminal: string | null;
};

/** `parent`: the agent that started it (`resolveParents`), when that one is shown too; else null (the session's, or
 *  not known) */
export type TeamAgent = AgentSummary & { parent: string | null };

export type Team = {
  session: TeamSessionRow & { cwd: string | null };
  agents: TeamAgent[];
  generatedAt: string;
};

type AgentFile = { id: string; abs: string };
type SessionDir = { row: Omit<TeamSessionRow, "live" | "name" | "terminal">; files: AgentFile[] };

// ── The sessions ─────────────────────────────────────────────────────────────

async function agentFiles(dir: string): Promise<AgentFile[]> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const out: AgentFile[] = [];
  for (const name of names) {
    if (!name.endsWith(".output")) continue;
    const abs = path.join(dir, name);
    let agent = AGENT_OUTPUT_RE.test(name);
    if (!agent) {
      // (another naming: an agent's output still links to its transcript)
      const link = await fs.readlink(abs).catch(() => null);
      agent = !!link && AGENT_LINK_RE.test(link);
    }
    const id = name.slice(0, -".output".length);
    if (agent && AGENT_ID_RE.test(id)) out.push({ id, abs });
  }
  return out;
}

let listed: { at: number; dirs: SessionDir[] } | null = null;

async function sessionDirs(): Promise<SessionDir[]> {
  if (listed && Date.now() - listed.at < LIST_TTL) return listed.dirs;
  const dirs: SessionDir[] = [];
  let projects: string[];
  try {
    projects = (await fs.readdir(TASKS_ROOT, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    projects = [];
  }
  for (const project of projects) {
    let sessions: string[];
    try {
      sessions = (await fs.readdir(path.join(TASKS_ROOT, project), { withFileTypes: true }))
        .filter((d) => d.isDirectory() && SESSION_ID_RE.test(d.name))
        .map((d) => d.name);
    } catch {
      continue;
    }
    for (const id of sessions) {
      const files = await agentFiles(path.join(TASKS_ROOT, project, id, "tasks"));
      if (!files.length) continue;
      let lastMs = 0;
      for (const f of files) {
        const st = await fs.stat(f.abs).catch(() => null); // (follows the link: the transcript's own last write)
        if (st && st.mtimeMs > lastMs) lastMs = st.mtimeMs;
      }
      dirs.push({ row: { id, project, agents: files.length, lastMs }, files });
    }
  }
  dirs.sort((a, b) => b.row.lastMs - a.row.lastMs);
  listed = { at: Date.now(), dirs };
  return dirs;
}

type Names = { known: boolean; bySession: Map<string, { name: string | null; terminal: string | null }> };
let names: { at: number; v: Names } | null = null;

/** Live sessions (the registry), with their names and the admin terminal each runs in. */
async function liveSessions(): Promise<Names> {
  if (names && Date.now() - names.at < NAMES_TTL) return names.v;
  const { entries } = await readRegistry().catch(() => ({ entries: [] }));
  const panes = new Map<number, string>();
  const sessionOfPane = new Map<string, string>();
  try {
    const { stdout } = await execFileAsync("tmux", ["list-panes", "-a", "-F", "#{pane_id}\t#{pane_pid}\t#{session_name}"]);
    for (const line of stdout.split("\n")) {
      const [pane, pid, session] = line.split("\t");
      if (!pane || !/^%\d+$/.test(pane)) continue;
      if (Number(pid)) panes.set(Number(pid), pane);
      sessionOfPane.set(pane, session ?? "");
    }
  } catch {
    /* no tmux server */
  }
  const bySession = new Map<string, { name: string | null; terminal: string | null }>();
  await Promise.all(
    entries.map(async (e) => {
      const pane = await paneFor(e, panes).catch(() => null);
      bySession.set(e.sessionId, { name: e.name, terminal: terminalOf(pane ? (sessionOfPane.get(pane) ?? null) : null) });
    }),
  );
  // (no entry at all: the registry can't be read here, so a quiet agent's session isn't taken for gone)
  const v = { known: entries.length > 0, bySession };
  names = { at: Date.now(), v };
  return v;
}

function rowOf(d: SessionDir, live: Names): TeamSessionRow {
  const reg = live.bySession.get(d.row.id);
  return { ...d.row, live: !!reg, name: reg?.name ?? null, terminal: reg?.terminal ?? null };
}

/** Every session with agents, the latest first. */
export async function listTeamSessions(): Promise<TeamSessionRow[]> {
  const [dirs, live] = await Promise.all([sessionDirs(), liveSessions()]);
  return dirs.map((d) => rowOf(d, live));
}

/** The session running in an admin terminal, if it started agents. */
export async function sessionOfTerminal(terminal: string): Promise<string | null> {
  const live = await liveSessions();
  for (const [sid, v] of live.bySession) if (v.terminal === terminal) return sid;
  return null;
}

// ── One transcript, read as it grows ─────────────────────────────────────────

type Tracked = {
  ino: number;
  /** where the next read starts: just past the last whole line */
  offset: number;
  /** inside a line longer than LINE_MAX: skip to its end */
  skipping: boolean;
  size: number;
  mtimeMs: number;
  partial: boolean;
  parse: AgentParse;
  used: number;
};

const tracked = new Map<string, Tracked>();
const inflight = new Map<string, Promise<Tracked | null>>();

function refresh(abs: string): Promise<Tracked | null> {
  const running = inflight.get(abs);
  if (running) return running;
  const p = refreshNow(abs).finally(() => inflight.delete(abs));
  inflight.set(abs, p);
  return p;
}

async function readLines(handle: fs.FileHandle, t: Tracked, from: number, to: number, feed: (line: string) => void): Promise<number> {
  let pos = from;
  let carry: Buffer = Buffer.alloc(0);
  while (pos < to) {
    const len = Math.min(CHUNK, to - pos);
    const buf = Buffer.alloc(len);
    const { bytesRead } = await handle.read(buf, 0, len, pos);
    if (bytesRead <= 0) break;
    pos += bytesRead;
    let data: Buffer = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
    if (t.skipping) {
      const nl = data.indexOf(0x0a);
      if (nl === -1) {
        carry = Buffer.alloc(0);
        continue;
      }
      t.skipping = false;
      data = data.subarray(nl + 1);
    }
    const lastNl = data.lastIndexOf(0x0a);
    if (lastNl === -1) {
      carry = data;
    } else {
      for (const line of data.subarray(0, lastNl).toString("utf8").split("\n")) if (line) feed(line);
      carry = data.subarray(lastNl + 1);
    }
    if (carry.length > LINE_MAX) {
      carry = Buffer.alloc(0);
      t.skipping = true;
    }
  }
  // (a partial last line is read again next time)
  return pos - carry.length;
}

async function refreshNow(abs: string): Promise<Tracked | null> {
  let st;
  try {
    st = await fs.stat(abs);
  } catch {
    tracked.delete(abs);
    return null;
  }
  if (!st.isFile()) return null;
  let t = tracked.get(abs);
  if (!t || t.ino !== st.ino || st.size < t.offset) {
    t = { ino: st.ino, offset: 0, skipping: false, size: 0, mtimeMs: 0, partial: false, parse: newParse(), used: 0 };
    tracked.set(abs, t);
  }
  t.used = Date.now();
  if (st.size !== t.offset) {
    const handle = await fs.open(abs, "r");
    try {
      if (t.offset === 0 && st.size > FULL_MAX) {
        // Too big to read whole: its brief from the head, the rest from the tail (its first line there is cut).
        const tr = t;
        await readLines(handle, tr, 0, Math.min(HEAD_BYTES, st.size), (line) => {
          if (!tr.parse.briefDone) ingestLine(tr.parse, line);
        });
        tr.partial = true;
        tr.skipping = true;
        tr.offset = st.size - TAIL_BYTES;
      }
      const tr = t;
      tr.offset = await readLines(handle, tr, tr.offset, st.size, (line) => ingestLine(tr.parse, line));
    } finally {
      await handle.close();
    }
  }
  t.size = st.size;
  t.mtimeMs = st.mtimeMs;
  if (tracked.size > MAX_TRACKED) {
    const old = [...tracked.entries()].sort((a, b) => a[1].used - b[1].used).slice(0, tracked.size - MAX_TRACKED);
    for (const [k] of old) tracked.delete(k);
  }
  return t;
}

/**
 * The transcript of one of a session's agents, as its tasks folder links it (the list kept LIST_TTL), or null: for the
 * staff terminal (agent-term.ts), which reads it from its tail.
 */
export async function agentFileOf(sessionId: string, agentId: string): Promise<string | null> {
  if (!SESSION_ID_RE.test(sessionId) || !AGENT_ID_RE.test(agentId)) return null;
  const dir = (await sessionDirs()).find((d) => d.row.id === sessionId);
  return dir?.files.find((f) => f.id === agentId)?.abs ?? null;
}

const sessionFiles = new Map<string, string>();

/**
 * A session's own transcript, `<CLAUDE_HOME>/projects/<project>/<session>.jsonl` (the project folder named after the
 * session's working folder, looked for among them: a session that started no agent has no tasks link to say which), or
 * null: for the "at work" blocks (chief/at-work-api.ts), which read the chief's from its tail. Found once per session,
 * looked for again if it moved.
 */
export async function sessionFileOf(sessionId: string): Promise<string | null> {
  if (!SESSION_ID_RE.test(sessionId)) return null;
  const isFile = (abs: string) => fs.stat(abs).then((s) => s.isFile(), () => false);
  const known = sessionFiles.get(sessionId);
  if (known && (await isFile(known))) return known;
  sessionFiles.delete(sessionId);
  const root = path.join(CLAUDE_HOME, "projects");
  const dirs = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const abs = path.join(root, d.name, `${sessionId}.jsonl`);
    if (await isFile(abs)) {
      if (sessionFiles.size > 64) sessionFiles.clear();
      sessionFiles.set(sessionId, abs);
      return abs;
    }
  }
  return null;
}

// ── One session's team ───────────────────────────────────────────────────────

/** The session's agents (the latest MAX_AGENTS), in the order they started. Null for a session with none. */
export async function getTeam(sessionId: string): Promise<Team | null> {
  if (!SESSION_ID_RE.test(sessionId)) return null;
  const [dirs, live] = await Promise.all([sessionDirs(), liveSessions()]);
  const dir = dirs.find((d) => d.row.id === sessionId);
  if (!dir) return null;
  const row = rowOf(dir, live);
  const sessionLive = live.known ? row.live : null;
  const now = Date.now();
  const read = await Promise.all(dir.files.map(async (f) => ({ f, t: await refresh(f.abs) })));
  const readable = read.filter((r): r is { f: AgentFile; t: Tracked } => !!r.t);
  // (who started whom, over every agent read: one shown may have been started by one past the cap)
  const parents = resolveParents(
    readable.map(({ f, t }) => ({ id: f.id, startedAt: t.parse.firstAt, brief: t.parse.brief, spawns: t.parse.spawns })),
  );
  const shown = readable
    .sort((a, b) => b.t.mtimeMs - a.t.mtimeMs)
    .slice(0, MAX_AGENTS)
    .map(({ f, t }) => agentSummary(f.id, t.parse, { now, mtimeMs: t.mtimeMs, sessionLive, partial: t.partial }))
    .sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? "") || a.id.localeCompare(b.id));
  const shownIds = new Set(shown.map((a) => a.id));
  const agents = shown.map((a) => {
    const parent = parents.get(a.id) ?? null;
    return { ...a, parent: parent && shownIds.has(parent) ? parent : null };
  });
  const cwd = read.find((r) => r.t?.parse.cwd)?.t?.parse.cwd ?? null;
  return { session: { ...row, cwd }, agents, generatedAt: new Date(now).toISOString() };
}

/** One agent of a session, with its brief, its last words (its report once done) and its latest steps. */
export async function getAgent(sessionId: string, agentId: string): Promise<AgentDetail | null> {
  return (await readAgent(sessionId, agentId))?.detail ?? null;
}

/**
 * The same, with what was read of its transcript (for its story, lib/agent-story.ts) and a key naming that
 * transcript: its path and inode, so a file replaced under the same name is another.
 */
export async function readAgent(sessionId: string, agentId: string): Promise<{ detail: AgentDetail; parse: AgentParse; key: string } | null> {
  if (!SESSION_ID_RE.test(sessionId) || !AGENT_ID_RE.test(agentId)) return null;
  const [dirs, live] = await Promise.all([sessionDirs(), liveSessions()]);
  const dir = dirs.find((d) => d.row.id === sessionId);
  const file = dir?.files.find((f) => f.id === agentId);
  if (!dir || !file) return null;
  const t = await refresh(file.abs);
  if (!t) return null;
  const sessionLive = live.known ? rowOf(dir, live).live : null;
  const detail = agentDetail(file.id, t.parse, { now: Date.now(), mtimeMs: t.mtimeMs, sessionLive, partial: t.partial, size: t.size });
  return { detail, parse: t.parse, key: `${file.abs}:${t.ino}` };
}
