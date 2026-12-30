// The Logs page's server logs (#971): the journal, /var/log, and trimming them through the root helper
// ops/ft-logs-trim. What is pure lives here, so server-logs-core.test.ts pins it down: the floor and the allow-lists
// (the same as the helper's: the test reads them out of the script), names and their rotations, the paths a reader may
// ask for, the journal's query, the trims the page may ask for and the helper's answer.

/**
 * The floor: the last 30 days of the journal and of every rotated log (auth.log's among them) are never removed. The
 * helper has its own copy (FLOOR_DAYS in ops/ft-logs-trim, which it enforces); server-logs-core.test.ts fails when
 * they differ, and the page says so when the installed helper's differs from this one.
 */
export const LOGS_FLOOR_DAYS = 30;
/** A live log is emptied only over this (10 MiB): never a small, fresh one. TRUNCATE_MIN_BYTES in the helper. */
export const TRUNCATE_MIN_BYTES = 10 * 1024 * 1024;
/** The folders of /var/log whose rotated logs may be removed, besides /var/log itself. SUBDIRS in the helper. */
export const LOG_SUBDIRS = [
  "apt", "nginx", "postgresql", "unattended-upgrades", "letsencrypt", "apache2", "mysql", "redis", "installer",
  "dist-upgrade", "landscape",
] as const;
/**
 * The live logs that may be emptied in place: each written in append mode by its writer (rsyslog, nginx), so it goes
 * on writing at the start, and syslog and kern.log are copies of what the journal holds. TRUNCATE_ALLOW in the helper.
 */
export const TRUNCATE_ALLOW = ["syslog", "kern.log", "mail.log", "nginx/access.log", "nginx/error.log"] as const;
/** Never emptied, whatever the list above says (the helper refuses them by name too). TRUNCATE_NEVER in the helper. */
export const TRUNCATE_NEVER = ["auth.log", "wtmp", "btmp", "lastlog", "faillog"] as const;

export const HELPER_PATH = "/usr/local/bin/ft-logs-trim";
/** The helper's interface this admin speaks (VERSION in the script): an installed one older than this is refused. */
export const HELPER_VERSION = 1;
export const DAY_MS = 86_400_000;

// ── names ────────────────────────────────────────────────────────────────────────────────────────────────────────

export type Compression = "gz" | "xz" | "bz2" | "zst";

/** The helper's rule for a rotated log's name (ROTATED_RE): name.N, name.N.gz|xz|bz2|zst, name-YYYYMMDD[.gz…]. */
const ROTATED_RE = /^([A-Za-z0-9][A-Za-z0-9._+@-]*?)(?:\.([0-9]{1,3})|-([0-9]{8}))(?:\.(gz|xz|bz2|zst))?$/;
const COMPRESSED_RE = /\.(gz|xz|bz2|zst)$/;

export type Rotation = {
  /** The live file's name this one belongs with: `syslog` for `syslog.2.gz`, the name itself for a live file. */
  base: string;
  rotated: boolean;
  /** `.N`'s N, or null (a live file, or a dated rotation). */
  index: number | null;
  /** A dated rotation's YYYYMMDD. */
  date: string | null;
  compression: Compression | null;
};

export function rotationOf(name: string): Rotation {
  const m = ROTATED_RE.exec(name);
  if (m) {
    return {
      base: m[1],
      rotated: true,
      index: m[2] !== undefined ? Number(m[2]) : null,
      date: m[3] ?? null,
      compression: (m[4] as Compression | undefined) ?? null,
    };
  }
  return { base: name, rotated: false, index: null, date: null, compression: (COMPRESSED_RE.exec(name)?.[1] as Compression | undefined) ?? null };
}

/** Order within a group: the live file, then .0, .1, .2… (newest to oldest), then dated ones newest first. */
export function rotationOrder(a: Rotation, b: Rotation): number {
  const rank = (r: Rotation) => (!r.rotated ? 0 : r.index !== null ? 1 : 2);
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (a.index !== null && b.index !== null) return a.index - b.index;
  if (a.date && b.date) return b.date.localeCompare(a.date);
  return 0;
}

/** Logs kept in a binary format: login records (shown decoded by `last` when it can), sysstat's data, the journal. */
export function binaryKind(rel: string): "logins" | "lastlog" | "sysstat" | "journal" | null {
  const name = rel.slice(rel.lastIndexOf("/") + 1);
  const { base, compression } = rotationOf(name);
  if (rel === "journal" || rel.startsWith("journal/")) return "journal";
  if ((base === "wtmp" || base === "btmp") && !rel.includes("/")) return compression ? null : "logins";
  if ((base === "lastlog" || base === "faillog") && !rel.includes("/")) return "lastlog";
  if (/^sysstat\/sa[0-9]{2}$/.test(rel)) return "sysstat";
  return null;
}

// ── paths a reader may ask for ───────────────────────────────────────────────────────────────────────────────────

/** One segment of a path under /var/log as the page lists it: no `.`, `..`, hidden names, separators or odd bytes. */
const SEGMENT_RE = /^[A-Za-z0-9_@+][A-Za-z0-9._+@~:,=-]{0,254}$/;
export const MAX_DEPTH = 4;

/** A listed file's id (its path relative to the root), checked: null when it isn't one the page could have listed. */
export function checkRel(rel: unknown): string | null {
  if (typeof rel !== "string" || rel.length === 0 || rel.length > 1024) return null;
  const parts = rel.split("/");
  if (parts.length > MAX_DEPTH) return null;
  for (const p of parts) if (!SEGMENT_RE.test(p)) return null;
  return rel;
}

/** Whether the helper would take this file for delete-rotated (before the floor): a rotated name, in a known folder. */
export function isDeletableRotation(rel: string): boolean {
  if (checkRel(rel) === null) return false;
  const parts = rel.split("/");
  if (parts.length > 2) return false;
  if (parts.length === 2 && !(LOG_SUBDIRS as readonly string[]).includes(parts[0])) return false;
  const name = parts[parts.length - 1];
  return /^[A-Za-z0-9][A-Za-z0-9._+@-]*$/.test(name) && rotationOf(name).rotated;
}

export function isTruncatable(rel: string): boolean {
  const name = rel.slice(rel.lastIndexOf("/") + 1);
  if ((TRUNCATE_NEVER as readonly string[]).includes(rel) || (TRUNCATE_NEVER as readonly string[]).includes(name)) return false;
  return (TRUNCATE_ALLOW as readonly string[]).includes(rel);
}

/** Older than the floor: last written more than LOGS_FLOOR_DAYS days before `now`. */
export function pastFloor(mtimeMs: number, now: number, floorDays = LOGS_FLOOR_DAYS): boolean {
  return Math.floor(mtimeMs / 1000) < Math.floor(now / 1000) - floorDays * 86_400;
}

// ── the journal's files ──────────────────────────────────────────────────────────────────────────────────────────

const JOURNAL_ACTIVE_RE = /^(system|user-[0-9]+)\.journal$/;
const JOURNAL_ARCHIVED_RE = /^(system|user-[0-9]+)@[0-9a-f]{32}-[0-9a-f]{16}-([0-9a-f]{16})\.journal$/;
const JOURNAL_CORRUPT_RE = /^(system|user-[0-9]+)@[0-9a-f]{16}-[0-9a-f]{16}\.journal~$/;

export type JournalFileKind = "active" | "archived" | "other";

/** What a file in /var/log/journal/<machine id>/ is: whose (system, user-1000), and whether it may be removed. */
export function journalFileOf(name: string): { kind: JournalFileKind; owner: string | null; headMs: number | null } {
  let m = JOURNAL_ACTIVE_RE.exec(name);
  if (m) return { kind: "active", owner: m[1], headMs: null };
  m = JOURNAL_ARCHIVED_RE.exec(name);
  if (m) {
    // (the name's last part is its first entry's time, in microseconds)
    const us = Number.parseInt(m[2], 16);
    return { kind: "archived", owner: m[1], headMs: Number.isFinite(us) && us > 0 ? Math.floor(us / 1000) : null };
  }
  m = JOURNAL_CORRUPT_RE.exec(name);
  if (m) return { kind: "archived", owner: m[1], headMs: null };
  return { kind: "other", owner: null, headMs: null };
}

export type JournalFile = { rel: string; name: string; kind: JournalFileKind; owner: string | null; bytes: number; mtimeMs: number; headMs: number | null };

export type VacuumLimits = { keepDays?: number; maxSizeBytes?: number };

/**
 * What journal-vacuum would remove: the helper's rule, for the page's estimate (the dry run is the helper's own word).
 * Oldest first by last write; an archived file older than the floor goes when it is older than keepDays or while the
 * journal is over maxSizeBytes; active files and those of the last floorDays days never.
 */
export function vacuumPlan(files: JournalFile[], limits: VacuumLimits, now: number, floorDays = LOGS_FLOOR_DAYS): { remove: JournalFile[]; bytes: number } {
  let usage = files.reduce((s, f) => s + f.bytes, 0);
  const keepCut = limits.keepDays !== undefined ? Math.floor(now / 1000) - limits.keepDays * 86_400 : null;
  const remove: JournalFile[] = [];
  let bytes = 0;
  const sorted = [...files].sort((a, b) => Math.floor(a.mtimeMs / 1000) - Math.floor(b.mtimeMs / 1000));
  for (const f of sorted) {
    if (f.kind !== "archived" || !pastFloor(f.mtimeMs, now, floorDays)) continue;
    const old = keepCut !== null && Math.floor(f.mtimeMs / 1000) < keepCut;
    const over = limits.maxSizeBytes !== undefined && usage > limits.maxSizeBytes;
    if (!old && !over) continue;
    remove.push(f);
    usage -= f.bytes;
    bytes += f.bytes;
  }
  return { remove, bytes };
}

/** journald's own word on its size and limit: "System Journal (/var/log/journal/…) is 3.9G, max 4.0G, 22.2M free." */
export function journaldLimitOf(message: string): { which: "System" | "Runtime"; used: string; max: string; free: string } | null {
  const m = /^(System|Runtime) Journal \(.+\) is ([0-9.]+[BKMGTPE]?), max ([0-9.]+[BKMGTPE]?), ([0-9.]+[BKMGTPE]?) free\.$/.exec(message.trim());
  return m ? { which: m[1] as "System" | "Runtime", used: m[2], max: m[3], free: m[4] } : null;
}

// ── the journal's query ──────────────────────────────────────────────────────────────────────────────────────────

export type JournalScope = "all" | "system" | "user";
export type JournalQuery = {
  scope: JournalScope;
  unit: string | null;
  /** Unix seconds. */
  since: number | null;
  until: number | null;
  /** 0 (emerg) … 7 (debug): this and more important. */
  priority: number | null;
  q: string | null;
  cursor: string | null;
  limit: number;
};

export const JOURNAL_PAGE = 200;
const UNIT_RE = /^[A-Za-z0-9][A-Za-z0-9:_.@\\-]{0,254}$/;
const CURSOR_RE = /^[A-Za-z0-9=;_-]{1,512}$/;

export function isUnitName(v: unknown): v is string {
  return typeof v === "string" && UNIT_RE.test(v);
}

/** The journal view's query string, checked: an error in plain words for anything the page wouldn't send. */
export function parseJournalQuery(p: URLSearchParams): JournalQuery | { error: string } {
  const scope = (p.get("scope") ?? "all") as JournalScope;
  if (!["all", "system", "user"].includes(scope)) return { error: "scope is all, system or user" };
  const unit = p.get("unit") || null;
  if (unit !== null && !isUnitName(unit)) return { error: "not a unit name" };
  if (unit !== null && scope === "all") return { error: "a unit needs its scope: system or user" };
  const num = (k: string, min: number, max: number): number | null | undefined => {
    const v = p.get(k);
    if (v === null || v === "") return null;
    if (!/^[0-9]{1,12}$/.test(v)) return undefined;
    const n = Number(v);
    return n >= min && n <= max ? n : undefined;
  };
  const since = num("since", 0, 99_999_999_999);
  const until = num("until", 0, 99_999_999_999);
  if (since === undefined || until === undefined) return { error: "since and until are unix seconds" };
  if (since !== null && until !== null && since > until) return { error: "since is after until" };
  const priority = num("priority", 0, 7);
  if (priority === undefined) return { error: "priority is 0 to 7" };
  const q = (p.get("q") ?? "").trim() || null;
  if (q !== null && (q.length > 200 || /[\u0000-\u001f\u007f]/.test(q))) return { error: "the filter is plain text, up to 200 characters" };
  const cursor = p.get("cursor") || null;
  if (cursor !== null && !CURSOR_RE.test(cursor)) return { error: "not a journal cursor" };
  const limit = num("limit", 1, 1000);
  if (limit === undefined) return { error: "limit is 1 to 1000" };
  return { scope, unit, since, until, priority, q, cursor, limit: limit ?? JOURNAL_PAGE };
}

/** PCRE's special characters escaped: the filter is text, not a pattern. */
export function grepLiteral(q: string): string {
  return q.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

export const JOURNAL_FIELDS = "MESSAGE,PRIORITY,_SYSTEMD_UNIT,_SYSTEMD_USER_UNIT,SYSLOG_IDENTIFIER,_COMM,_PID";

/** journalctl's arguments for a query: newest first, one page, JSON with only the fields the page shows. */
export function journalArgs(q: JournalQuery): string[] {
  const a = ["--no-pager", "--quiet", "--output=json", "--all", "--reverse", `--lines=${q.limit}`, `--output-fields=${JOURNAL_FIELDS}`];
  if (q.scope === "system") a.push("--system");
  if (q.scope === "user") a.push("--user");
  if (q.unit) a.push(q.scope === "user" ? `--user-unit=${q.unit}` : `--unit=${q.unit}`);
  if (q.since !== null) a.push(`--since=@${q.since}`);
  if (q.until !== null) a.push(`--until=@${q.until}`);
  if (q.priority !== null) a.push(`--priority=${q.priority}`);
  if (q.q) a.push(`--grep=${grepLiteral(q.q)}`, "--case-sensitive=false");
  if (q.cursor) a.push(`--after-cursor=${q.cursor}`);
  return a;
}

export type JournalEntry = {
  cursor: string;
  /** ms since the epoch */
  at: number;
  priority: number | null;
  /** The unit (a user unit as such), else the program's name. */
  source: string;
  user: boolean;
  pid: number | null;
  message: string;
};

const MESSAGE_MAX = 8192;

/** ANSI colours and other control characters out (tabs and newlines stay): a log line is shown as text. */
export function cleanText(s: string): string {
  return s
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

function fieldText(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (Array.isArray(v) && v.every((n) => typeof n === "number")) return Buffer.from(v as number[]).toString("utf8");
  return null;
}

/** One line of `journalctl -o json`; null when it isn't an entry. */
export function journalEntryOf(line: string): JournalEntry | null {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(line);
  } catch {
    return null;
  }
  if (!o || typeof o !== "object") return null;
  const cursor = typeof o.__CURSOR === "string" ? o.__CURSOR : null;
  const us = typeof o.__REALTIME_TIMESTAMP === "string" ? Number(o.__REALTIME_TIMESTAMP) : NaN;
  if (!cursor || !Number.isFinite(us)) return null;
  const userUnit = fieldText(o._SYSTEMD_USER_UNIT);
  const unit = fieldText(o._SYSTEMD_UNIT);
  const ident = fieldText(o.SYSLOG_IDENTIFIER) ?? fieldText(o._COMM);
  const user = !!userUnit && (unit ?? "").startsWith("user@");
  const prio = Number(fieldText(o.PRIORITY) ?? NaN);
  const pid = Number(fieldText(o._PID) ?? NaN);
  let message = fieldText(o.MESSAGE) ?? (o.MESSAGE === null ? "(a field too large to show)" : "");
  message = cleanText(message);
  if (message.length > MESSAGE_MAX) message = `${message.slice(0, MESSAGE_MAX)}… (${message.length - MESSAGE_MAX} more characters)`;
  return {
    cursor,
    at: Math.floor(us / 1000),
    priority: Number.isInteger(prio) && prio >= 0 && prio <= 7 ? prio : null,
    source: (user ? userUnit : unit && unit !== "init.scope" ? unit : null) ?? ident ?? "kernel",
    user,
    pid: Number.isInteger(pid) && pid > 0 ? pid : null,
    message,
  };
}

/** Which unit an entry counts for in "the biggest units": the user unit, the system unit, else the program. */
export function unitKeyOf(o: Record<string, unknown>): string {
  const userUnit = fieldText(o._SYSTEMD_USER_UNIT);
  const unit = fieldText(o._SYSTEMD_UNIT);
  if (userUnit && (unit ?? "").startsWith("user@")) return `user: ${collapseUnit(userUnit)}`;
  if (unit) return collapseUnit(unit);
  return fieldText(o.SYSLOG_IDENTIFIER) ?? "kernel";
}

/** Units made one per run (session-123.scope, run-r1a2….scope, admin-deploy-17.scope) counted as one. */
export function collapseUnit(unit: string): string {
  return unit
    .replace(/^session-[0-9]+\.scope$/, "session-*.scope")
    .replace(/-[0-9]+(\.(?:scope|service))$/, "-*$1")
    .replace(/[0-9a-f]{8,}(?:-[0-9a-f]+)*/g, "*");
}

/** The unit list for the picker: one-off units out (sessions, runs), sorted, at most `max`. */
export function pickerUnits(units: string[], max = 600): string[] {
  const out = new Set<string>();
  for (const u of units) {
    if (!isUnitName(u)) continue;
    if (/^session-[0-9]+\.scope$/.test(u) || /^run-[ru][0-9a-f]+\.(scope|service)$/.test(u)) continue;
    out.add(u);
  }
  return [...out].sort().slice(0, max);
}

// ── trims ────────────────────────────────────────────────────────────────────────────────────────────────────────

export type TrimRequest =
  | { action: "journal-vacuum"; keepDays: number | null; maxSize: string | null }
  | { action: "delete-rotated"; paths: string[] }
  | { action: "truncate"; path: string };

export const MAX_TRIM_PATHS = 500;
const SIZE_RE = /^([0-9]{1,6})([KMGT]?)$/;

export function sizeBytes(size: string): number | null {
  const m = SIZE_RE.exec(size);
  if (!m) return null;
  const n = Number(m[1]) * 1024 ** ["", "K", "M", "G", "T"].indexOf(m[2]);
  return n > 0 ? n : null;
}

/** A trim the page asks for, checked as the helper will (it checks again): an error in plain words otherwise. */
export function parseTrimRequest(body: unknown, floorDays = LOGS_FLOOR_DAYS): TrimRequest | { error: string } {
  if (!body || typeof body !== "object") return { error: "a trim is an object" };
  const b = body as Record<string, unknown>;
  if (b.action === "journal-vacuum") {
    const keepDays = b.keepDays === undefined || b.keepDays === null || b.keepDays === "" ? null : Number(b.keepDays);
    if (keepDays !== null && (!Number.isInteger(keepDays) || keepDays > 36_500)) return { error: "keep days is a whole number of days" };
    if (keepDays !== null && keepDays < floorDays) return { error: `the journal's last ${floorDays} days are always kept` };
    const maxSize = typeof b.maxSize === "string" && b.maxSize.trim() ? b.maxSize.trim().toUpperCase() : null;
    if (maxSize !== null && sizeBytes(maxSize) === null) return { error: "the size is a number and K, M, G or T (500M, 2G)" };
    if (keepDays === null && maxSize === null) return { error: "say how many days to keep, or the size to keep it under" };
    return { action: "journal-vacuum", keepDays, maxSize };
  }
  if (b.action === "delete-rotated") {
    if (!Array.isArray(b.paths) || b.paths.length === 0) return { error: "no files chosen" };
    if (b.paths.length > MAX_TRIM_PATHS) return { error: `at most ${MAX_TRIM_PATHS} files at a time` };
    const paths: string[] = [];
    for (const p of b.paths) {
      if (typeof p !== "string" || !isDeletableRotation(p)) return { error: `not a rotated log that may be removed: ${String(p).slice(0, 200)}` };
      if (!paths.includes(p)) paths.push(p);
    }
    return { action: "delete-rotated", paths };
  }
  if (b.action === "truncate") {
    if (typeof b.path !== "string" || checkRel(b.path) === null || !isTruncatable(b.path)) return { error: `only ${TRUNCATE_ALLOW.join(", ")} may be emptied` };
    return { action: "truncate", path: b.path };
  }
  return { error: "the action is journal-vacuum, delete-rotated or truncate" };
}

/** The helper's arguments for a trim, the paths made absolute under `root`. */
export function trimArgs(req: TrimRequest, root: string, dryRun: boolean): string[] {
  const a = dryRun ? ["--dry-run"] : [];
  if (req.action === "journal-vacuum") {
    a.push("journal-vacuum");
    if (req.keepDays !== null) a.push("--keep-days", String(req.keepDays));
    if (req.maxSize !== null) a.push("--max-size", req.maxSize);
  } else if (req.action === "delete-rotated") {
    a.push("delete-rotated", ...req.paths.map((p) => `${root}/${p}`));
  } else {
    a.push("truncate", `${root}/${req.path}`);
  }
  return a;
}

/** The same trim, as one string: a dry run's confirmation is for exactly this one. */
export function trimKey(req: TrimRequest): string {
  if (req.action === "journal-vacuum") return `journal-vacuum ${req.keepDays ?? "-"} ${req.maxSize ?? "-"}`;
  if (req.action === "delete-rotated") return `delete-rotated ${[...req.paths].sort().join(" ")}`;
  return `truncate ${req.path}`;
}

export type TrimLine = { kind: "remove" | "truncate" | "keep"; bytes: number; path: string; reason: string | null };
export type HelperInfo = { root: string; truncateMin: number; subdirs: string[]; truncateAllow: string[]; truncateNever: string[] };
export type TrimOutput = {
  version: number | null;
  floorDays: number | null;
  mode: "dry-run" | "run" | "info" | null;
  action: string | null;
  lines: TrimLine[];
  total: { bytes: number; count: number } | null;
  record: string | null;
  error: string | null;
  info: HelperInfo | null;
};

/** The helper's tab-separated answer (its header documents the lines). Unknown lines are skipped. */
export function parseTrimOutput(stdout: string): TrimOutput {
  const out: TrimOutput = { version: null, floorDays: null, mode: null, action: null, lines: [], total: null, record: null, error: null, info: null };
  const info: Partial<HelperInfo> = {};
  for (const raw of stdout.split("\n")) {
    const f = raw.split("\t");
    const int = (s: string | undefined) => (s !== undefined && /^[0-9]{1,18}$/.test(s) ? Number(s) : null);
    switch (f[0]) {
      case "ft-logs-trim":
        out.version = int(f[1]);
        out.floorDays = int(f[2]?.replace(/^floor-days=/, ""));
        out.mode = (["dry-run", "run", "info"].find((m) => f[3] === `mode=${m}`) as TrimOutput["mode"]) ?? null;
        out.action = f[4]?.startsWith("action=") ? f[4].slice(7) : null;
        break;
      case "remove":
      case "truncate":
      case "keep": {
        const bytes = int(f[1]);
        if (bytes === null || !f[2]) break;
        out.lines.push({ kind: f[0], bytes, path: f[2], reason: f[0] === "keep" ? (f[3] ?? null) : null });
        break;
      }
      case "total": {
        const bytes = int(f[1]);
        const count = int(f[2]);
        if (bytes !== null && count !== null) out.total = { bytes, count };
        break;
      }
      case "record":
        out.record = f.slice(1).join("\t");
        break;
      case "error":
        out.error = f.slice(1).join("\t");
        break;
      case "root":
        info.root = f[1];
        break;
      case "truncate-min":
        info.truncateMin = int(f[1]) ?? undefined;
        break;
      case "subdirs":
        info.subdirs = f.slice(1);
        break;
      case "truncate-allow":
        info.truncateAllow = f.slice(1);
        break;
      case "truncate-never":
        info.truncateNever = f.slice(1);
        break;
    }
  }
  if (info.root !== undefined && info.truncateMin !== undefined && info.subdirs && info.truncateAllow && info.truncateNever) out.info = info as HelperInfo;
  return out;
}

/** The constants a helper's text sets (readonly NAME=value), for the installed one's version and floor. */
export function helperConstants(script: string): { version: number | null; floorDays: number | null } {
  const num = (k: string) => {
    const m = new RegExp(`^readonly ${k}=([0-9]+)$`, "m").exec(script);
    return m ? Number(m[1]) : null;
  };
  return { version: num("VERSION"), floorDays: num("FLOOR_DAYS") };
}

/** What a kept file's reason means, for the dry run's list. */
export const KEEP_REASONS: Record<string, string> = {
  floor: `written in the last ${LOGS_FLOOR_DAYS} days (the floor)`,
  active: "the journal's active file",
  limit: "within what you asked to keep",
  missing: "no longer there",
  changed: "changed since it was checked",
  other: "not a journal file",
  "too-small": `under ${TRUNCATE_MIN_BYTES / 1024 / 1024} MB`,
};

/** "admin" for the shared password login, the email for someone signed in with Genie. */
export function whoOf(sub: string): string {
  return sub.startsWith("user:") ? sub.slice(5) || "?" : sub === "admin" ? "admin (password login)" : sub;
}
