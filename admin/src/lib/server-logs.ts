// The Logs page's server logs (#971): /var/log, the journal and the disk, read as genie, which is in the adm group, so
// /var/log's files (root:adm or syslog:adm, 0640) and the system journal are readable without root; trimming goes
// through the root helper (logs-trim.ts). Never a whole file in memory: tails and pages, a compressed file streamed
// through with only the page kept. The rules are server-logs-core.ts. No "server-only" import, as for lib/files: the
// route tests run it under node.
//
// LOGS_TRIM_TEST_ROOT (a test instance only, never in production) puts a fake /var/log in place of the real one for
// the listing, the reading and the trims; the journal's entries are read from the real journal all the same.

import { execFile, spawn } from "node:child_process";
import { constants as fsc, promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";

import { unshielded } from "@/lib/oom-shield.mjs";

import {
  binaryKind,
  checkRel,
  isDeletableRotation,
  isTruncatable,
  journaldLimitOf,
  journalArgs,
  journalEntryOf,
  journalFileOf,
  MAX_DEPTH,
  pastFloor,
  pickerUnits,
  rotationOf,
  rotationOrder,
  TRUNCATE_MIN_BYTES,
  unitKeyOf,
  type Compression,
  type JournalEntry,
  type JournalFile,
  type JournalQuery,
} from "@/lib/server-logs-core";

export const REAL_ROOT = "/var/log";

let warnedProd = false;
/** The fake /var/log of a test instance (LOGS_TRIM_TEST_ROOT), never in production. */
export function testRoot(): string | null {
  const t = process.env.LOGS_TRIM_TEST_ROOT;
  if (!t) return null;
  if (process.env.NODE_ENV === "production") {
    if (!warnedProd) {
      warnedProd = true;
      console.warn("[logs] LOGS_TRIM_TEST_ROOT is for a test instance: ignored in production");
    }
    return null;
  }
  return path.resolve(t);
}

export function logsRoot(): string {
  return testRoot() ?? REAL_ROOT;
}

const JOURNALCTL = () => process.env.JOURNALCTL_BIN || "journalctl";
const LAST = () => process.env.LAST_BIN || "last";
/** A child's environment: only what it needs (no session key, no database address). */
const childEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ NODE_ENV: process.env.NODE_ENV, PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8", SYSTEMD_COLORS: "0", ...extra });

// ── /var/log ─────────────────────────────────────────────────────────────────────────────────────────────────────

export type ServerLogFile = {
  rel: string;
  name: string;
  /** Its length (for a compressed file, compressed). */
  size: number;
  /** The space it takes on disk (what removing it frees). */
  bytes: number;
  mtimeMs: number;
  readable: boolean;
  rotated: boolean;
  compression: Compression | null;
  binary: ReturnType<typeof binaryKind>;
  /** A rotated log the helper would remove: in a known folder, a plain file, older than the floor. */
  deletable: boolean;
  /** A rotated log in a known folder, but written in the last LOGS_FLOOR_DAYS days. */
  floorKept: boolean;
  /** A live log the helper would empty: on its list and over TRUNCATE_MIN_BYTES. */
  truncatable: boolean;
  /** On the list of those that may be emptied, whatever its size. */
  truncateListed: boolean;
};

export type ServerLogGroup = {
  /** "<dir>/<base>", or "<base>" at the top. */
  id: string;
  dir: string;
  base: string;
  /** The live file is there (not only its rotations). */
  live: boolean;
  files: ServerLogFile[];
  bytes: number;
  latestMs: number;
};

export type VarLogListing = {
  root: string;
  groups: ServerLogGroup[];
  /** Folders (not the journal's), with what they hold. */
  dirs: { rel: string; bytes: number; files: number }[];
  /** Folders genie can't open (/var/log/private). */
  unreadable: string[];
  links: { rel: string; target: string }[];
  /** On disk, the journal's folder apart. */
  bytes: number;
  files: number;
};

/** Every file under the root (the journal's folder apart: it has its own view), grouped by live file and rotations. */
export async function listVarLog(root: string, now = Date.now()): Promise<VarLogListing> {
  const files: ServerLogFile[] = [];
  const dirs = new Map<string, { bytes: number; files: number }>();
  const unreadable: string[] = [];
  const links: { rel: string; target: string }[] = [];

  async function walk(relDir: string, depth: number): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(relDir ? path.join(root, relDir) : root, { withFileTypes: true });
    } catch {
      if (relDir) unreadable.push(relDir);
      return;
    }
    for (const e of entries) {
      const rel = relDir ? `${relDir}/${e.name}` : e.name;
      if (checkRel(rel) === null) continue; // (a name the page couldn't ask for again)
      if (!relDir && e.name === "journal") continue;
      const abs = path.join(root, rel);
      if (e.isSymbolicLink()) {
        links.push({ rel, target: await fs.readlink(abs).catch(() => "?") });
        continue;
      }
      if (e.isDirectory()) {
        if (depth + 1 < MAX_DEPTH) {
          dirs.set(rel, { bytes: 0, files: 0 });
          await walk(rel, depth + 1);
        }
        continue;
      }
      if (!e.isFile()) continue;
      let st;
      try {
        st = await fs.lstat(abs);
      } catch {
        continue; // (gone since)
      }
      const readable = await fs.access(abs, fsc.R_OK).then(() => true, () => false);
      const rot = rotationOf(e.name);
      const bytes = st.blocks * 512;
      const inKnownPlace = isDeletableRotation(rel);
      files.push({
        rel,
        name: e.name,
        size: st.size,
        bytes,
        mtimeMs: st.mtimeMs,
        readable,
        rotated: rot.rotated,
        compression: rot.compression,
        binary: binaryKind(rel),
        deletable: inKnownPlace && pastFloor(st.mtimeMs, now),
        floorKept: inKnownPlace && !pastFloor(st.mtimeMs, now),
        truncatable: isTruncatable(rel) && st.size > TRUNCATE_MIN_BYTES,
        truncateListed: isTruncatable(rel),
      });
      for (const [d, v] of dirs) {
        if (rel.startsWith(`${d}/`)) {
          v.bytes += bytes;
          v.files += 1;
        }
      }
    }
  }
  await walk("", 0);

  const byGroup = new Map<string, ServerLogGroup>();
  for (const f of files) {
    const dir = f.rel.includes("/") ? f.rel.slice(0, f.rel.lastIndexOf("/")) : "";
    const base = rotationOf(f.name).base;
    const id = dir ? `${dir}/${base}` : base;
    let g = byGroup.get(id);
    if (!g) {
      g = { id, dir, base, live: false, files: [], bytes: 0, latestMs: 0 };
      byGroup.set(id, g);
    }
    g.files.push(f);
    g.bytes += f.bytes;
    g.latestMs = Math.max(g.latestMs, f.mtimeMs);
    if (!f.rotated && f.name === base) g.live = true;
  }
  const groups = [...byGroup.values()];
  for (const g of groups) g.files.sort((a, b) => rotationOrder(rotationOf(a.name), rotationOf(b.name)) || a.name.localeCompare(b.name));
  groups.sort((a, b) => b.bytes - a.bytes || a.id.localeCompare(b.id));
  return {
    root,
    groups,
    dirs: [...dirs].map(([rel, v]) => ({ rel, ...v })).sort((a, b) => b.bytes - a.bytes),
    unreadable,
    links,
    bytes: files.reduce((s, f) => s + f.bytes, 0),
    files: files.length,
  };
}

// ── reading a file ───────────────────────────────────────────────────────────────────────────────────────────────

export const DEFAULT_PAGE_BYTES = 256 * 1024;
export const MAX_PAGE_BYTES = 4 * 1024 * 1024;
/** A compressed file is read through at most this far (decompressed). */
const MAX_STREAM_BYTES = 1024 ** 3;
const LOGINS_MAX = 2000;

export type LogPage = {
  rel: string;
  /** Its text's length (decompressed); null when the stream wasn't read to its end (an older page of a compressed file). */
  size: number | null;
  diskSize: number;
  mtimeMs: number;
  /** The page: [start, end) of the text. */
  start: number;
  end: number;
  content: string;
  compression: Compression | null;
  binary: ReturnType<typeof binaryKind>;
  /** How the content was made when it isn't the file's own text ("last", for login records). */
  decoded: string | null;
  note: string | null;
};

export type ReadFailure = { error: string; status: number };

/** Opened without following a link anywhere on the way: each folder checked, the file with O_NOFOLLOW. */
async function openUnder(root: string, rel: string): Promise<FileHandle | ReadFailure> {
  const parts = rel.split("/");
  let cur = root;
  for (const p of parts.slice(0, -1)) {
    cur = path.join(cur, p);
    const st = await fs.lstat(cur).catch(() => null);
    if (!st) return { error: "not found", status: 404 };
    if (!st.isDirectory()) return { error: "not a file this page lists", status: 400 };
  }
  try {
    return await fs.open(path.join(root, rel), fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { error: "not found", status: 404 };
    if (code === "EACCES" || code === "EPERM") return { error: "genie can't read this file (only root or its group can)", status: 403 };
    if (code === "ELOOP") return { error: "a link, not a log", status: 400 };
    return { error: "couldn't open it", status: 500 };
  }
}

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/** [start, end) cut to whole lines: a leading partial line dropped when it starts mid-text, a trailing one when it ends before the text's end. */
function wholeLines(buf: Buffer, start: number, end: number, total: number | null): { buf: Buffer; start: number; end: number } {
  let s = 0;
  let e = buf.length;
  if (start > 0) {
    const nl = buf.indexOf(10);
    if (nl !== -1 && nl + 1 < buf.length) s = nl + 1;
  }
  if (total === null || end < total) {
    const nl = buf.lastIndexOf(10);
    if (nl >= s) e = nl + 1;
  }
  return { buf: buf.subarray(s, e), start: start + s, end: start + e };
}

/** The window of `bytes` that ends at `end` (or at the stream's end), keeping only that much in memory. */
async function streamWindow(stream: Readable, end: number | null, bytes: number): Promise<{ buf: Buffer; start: number; end: number; total: number | null; capped: boolean }> {
  const chunks: Buffer[] = [];
  let kept = 0;
  let pos = 0;
  let total: number | null = null;
  let capped = false;
  let stopped = false;
  try {
    for await (const c of stream) {
      let chunk = c as Buffer;
      if (end !== null && pos + chunk.length > end) chunk = chunk.subarray(0, end - pos);
      chunks.push(chunk);
      kept += chunk.length;
      pos += chunk.length;
      while (chunks.length > 1 && kept - chunks[0].length >= bytes) kept -= chunks.shift()!.length;
      if (end !== null && pos >= end) {
        stopped = true;
        break;
      }
      if (pos >= MAX_STREAM_BYTES) {
        stopped = capped = true;
        break;
      }
    }
    // (read to its end: its length is known)
    if (!stopped) total = pos;
  } finally {
    stream.destroy();
  }
  let buf = Buffer.concat(chunks);
  if (buf.length > bytes) buf = buf.subarray(buf.length - bytes);
  return { buf, start: pos - buf.length, end: pos, total, capped };
}

/** A page of a log under the root: its tail by default, or the `bytes` before `end` (older pages). */
export async function readServerLog(root: string, relIn: string, opts: { end?: number | null; bytes?: number } = {}): Promise<LogPage | ReadFailure> {
  const rel = checkRel(relIn);
  if (rel === null) return { error: "not a file this page lists", status: 400 };
  const binary = binaryKind(rel);
  if (binary === "journal") return { error: "the journal is read in its own view", status: 400 };
  const bytes = Math.min(Math.max(1024, Math.trunc(opts.bytes ?? DEFAULT_PAGE_BYTES)), MAX_PAGE_BYTES);
  const want = opts.end === null || opts.end === undefined ? null : Math.max(0, Math.trunc(opts.end));
  const opened = await openUnder(root, rel);
  if ("error" in opened) return opened;
  const handle = opened;
  try {
    const st = await handle.stat();
    if (!st.isFile()) return { error: "not a regular file", status: 400 };
    const name = rel.slice(rel.lastIndexOf("/") + 1);
    const compression = rotationOf(name).compression;
    const base = { rel, diskSize: st.size, mtimeMs: st.mtimeMs, compression, binary, decoded: null, note: null };

    if (binary === "logins") return await loginsPage(root, rel, base, st.size);
    if (binary) {
      return { ...base, size: st.size, start: 0, end: 0, content: "", note: binary === "sysstat" ? "sysstat's binary data: read it with sar on the box" : "a binary record: only its size is shown here" };
    }

    if (compression === "gz" || compression === "xz") {
      let stream: Readable;
      let child: ReturnType<typeof spawn> | null = null;
      const fileStream = handle.createReadStream({ autoClose: false, start: 0 });
      if (compression === "gz") {
        stream = fileStream.pipe(createGunzip());
      } else {
        // (xz reads the file we opened, on its stdin: never a path it would open itself)
        const xz = spawn("xz", ["-dc"], { stdio: ["pipe", "pipe", "ignore"], env: childEnv() });
        child = xz;
        fileStream.pipe(xz.stdin);
        xz.stdin.on("error", () => {});
        const out = xz.stdout;
        stream = out;
        xz.on("error", (e) => out.destroy(e));
      }
      fileStream.on("error", (e) => stream.destroy(e));
      try {
        const w = await streamWindow(stream, want, bytes);
        const cut = wholeLines(w.buf, w.start, w.end, w.total);
        if (looksBinary(cut.buf)) return { ...base, size: w.total, start: cut.start, end: cut.end, content: "", note: "binary content: not shown" };
        return {
          ...base,
          size: w.total,
          start: cut.start,
          end: cut.end,
          content: cleanLog(cut.buf),
          note: w.capped ? `only its first ${MAX_STREAM_BYTES / 1024 ** 3} GB are read` : null,
        };
      } catch {
        return { error: `couldn't decompress it (${compression})`, status: 422 };
      } finally {
        fileStream.destroy();
        child?.kill();
      }
    }
    if (compression) return { ...base, size: null, start: 0, end: 0, content: "", note: `compressed with ${compression}: not read here` };

    const end = want === null ? st.size : Math.min(want, st.size);
    const start = Math.max(0, end - bytes);
    const buf = Buffer.alloc(end - start);
    if (buf.length > 0) await handle.read(buf, 0, buf.length, start);
    const cut = wholeLines(buf, start, end, st.size);
    if (looksBinary(cut.buf)) return { ...base, size: st.size, start: cut.start, end: cut.end, content: "", note: "binary content: not shown" };
    return { ...base, size: st.size, start: cut.start, end: cut.end, content: cleanLog(cut.buf), note: null };
  } finally {
    await handle.close().catch(() => {});
  }
}

/** ANSI colours and control characters out (tabs and newlines kept). */
function cleanLog(buf: Buffer): string {
  return buf
    .toString("utf8")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

/** wtmp and btmp as `last` reads them (newest first, at most LOGINS_MAX). */
async function loginsPage(root: string, rel: string, base: Omit<LogPage, "size" | "start" | "end" | "content">, size: number): Promise<LogPage | ReadFailure> {
  const abs = path.join(root, rel);
  const out = await new Promise<{ ok: boolean; text: string }>((resolve) => {
    execFile(LAST(), ["-F", "-w", "-i", "-x", "-n", String(LOGINS_MAX), "-f", abs], { timeout: 15_000, maxBuffer: 8 * 1024 * 1024, env: childEnv({ LC_ALL: "C", TZ: "UTC" }) }, (err, stdout, stderr) => {
      resolve({ ok: !err, text: err ? String(stderr || err.message) : stdout });
    });
  });
  if (!out.ok) return { error: `last couldn't read it: ${out.text.trim().slice(0, 200)}`, status: 422 };
  const text = cleanLog(Buffer.from(out.text));
  return { ...base, size, start: 0, end: size, content: text, decoded: "last", note: `decoded with last -F -w -i -x (times in UTC), newest first, at most ${LOGINS_MAX}` };
}

// ── the journal ──────────────────────────────────────────────────────────────────────────────────────────────────

export type JournalPage = { entries: JournalEntry[]; nextCursor: string | null; more: boolean; timedOut: boolean; error: string | null };

const JOURNAL_TIMEOUT_MS = 15_000;

/** One page of the journal, newest first, read as genie (adm reads the system journal, and genie's own is genie's). */
export async function journalEntries(q: JournalQuery): Promise<JournalPage> {
  // (at the box's normal OOM standing, not the admin's shielded one: oom-shield.mjs)
  const [file, ...argv] = unshielded([JOURNALCTL(), ...journalArgs(q)]);
  const child = spawn(file, argv, { stdio: ["ignore", "pipe", "pipe"], env: childEnv() });
  const entries: JournalEntry[] = [];
  let stderr = "";
  let timedOut = false;
  let spawnError: string | null = null;
  child.on("error", (e) => {
    spawnError = e.message;
  });
  child.stderr!.on("data", (d: Buffer) => {
    if (stderr.length < 4096) stderr += d.toString("utf8");
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, JOURNAL_TIMEOUT_MS);
  const rl = readline.createInterface({ input: child.stdout!, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      const e = journalEntryOf(line);
      if (e) entries.push(e);
      if (entries.length >= q.limit) break;
    }
  } finally {
    clearTimeout(timer);
    rl.close();
    child.kill("SIGKILL");
  }
  // (with nothing read, why is on stderr, which can come after stdout's end: waited for, at most a second)
  if (entries.length === 0) {
    let giveUp: NodeJS.Timeout | undefined;
    await Promise.race([closed, new Promise<void>((resolve) => (giveUp = setTimeout(resolve, 1_000)))]);
    clearTimeout(giveUp);
  }
  const error = spawnError ?? (entries.length === 0 && stderr.trim() && !/No entries|No journal files/.test(stderr) ? stderr.trim().slice(0, 300) : null);
  return {
    entries,
    nextCursor: entries.length ? entries[entries.length - 1].cursor : null,
    more: entries.length >= q.limit,
    timedOut,
    error: timedOut && entries.length === 0 ? "the journal took too long to answer: narrow the time range or the unit" : error,
  };
}

function run(cmd: string, args: string[], timeout: number): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const [file, ...argv] = unshielded([cmd, ...args]);
    execFile(file, argv, { timeout, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024, env: childEnv() }, (err, stdout, stderr) =>
      resolve({ ok: !err, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }),
    );
  });
}

type Cached<T> = { at: number; value: T } | null;
const cache: { units: Cached<{ system: string[]; user: string[] }>; top: Cached<TopUnits>; topRunning: Promise<TopUnits> | null; limit: Cached<JournaldLimit | null> } = {
  units: null,
  top: null,
  topRunning: null,
  limit: null,
};

/** The units the journal holds entries of, for the picker (kept 5 minutes: the system list takes a few seconds). */
export async function journalUnits(): Promise<{ system: string[]; user: string[] }> {
  if (cache.units && Date.now() - cache.units.at < 5 * 60_000) return cache.units.value;
  const [sys, usr] = await Promise.all([
    run(JOURNALCTL(), ["--no-pager", "--field=_SYSTEMD_UNIT"], 20_000),
    run(JOURNALCTL(), ["--no-pager", "--user", "--field=_SYSTEMD_USER_UNIT"], 20_000),
  ]);
  const value = { system: pickerUnits(sys.stdout.split("\n")), user: pickerUnits(usr.stdout.split("\n")) };
  cache.units = { at: Date.now(), value };
  return value;
}

export type TopUnits = { since: number; until: number; units: { unit: string; lines: number; bytes: number }[]; entries: number; timedOut: boolean };

/**
 * The units that wrote the most in the last 24 hours: lines and message bytes, counted as `journalctl` streams them
 * (a few seconds; once at a time, kept 10 minutes). The journal's files aren't kept per unit, so their sizes on disk
 * can't be had per unit cheaply: this is the closest measure.
 */
export async function journalTopUnits(fresh = false): Promise<TopUnits> {
  if (!fresh && cache.top && Date.now() - cache.top.at < 10 * 60_000) return cache.top.value;
  if (cache.topRunning) return cache.topRunning;
  cache.topRunning = (async () => {
    const until = Math.floor(Date.now() / 1000);
    const since = until - 86_400;
    const [file, ...argv] = unshielded([
      JOURNALCTL(),
      "--no-pager", "--quiet", "--output=json", `--since=@${since}`, `--until=@${until}`, "--output-fields=_SYSTEMD_UNIT,_SYSTEMD_USER_UNIT,SYSLOG_IDENTIFIER,MESSAGE",
    ]);
    const child = spawn(file, argv, { stdio: ["ignore", "pipe", "ignore"], env: childEnv() });
    child.on("error", () => {});
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, 60_000);
    const counts = new Map<string, { lines: number; bytes: number }>();
    let entries = 0;
    const rl = readline.createInterface({ input: child.stdout!, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        let o: Record<string, unknown>;
        try {
          o = JSON.parse(line);
        } catch {
          continue;
        }
        const key = unitKeyOf(o);
        const c = counts.get(key) ?? { lines: 0, bytes: 0 };
        c.lines += 1;
        const m = o.MESSAGE;
        c.bytes += typeof m === "string" ? Buffer.byteLength(m) : Array.isArray(m) ? m.length : 0;
        counts.set(key, c);
        entries += 1;
      }
    } finally {
      clearTimeout(timer);
      rl.close();
      child.kill("SIGKILL");
    }
    const units = [...counts].map(([unit, c]) => ({ unit, ...c })).sort((a, b) => b.bytes - a.bytes).slice(0, 25);
    const value = { since: since * 1000, until: until * 1000, units, entries, timedOut };
    cache.top = { at: Date.now(), value };
    return value;
  })().finally(() => {
    cache.topRunning = null;
  });
  return cache.topRunning;
}

export type JournaldLimit = { which: "System" | "Runtime"; used: string; max: string; free: string; at: number };

/** journald's limit as it last said it (its "System Journal … is 3.9G, max 4.0G" line); its settings are not read or changed. */
export async function journaldLimit(): Promise<JournaldLimit | null> {
  if (cache.limit && Date.now() - cache.limit.at < 10 * 60_000) return cache.limit.value;
  const r = await run(JOURNALCTL(), ["--no-pager", "--quiet", "--output=json", "--reverse", "--lines=1", "--unit=systemd-journald.service", "--grep=^(System|Runtime) Journal \\(", "--output-fields=MESSAGE"], 10_000);
  let value: JournaldLimit | null = null;
  const e = r.stdout.split("\n").map(journalEntryOf).find(Boolean);
  if (e) {
    const l = journaldLimitOf(e.message);
    if (l) value = { ...l, at: e.at };
  }
  cache.limit = { at: Date.now(), value };
  return value;
}

/** The persistent journal's files (root/journal/<machine id>/*): whose, active or archived, on disk, last written. */
export async function journalFiles(root: string): Promise<JournalFile[]> {
  const out: JournalFile[] = [];
  const top = path.join(root, "journal");
  const st = await fs.lstat(top).catch(() => null);
  if (!st?.isDirectory()) return out;
  for (const id of await fs.readdir(top).catch(() => [] as string[])) {
    if (!/^[0-9a-f]{32}$/.test(id)) continue;
    const dir = path.join(top, id);
    const ds = await fs.lstat(dir).catch(() => null);
    if (!ds?.isDirectory()) continue;
    for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
      const fst = await fs.lstat(path.join(dir, name)).catch(() => null);
      if (!fst) continue;
      const j = journalFileOf(name);
      out.push({ rel: `journal/${id}/${name}`, name, kind: fst.isFile() ? j.kind : "other", owner: j.owner, bytes: fst.blocks * 512, mtimeMs: fst.mtimeMs, headMs: j.headMs });
    }
  }
  return out;
}

/** user-1000 → genie, from /etc/passwd. */
export async function ownerNames(): Promise<Map<string, string>> {
  const m = new Map<string, string>([["system", "system"]]);
  const text = await fs.readFile("/etc/passwd", "utf8").catch(() => "");
  for (const line of text.split("\n")) {
    const [name, , uid] = line.split(":");
    if (name && uid && /^[0-9]+$/.test(uid)) m.set(`user-${uid}`, name);
  }
  return m;
}

export type JournalOwner = { owner: string; name: string; files: number; bytes: number; activeBytes: number; archived: number; archivedBytes: number; pastFloor: number; pastFloorBytes: number; oldestMs: number | null };

export function journalOwners(files: JournalFile[], names: Map<string, string>, now = Date.now()): JournalOwner[] {
  const by = new Map<string, JournalOwner>();
  for (const f of files) {
    const owner = f.owner ?? "other";
    let o = by.get(owner);
    if (!o) {
      o = { owner, name: names.get(owner) ?? owner, files: 0, bytes: 0, activeBytes: 0, archived: 0, archivedBytes: 0, pastFloor: 0, pastFloorBytes: 0, oldestMs: null };
      by.set(owner, o);
    }
    o.files += 1;
    o.bytes += f.bytes;
    if (f.kind === "active") o.activeBytes += f.bytes;
    if (f.kind === "archived") {
      o.archived += 1;
      o.archivedBytes += f.bytes;
      if (pastFloor(f.mtimeMs, now)) {
        o.pastFloor += 1;
        o.pastFloorBytes += f.bytes;
      }
    }
    const t = f.headMs ?? f.mtimeMs;
    if (f.kind === "archived" && (o.oldestMs === null || t < o.oldestMs)) o.oldestMs = t;
  }
  return [...by.values()].sort((a, b) => b.bytes - a.bytes);
}

// ── the disk, the apps' logs ─────────────────────────────────────────────────────────────────────────────────────

export type DiskUse = { total: number; free: number; used: number; usedPct: number };

export async function diskOf(dir: string): Promise<DiskUse | null> {
  try {
    const s = await fs.statfs(dir);
    const total = s.blocks * s.bsize;
    const used = (s.blocks - s.bfree) * s.bsize;
    const free = s.bavail * s.bsize;
    return { total, free, used, usedPct: total ? Math.round((used / (used + free)) * 100) : 0 };
  } catch {
    return null;
  }
}

/** Where the project apps' run logs are: runner.ts's RUN_LOG_ROOT (they're also on the page's App logs tab). */
export const RUN_LOG_DIR = () => process.env.RUN_LOG_ROOT ?? "/tmp/projects";

export async function appLogsSummary(): Promise<{ dir: string; files: number; bytes: number; largest: { name: string; bytes: number }[] }> {
  const dir = RUN_LOG_DIR();
  const out: { name: string; bytes: number }[] = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (!e.isFile() || !e.name.endsWith(".log")) continue;
    const st = await fs.lstat(path.join(dir, e.name)).catch(() => null);
    if (st) out.push({ name: e.name, bytes: st.blocks * 512 });
  }
  out.sort((a, b) => b.bytes - a.bytes);
  return { dir, files: out.length, bytes: out.reduce((s, f) => s + f.bytes, 0), largest: out.slice(0, 5) };
}
