// The box's memory, CPU and disk, read where this runs (the admin's box): cheap, and there with the admin down. The CPU's
// last minutes come from the stats history the genie-stats daemon keeps (a line a minute), so its graph is whole from
// the start; the samples taken here (every 2 s) make its last column.

import { closeSync, existsSync, openSync, readFileSync, readSync, statfsSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Box } from "./model.ts";

const read = (p: string) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return "";
  }
};

/** MemTotal and MemAvailable out of /proc/meminfo, in bytes. */
export function parseMeminfo(text: string): { total: number; available: number } {
  const kb = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? 0) * 1024;
  return { total: kb("MemTotal"), available: kb("MemAvailable") };
}

/** The busy and total jiffies of all CPUs, from /proc/stat's first line. */
export function parseStat(text: string): { busy: number; total: number } {
  const f = (/^cpu\s+(.*)$/m.exec(text)?.[1] ?? "").trim().split(/\s+/).map(Number);
  const total = f.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
  const idle = (f[3] ?? 0) + (f[4] ?? 0);
  return { busy: total - idle, total };
}

/** The root file system's size, free and used bytes (as df counts them), or null. */
export function readDisk(at = "/"): Box["disk"] {
  try {
    const s = statfsSync(at);
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize;
    const used = (s.blocks - s.bfree) * s.bsize;
    return total > 0 ? { total, free, used } : null;
  } catch {
    return null;
  }
}

/** The stats history: <repo>/.stats-history/history.jsonl, a line a minute ({"t": ms, "cpu": %, …}). */
const BESIDE = path.resolve(import.meta.dirname, "../../../.stats-history/history.jsonl");
export const HISTORY = process.env.COS_TUI_HISTORY ?? (existsSync(BESIDE) ? BESIDE : "/opt/project/.stats-history/history.jsonl");

/** The CPU of the last `minutes` minutes before `now` out of the history's lines: a value a minute, 0–1, NaN for none. */
export function cpuMinutes(text: string, now: number, minutes: number): number[] {
  const out: number[] = Array.from({ length: minutes }, () => Number.NaN);
  const from = now - minutes * 60_000;
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    let o: { t?: unknown; cpu?: unknown };
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof o.t !== "number" || typeof o.cpu !== "number" || o.t < from || o.t > now) continue;
    const i = Math.min(minutes - 1, Math.floor((o.t - from) / 60_000));
    out[i] = Math.max(0, Math.min(1, o.cpu / 100));
  }
  return out;
}

/** The last `bytes` of a file, from its last whole line; "" when it can't be read. */
function tail(file: string, bytes: number): string {
  let fd = -1;
  try {
    const size = statSync(file).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fd = openSync(file, "r");
    readSync(fd, buf, 0, len, size - len);
    const text = buf.toString("utf8");
    return len < size ? text.slice(text.indexOf("\n") + 1) : text;
  } catch {
    return "";
  } finally {
    if (fd >= 0) closeSync(fd);
  }
}

/** Minutes of history kept for the graph: more than its widest. */
const MINUTES = 90;

/**
 * A sampler of the box: each call adds a CPU sample (the share busy since the last call) and reads memory; the disk
 * every 30 s, the history every minute (its last 64 KB: about three hours).
 */
export function createBoxSampler(keep = 60, history = HISTORY, now = Date.now) {
  let last = parseStat(read("/proc/stat"));
  const cpu: number[] = [];
  let disk: Box["disk"] = null;
  let diskAt = Number.NEGATIVE_INFINITY;
  let minutes: number[] = [];
  let historyAt = Number.NEGATIVE_INFINITY;
  const cores = os.cpus().length;
  return (): Box => {
    const t = now();
    const s = parseStat(read("/proc/stat"));
    const dt = s.total - last.total;
    if (dt > 0) cpu.push(Math.max(0, Math.min(1, (s.busy - last.busy) / dt)));
    if (cpu.length > keep) cpu.splice(0, cpu.length - keep);
    last = s;
    if (t - diskAt >= 30_000) {
      disk = readDisk();
      diskAt = t;
    }
    if (t - historyAt >= 60_000) {
      const text = tail(history, 64 * 1024);
      minutes = text ? cpuMinutes(text, t, MINUTES) : [];
      historyAt = t;
    }
    const mem = parseMeminfo(read("/proc/meminfo"));
    return {
      memTotal: mem.total,
      memAvailable: mem.available,
      cpu: [...cpu],
      cpuMinutes: minutes,
      cores,
      load: os.loadavg()[0],
      disk,
      known: mem.total > 0,
    };
  };
}
