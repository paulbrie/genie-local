// Trimming the server's logs (#971) through the one root helper, ops/ft-logs-trim, installed as
// /usr/local/bin/ft-logs-trim and run with `sudo -n` through its line in ops/admin-supervisor.sudoers: never sudo
// for anything else. A trim is a dry run first, whose answer carries a confirmation for exactly that trim (single
// use, 10 minutes, the same person); the run needs it. Every run, done or refused, is recorded (who, when, what,
// bytes freed) in LOGS_TRIM_HISTORY (a JSON line each; /opt/project/.logs-trim/history.jsonl), besides the helper's
// own line in the system log (auth.notice, tag ft-logs-trim) and sudo's. No "server-only" import: the route tests
// run it under node.
//
// When the helper isn't installed (or isn't root's, or is older than this admin), trimming is unavailable and the
// page shows the one root command that installs it. A test instance (LOGS_TRIM_TEST_ROOT, never in production) runs
// this admin's own copy of the helper, as genie and without sudo, on a fake /var/log.

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import {
  HELPER_PATH,
  HELPER_VERSION,
  helperConstants,
  LOGS_FLOOR_DAYS,
  parseTrimOutput,
  trimArgs,
  trimKey,
  type TrimOutput,
  type TrimRequest,
} from "@/lib/server-logs-core";
import { logsRoot, testRoot } from "@/lib/server-logs";

/** This admin's own copy of the helper and the sudoers file (what the install command copies). */
export const opsDir = () => path.join(process.cwd(), "ops");
const historyFile = () => process.env.LOGS_TRIM_HISTORY || "/opt/project/.logs-trim/history.jsonl";

/** The root command that installs the helper and its sudoers line (the sudoers file checked with visudo first). */
export function installCommand(dir = opsDir()): string {
  const d = /^[A-Za-z0-9._/-]+$/.test(dir) ? dir : "/opt/project/admin/ops";
  return (
    `sudo sh -c 'visudo -cf ${d}/admin-supervisor.sudoers && ` +
    `install -o root -g root -m 0755 ${d}/ft-logs-trim ${HELPER_PATH} && ` +
    `install -o root -g root -m 0440 ${d}/admin-supervisor.sudoers /etc/sudoers.d/admin-supervisor'`
  );
}
export const REMOVE_COMMAND = `sudo rm -f ${HELPER_PATH}`;

export type HelperState =
  /** installed, root's, this version: trims go through sudo */
  | "ready"
  /** a test instance: this admin's copy, as genie, on the fake tree */
  | "test"
  | "missing"
  /** there, but not root's or writable by others: never run */
  | "unsafe"
  /** older than the interface this admin speaks */
  | "outdated";

export type HelperStatus = {
  state: HelperState;
  helper: string;
  version: number | null;
  floorDays: number;
  /** The installed helper's floor isn't this admin's (it enforces its own). */
  floorDiffers: boolean;
  /** The installed helper isn't this admin's copy (another version of it): it still works, a reinstall brings this one. */
  differs: boolean;
  why: string | null;
  install: string;
  remove: string;
  /** Where its changes happen: /var/log, or a test's fake tree. */
  root: string;
};

const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

let statusCache: { at: number; value: HelperStatus } | null = null;

export async function helperStatus(fresh = false): Promise<HelperStatus> {
  if (!fresh && statusCache && Date.now() - statusCache.at < 30_000) return statusCache.value;
  const value = await readStatus();
  statusCache = { at: Date.now(), value };
  return value;
}

async function readStatus(): Promise<HelperStatus> {
  const base = { helper: HELPER_PATH, install: installCommand(), remove: REMOVE_COMMAND, root: logsRoot(), floorDiffers: false, differs: false, why: null };
  const own = await fs.readFile(path.join(opsDir(), "ft-logs-trim"), "utf8").catch(() => null);
  if (testRoot()) {
    const c = helperConstants(own ?? "");
    return { ...base, helper: path.join(opsDir(), "ft-logs-trim"), state: "test", version: c.version, floorDays: c.floorDays ?? LOGS_FLOOR_DAYS, floorDiffers: c.floorDays !== LOGS_FLOOR_DAYS };
  }
  const st = await fs.stat(HELPER_PATH).catch(() => null);
  if (!st) return { ...base, state: "missing", version: null, floorDays: LOGS_FLOOR_DAYS, why: `${HELPER_PATH} isn't installed` };
  if (!st.isFile() || st.uid !== 0 || (st.mode & 0o022) !== 0) {
    return { ...base, state: "unsafe", version: null, floorDays: LOGS_FLOOR_DAYS, why: `${HELPER_PATH} must be root's and writable by root only: it isn't, so it is never run` };
  }
  // (0755: anyone may read it, so its version and floor are read here without sudo)
  const text = await fs.readFile(HELPER_PATH, "utf8").catch(() => "");
  const c = helperConstants(text);
  const floorDays = c.floorDays ?? LOGS_FLOOR_DAYS;
  const shared = { ...base, version: c.version, floorDays, floorDiffers: floorDays !== LOGS_FLOOR_DAYS, differs: own !== null && sha(own) !== sha(text) };
  if (c.version === null || c.version < HELPER_VERSION) {
    return { ...shared, state: "outdated", why: `the installed helper is version ${c.version ?? "?"}; this admin needs ${HELPER_VERSION}` };
  }
  return { ...shared, state: "ready" };
}

export type HelperRun = { code: number; out: TrimOutput; stderr: string; sudoRefused: boolean };

/** The helper with these arguments: through sudo when installed, this admin's copy on the fake tree in a test instance. */
export async function runHelper(args: string[]): Promise<HelperRun> {
  const test = testRoot();
  const [cmd, argv, env]: [string, string[], NodeJS.ProcessEnv] = test
    ? ["bash", [path.join(opsDir(), "ft-logs-trim"), ...args], { NODE_ENV: process.env.NODE_ENV, PATH: "/usr/bin:/bin", LOGS_TRIM_TEST_ROOT: test }]
    : ["sudo", ["-n", HELPER_PATH, ...args], { NODE_ENV: process.env.NODE_ENV, PATH: "/usr/bin:/bin" }];
  return new Promise((resolve) => {
    execFile(cmd, argv, { timeout: 120_000, maxBuffer: 8 * 1024 * 1024, env }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
      const errText = String(stderr ?? "");
      resolve({
        code,
        out: parseTrimOutput(String(stdout ?? "")),
        stderr: errText.slice(0, 2000),
        sudoRefused: !test && /a password is required|is not allowed to|not in the sudoers|may not run sudo/.test(errText),
      });
    });
  });
}

// ── a dry run's confirmation ─────────────────────────────────────────────────────────────────────────────────────

const CONFIRM_MS = 10 * 60_000;
const g = globalThis as { __logsTrimConfirms?: Map<string, { key: string; sub: string; until: number }>; __logsTrimBusy?: boolean };
const confirms = (g.__logsTrimConfirms ??= new Map());

export function issueConfirm(req: TrimRequest, sub: string, now = Date.now()): string {
  for (const [id, c] of confirms) if (c.until < now) confirms.delete(id);
  const id = randomUUID();
  confirms.set(id, { key: trimKey(req), sub, until: now + CONFIRM_MS });
  return id;
}

/** Whether `id` confirms this very trim for this person (used up either way). */
export function takeConfirm(id: unknown, req: TrimRequest, sub: string, now = Date.now()): boolean {
  if (typeof id !== "string") return false;
  const c = confirms.get(id);
  if (!c) return false;
  confirms.delete(id);
  return c.until >= now && c.sub === sub && c.key === trimKey(req);
}

// ── a trim ───────────────────────────────────────────────────────────────────────────────────────────────────────

export type TrimRecord = {
  at: string;
  /** The session's subject: "admin" (the password login) or "user:<email>". */
  by: string;
  action: TrimRequest["action"];
  args: Record<string, unknown>;
  ok: boolean;
  freed: number;
  files: number;
  kept: number;
  error: string | null;
  /** On a test instance's fake tree. */
  test: boolean;
};

export type TrimAnswer =
  | { ok: true; dryRun: boolean; output: TrimOutput; confirmId: string | null; record: TrimRecord | null }
  | { ok: false; status: number; error: string; output?: TrimOutput; sudoRefused?: boolean; record?: TrimRecord | null };

function argsOf(req: TrimRequest): Record<string, unknown> {
  if (req.action === "journal-vacuum") return { keepDays: req.keepDays, maxSize: req.maxSize };
  if (req.action === "delete-rotated") return { paths: req.paths };
  return { path: req.path };
}

/** A dry run (which issues the confirmation), or the run a confirmation allows; one trim at a time. */
export async function trim(req: TrimRequest, dryRun: boolean, sub: string, confirmId?: unknown): Promise<TrimAnswer> {
  const status = await helperStatus();
  if (status.state !== "ready" && status.state !== "test") {
    return { ok: false, status: 409, error: `trimming is unavailable: ${status.why ?? status.state}` };
  }
  if (!dryRun && !takeConfirm(confirmId, req, sub)) {
    return { ok: false, status: 409, error: "run the dry run first, then confirm it (a confirmation is for that one trim, within 10 minutes)" };
  }
  if (g.__logsTrimBusy) return { ok: false, status: 409, error: "another trim is running" };
  g.__logsTrimBusy = true;
  try {
    const r = await runHelper(trimArgs(req, status.root, dryRun));
    const ok = r.code === 0 && !r.out.error;
    const error = ok
      ? null
      : r.sudoRefused
        ? "sudo refused: the sudoers line for ft-logs-trim isn't installed on this server"
        : (r.out.error ?? (r.stderr.trim() || `the helper failed (exit ${r.code})`));
    let record: TrimRecord | null = null;
    if (!dryRun) {
      const removed = r.out.lines.filter((l) => l.kind !== "keep");
      record = {
        at: new Date().toISOString(),
        by: sub,
        action: req.action,
        args: argsOf(req),
        ok,
        freed: r.out.total?.bytes ?? removed.reduce((s, l) => s + l.bytes, 0),
        files: r.out.total?.count ?? removed.length,
        kept: r.out.lines.filter((l) => l.kind === "keep").length,
        error,
        test: status.state === "test",
      };
      await appendHistory(record);
      if (ok) statusCache = null;
    }
    if (!ok) return { ok: false, status: r.sudoRefused ? 503 : r.code === 2 ? 400 : 500, error: error!, output: r.out, sudoRefused: r.sudoRefused, record };
    return { ok: true, dryRun, output: r.out, confirmId: dryRun ? issueConfirm(req, sub) : null, record };
  } finally {
    g.__logsTrimBusy = false;
  }
}

// ── the record ───────────────────────────────────────────────────────────────────────────────────────────────────

export async function appendHistory(rec: TrimRecord): Promise<void> {
  const file = historyFile();
  try {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.appendFile(file, `${JSON.stringify(rec)}\n`, { mode: 0o600 });
  } catch (e) {
    console.error(`[logs] couldn't record a trim in ${file}: ${(e as Error).message}`);
  }
}

/** The last trims, newest first (the file's last 256 KB). */
export async function readHistory(limit = 50): Promise<TrimRecord[]> {
  let text = "";
  try {
    const h = await fs.open(historyFile(), "r");
    try {
      const { size } = await h.stat();
      const n = Math.min(size, 256 * 1024);
      const buf = Buffer.alloc(n);
      await h.read(buf, 0, n, size - n);
      text = buf.toString("utf8");
      if (size > n) text = text.slice(text.indexOf("\n") + 1);
    } finally {
      await h.close();
    }
  } catch {
    return [];
  }
  const out: TrimRecord[] = [];
  for (const line of text.split("\n").reverse()) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as TrimRecord;
      if (r && typeof r.at === "string" && typeof r.by === "string") out.push(r);
    } catch {
      /* a torn line */
    }
    if (out.length >= limit) break;
  }
  return out;
}
