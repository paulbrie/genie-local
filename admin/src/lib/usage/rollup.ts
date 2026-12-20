// The Usage tab's rollup: reads what each source's records added since the last time and keeps it by UTC day (store.ts,
// migration 0055). Idempotent: Claude's and Codex's answers are counted by their ids, kept with the place each file's
// reading stopped in one transaction (a read that fails or that another admin made first keeps nothing; the same lines
// read twice count once, a file replaced or a session resumed into another file too); codex-box's jobs and the Muse
// gate's days are set whole. Incremental: a file is opened only when its inode, size or change time moved, and read
// from where it stopped, a piece at a time, the oldest files first (so an answer copied into a resumed session counts
// for the session it was first written in). Late data: an agent still writing adds to its day at the next rollup (the
// answer it stopped on grows by what its next lines add); an answer is counted on the UTC day of its first line.
// No "server-only" import: the files' places and the store are handed in (rollup.test.ts runs it on folders of its own).

import { promises as fs } from "node:fs";
import path from "node:path";

import { addDays, type UsageSource, utcDay } from "./core";
import { claudeEvent, codexBoxJob, codexEvent, foldEvents, type Last, museDay, newCodexState, seenKey, type CodexState, type DeltaRow, type UsageEvent, type WholeRow } from "./parse";
import { type Cursor, UsageNotReady } from "./store";

/** What the rollup writes through (store.ts on the database; an in-memory one in the tests). */
export type RollupStore = {
  cursors(sources: readonly UsageSource[]): Promise<Map<string, Cursor>>;
  commitRead(input: {
    path: string;
    expect: { ino: number; readTo: number } | null;
    keys: readonly string[];
    chief: string | null;
    build: (counted: Set<string>) => { rows: DeltaRow[]; seen: { key: string; day: string }[]; cursor: Cursor };
  }): Promise<"kept" | "moved">;
  setWhole(rows: readonly WholeRow[], keep: readonly Cursor[]): Promise<void>;
  pruneSeen(day: string): Promise<number>;
};

/** Where the records are. */
export type Places = { claudeHome: string; codexHome: string; codexBox: string; museState: string; projectsRoot: string };

export type SourceReport = { source: UsageSource; root: string; found: boolean; files: number; read: number; bytes: number; error: string | null };
export type RollupReport = { at: string; ms: number; sources: SourceReport[]; pending: number; moved: number };

/** a piece of a file read and kept at once; a line longer than this (a huge tool result) is skipped, never held */
const PIECE = 8 * 1024 * 1024;
/** what usage_seen keeps: answers of the last 60 days */
export const SEEN_DAYS = 60;

const SESSION_RE = /^[0-9A-Za-z][0-9A-Za-z_-]{3,80}$/;
const AGENT_RE = /^[0-9A-Za-z][0-9A-Za-z_-]{3,80}$/;

type FileRef = { source: "claude" | "codex"; abs: string; session: string; agent: string; ino: number; size: number; mtimeMs: number };

async function dirents(dir: string) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
}

async function statOf(abs: string) {
  try {
    const st = await fs.stat(abs);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

/** Claude Code's transcripts: `projects/<project>/<session>.jsonl` and `projects/<project>/<session>/subagents/agent-<id>.jsonl`. */
async function claudeFiles(home: string): Promise<{ found: boolean; files: FileRef[] }> {
  const root = path.join(home, "projects");
  const projects = await dirents(root);
  if (!projects) return { found: false, files: [] };
  const files: FileRef[] = [];
  const push = async (abs: string, session: string, agent: string) => {
    const st = await statOf(abs);
    if (st) files.push({ source: "claude", abs, session, agent, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs });
  };
  for (const p of projects) {
    if (!p.isDirectory()) continue;
    const dir = path.join(root, p.name);
    for (const e of (await dirents(dir)) ?? []) {
      if (e.isFile() && e.name.endsWith(".jsonl") && SESSION_RE.test(e.name.slice(0, -6))) await push(path.join(dir, e.name), e.name.slice(0, -6), "");
      else if (e.isDirectory() && SESSION_RE.test(e.name)) {
        const sub = path.join(dir, e.name, "subagents");
        for (const a of (await dirents(sub)) ?? []) {
          const m = a.name.match(/^agent-(.+)\.jsonl$/);
          if (a.isFile() && m && AGENT_RE.test(m[1])) await push(path.join(sub, a.name), e.name, m[1]);
        }
      }
    }
  }
  return { found: true, files };
}

/** Codex's rollouts: `sessions/YYYY/MM/DD/rollout-*.jsonl`, and those archived (`archived_sessions/`). */
async function codexFiles(home: string): Promise<{ found: boolean; files: FileRef[] }> {
  const files: FileRef[] = [];
  let found = false;
  const walk = async (dir: string, depth: number) => {
    for (const e of (await dirents(dir)) ?? []) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory() && depth < 4) await walk(abs, depth + 1);
      else if (e.isFile() && /^rollout-.+\.jsonl$/.test(e.name)) {
        const st = await statOf(abs);
        // (the session's id is the name's tail, a UUID; its first line says it too)
        const session = e.name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i)?.[1] ?? e.name.slice(8, -6);
        if (st) files.push({ source: "codex", abs, session, agent: "", ino: st.ino, size: st.size, mtimeMs: st.mtimeMs });
      }
    }
  };
  for (const sub of ["sessions", "archived_sessions"]) {
    if (await dirents(path.join(home, sub))) found = true;
    await walk(path.join(home, sub), 0);
  }
  return { found, files };
}

type FileState = { last: Last | null; skipping: boolean; codex?: CodexState };

function stateOf(c: Cursor | undefined, ref: FileRef): FileState {
  const s = c?.state as FileState | null | undefined;
  if (s && typeof s === "object") return { last: s.last ?? null, skipping: !!s.skipping, ...(ref.source === "codex" ? { codex: s.codex ?? newCodexState(ref.session) } : {}) };
  return { last: null, skipping: false, ...(ref.source === "codex" ? { codex: newCodexState(ref.session) } : {}) };
}

/**
 * The next piece of a file from `from`: its whole lines (a line cut at the end is read again next time; one longer
 * than a piece is skipped to its end), and where the next read starts.
 */
async function readPiece(abs: string, from: number, size: number, skipping: boolean): Promise<{ lines: string[]; next: number; skipping: boolean; bytes: number }> {
  const handle = await fs.open(abs, "r");
  try {
    const len = Math.min(PIECE, size - from);
    const buf = Buffer.alloc(len);
    const { bytesRead } = await handle.read(buf, 0, len, from);
    let data = buf.subarray(0, bytesRead);
    let start = from;
    if (skipping) {
      const nl = data.indexOf(0x0a);
      if (nl === -1) return { lines: [], next: from + bytesRead, skipping: true, bytes: bytesRead };
      data = data.subarray(nl + 1);
      start = from + nl + 1;
    }
    const lastNl = data.lastIndexOf(0x0a);
    if (lastNl === -1) {
      // no whole line in a full piece: a line too long to hold, skipped; else wait for its end
      if (start === from && bytesRead >= PIECE) return { lines: [], next: from + bytesRead, skipping: true, bytes: bytesRead };
      return { lines: [], next: start, skipping: false, bytes: bytesRead };
    }
    const lines = data.subarray(0, lastNl).toString("utf8").split("\n").filter(Boolean);
    return { lines, next: start + lastNl + 1, skipping: false, bytes: bytesRead };
  } finally {
    await handle.close();
  }
}

/** Reads one transcript or rollout from where it stopped to its end (or the budget's), a piece per transaction. */
async function readFile(store: RollupStore, ref: FileRef, cursor: Cursor | undefined, places: Places, chief: string | null, until: number): Promise<{ bytes: number; done: boolean; moved: boolean }> {
  const fresh = !cursor || cursor.ino !== ref.ino || ref.size < cursor.readTo;
  let expect = cursor ? { ino: cursor.ino, readTo: cursor.readTo } : null;
  let from = fresh ? 0 : cursor!.readTo;
  let state = fresh ? stateOf(undefined, ref) : stateOf(cursor, ref);
  let bytes = 0;
  while (from < ref.size) {
    if (Date.now() > until) return { bytes, done: false, moved: false };
    const piece = await readPiece(ref.abs, from, ref.size, state.skipping);
    bytes += piece.bytes;
    // (only a line not ended yet: nothing to keep, it is read again next time)
    if (!piece.lines.length && piece.next === from && !piece.skipping) break;
    const codex = state.codex ? { ...state.codex, prev: state.codex.prev ? { ...state.codex.prev } : null } : undefined;
    const events: UsageEvent[] = [];
    for (const [i, line] of piece.lines.entries()) {
      // (a piece holds thousands of lines: the admin's other work goes on between them)
      if (i % 500 === 499) await new Promise((r) => setImmediate(r));
      const e = ref.source === "claude" ? claudeEvent(line, { session: ref.session, agent: ref.agent }, places.projectsRoot) : codexEvent(line, codex!, places.projectsRoot);
      if (e) events.push(e);
    }
    const keys = [...new Set(events.filter((e) => e.id !== state.last?.id).map((e) => seenKey(ref.source, e.id)))];
    const at = piece.next;
    const nextState: FileState = { last: null, skipping: piece.skipping, ...(codex ? { codex } : {}) };
    const r = await store.commitRead({
      path: ref.abs,
      expect,
      keys,
      chief,
      build: (counted) => {
        const f = foldEvents(ref.source, events, state.last, counted);
        nextState.last = f.last;
        const reached = at >= ref.size;
        return { rows: f.rows, seen: f.seen, cursor: { path: ref.abs, source: ref.source, ino: ref.ino, readTo: at, size: reached ? ref.size : at, mtimeMs: reached ? ref.mtimeMs : 0, state: nextState } };
      },
    });
    if (r === "moved") return { bytes, done: false, moved: true };
    expect = { ino: ref.ino, readTo: at };
    state = nextState;
    from = at;
  }
  return { bytes, done: true, moved: false };
}

/** codex-box's jobs (`jobs/<id>/job.json` and `log.jsonl`), each set whole when its files changed. */
async function codexBoxRows(root: string, known: Map<string, Cursor>): Promise<{ found: boolean; files: number; rows: WholeRow[]; keep: Cursor[]; bytes: number }> {
  const jobs = await dirents(path.join(root, "jobs"));
  if (!jobs) return { found: false, files: 0, rows: [], keep: [], bytes: 0 };
  const rows: WholeRow[] = [], keep: Cursor[] = [];
  let files = 0, bytes = 0;
  for (const j of jobs) {
    if (!j.isDirectory()) continue;
    const dir = path.join(root, "jobs", j.name);
    const [log, meta] = await Promise.all([statOf(path.join(dir, "log.jsonl")), statOf(path.join(dir, "job.json"))]);
    if (!log || !meta) continue;
    files++;
    const abs = path.join(dir, "log.jsonl");
    const size = log.size + meta.size, mtimeMs = Math.max(log.mtimeMs, meta.mtimeMs);
    const c = known.get(abs);
    if (c && c.ino === log.ino && c.size === size && c.mtimeMs === mtimeMs) continue;
    if (log.size > 64 * 1024 * 1024 || meta.size > 1024 * 1024) continue;
    let job: unknown = null;
    try {
      job = JSON.parse(await fs.readFile(path.join(dir, "job.json"), "utf8"));
    } catch {
      continue;
    }
    const text = await fs.readFile(abs, "utf8").catch(() => "");
    bytes += size;
    const row = codexBoxJob(j.name, job, text);
    if (row) rows.push(row);
    keep.push({ path: abs, source: "codex_box", ino: log.ino, readTo: log.size, size, mtimeMs, state: null });
  }
  return { found: true, files, rows, keep, bytes };
}

/** The Muse gate's days (`days/<UTC day>.json`), each set whole when it changed. */
async function museRows(root: string, known: Map<string, Cursor>): Promise<{ found: boolean; files: number; rows: WholeRow[]; keep: Cursor[]; bytes: number }> {
  const days = await dirents(path.join(root, "days"));
  if (!days) return { found: false, files: 0, rows: [], keep: [], bytes: 0 };
  const rows: WholeRow[] = [], keep: Cursor[] = [];
  let files = 0, bytes = 0;
  for (const d of days) {
    if (!d.isFile() || !/^\d{4}-\d{2}-\d{2}\.json$/.test(d.name)) continue;
    const abs = path.join(root, "days", d.name);
    const st = await statOf(abs);
    if (!st || st.size > 65_536) continue;
    files++;
    const c = known.get(abs);
    if (c && c.ino === st.ino && c.size === st.size && c.mtimeMs === st.mtimeMs) continue;
    let json: unknown = null;
    try {
      json = JSON.parse(await fs.readFile(abs, "utf8"));
    } catch {
      continue;
    }
    bytes += st.size;
    const row = museDay(d.name, json);
    if (row) rows.push(row);
    keep.push({ path: abs, source: "muse_pod", ino: st.ino, readTo: st.size, size: st.size, mtimeMs: st.mtimeMs, state: null });
  }
  return { found: true, files, rows, keep, bytes };
}

let prunedOn = "";

/**
 * One rollup over every source: what changed since the last is read and kept. `chief`: the Chief of Staff's session
 * now (its rows are marked so); `budgetMs`: past it, the files left are left for the next rollup (`pending`).
 */
export async function rollup(store: RollupStore, places: Places, opts: { chief: string | null; now?: Date; budgetMs?: number }): Promise<RollupReport> {
  const started = Date.now();
  const until = started + (opts.budgetMs ?? 120_000);
  const report = (source: UsageSource, root: string): SourceReport => ({ source, root, found: false, files: 0, read: 0, bytes: 0, error: null });
  const claude = report("claude", path.join(places.claudeHome, "projects"));
  const codex = report("codex", places.codexHome);
  const box = report("codex_box", path.join(places.codexBox, "jobs"));
  const muse = report("muse_pod", path.join(places.museState, "days"));
  let pending = 0, moved = 0;

  const known = await store.cursors(["claude", "codex", "codex_box", "muse_pod"]);

  // The small ones first: set whole, one transaction each.
  for (const [rep, read] of [
    [box, () => codexBoxRows(places.codexBox, known)],
    [muse, () => museRows(places.museState, known)],
  ] as const) {
    try {
      const r = await read();
      rep.found = r.found;
      rep.files = r.files;
      rep.read = r.keep.length;
      rep.bytes = r.bytes;
      await store.setWhole(r.rows, r.keep);
    } catch (e) {
      if (e instanceof UsageNotReady) throw e;
      rep.error = e instanceof Error ? e.message : String(e);
    }
  }

  // Then the transcripts and rollouts, the oldest first.
  const lists = await Promise.all([claudeFiles(places.claudeHome), codexFiles(places.codexHome)]);
  claude.found = lists[0].found;
  claude.files = lists[0].files.length;
  codex.found = lists[1].found;
  codex.files = lists[1].files.length;
  const all = [...lists[0].files, ...lists[1].files].sort((a, b) => a.mtimeMs - b.mtimeMs || a.abs.localeCompare(b.abs));
  for (const ref of all) {
    const c = known.get(ref.abs);
    if (c && c.ino === ref.ino && c.size === ref.size && c.mtimeMs === ref.mtimeMs && c.readTo <= ref.size) continue;
    const rep = ref.source === "claude" ? claude : codex;
    if (Date.now() > until) {
      pending++;
      continue;
    }
    try {
      const r = await readFile(store, ref, c, places, opts.chief, until);
      rep.read++;
      rep.bytes += r.bytes;
      if (r.moved) moved++;
      else if (!r.done) pending++;
    } catch (e) {
      if (e instanceof UsageNotReady) throw e;
      // (a file gone meanwhile, or unreadable: said, and tried again next time)
      rep.error ??= `${path.basename(ref.abs)}: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  // Once a day: the answers counted more than SEEN_DAYS ago are forgotten (their totals stay).
  const today = utcDay(opts.now ?? new Date())!;
  if (prunedOn !== today) {
    prunedOn = today;
    await store.pruneSeen(addDays(today, -SEEN_DAYS)).catch(() => 0);
  }
  return { at: new Date().toISOString(), ms: Date.now() - started, sources: [claude, codex, box, muse], pending, moved };
}
