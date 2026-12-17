// The box's block, to read in a glance: a row each for CPU, memory and the root disk, in columns that don't move as the
// numbers change: the name, the share, a graph (CPU: the last minutes) or a bar, and in words what that leaves ("load
// 1.6", "17.8 GB free"). Quiet: the text's own colours while all is well; yellow from 75 %, red from 90 % (sp's
// thresholds), the share and the bar alike. Pure, so stats.test.ts runs it directly; app.ts draws it.

import { gb } from "./format.ts";
import type { Box } from "./model.ts";

export type Level = "ok" | "warn" | "bad";

/** The level of a share (0–1): yellow from 75 %, red from 90 %. */
export const levelOf = (share: number): Level => (share >= 0.9 ? "bad" : share >= 0.75 ? "warn" : "ok");

const clamp = (v: number) => Math.max(0, Math.min(1, v));

/** A share as the rows show it, always four columns: "  7%", " 39%", "100%". */
export const pct = (share: number) => `${Math.round(clamp(share) * 100)}%`.padStart(4);

/** The graph's steps, lowest first: the lowest is drawn for nothing too, so the graph is a whole line from the start. */
export const SPARK = "▁▂▃▄▅▆▇█";

/** A graph cell: its glyph, and its level (null: no value there, drawn as the faint baseline). */
export type GraphCell = { ch: string; level: Level | null };

/** `values` (0–1, NaN for none) as `width` cells, the latest at the right; the left filled with the baseline. */
export function graphCells(values: readonly number[], width: number): GraphCell[] {
  const shown = values.slice(-width);
  const out: GraphCell[] = Array.from({ length: width - shown.length }, () => ({ ch: SPARK[0], level: null }));
  for (const v of shown) {
    if (!Number.isFinite(v)) out.push({ ch: SPARK[0], level: null });
    else out.push({ ch: SPARK[Math.min(SPARK.length - 1, Math.round(clamp(v) * (SPARK.length - 1)))], level: levelOf(v) });
  }
  return out;
}

/**
 * What the CPU graph shows in `width` columns: a column a minute from the stats history when it has the last minutes,
 * its last column the samples of this last minute; else the samples taken here (every 2 s), as many as there are.
 */
export function cpuSeries(b: Pick<Box, "cpu" | "cpuMinutes">, width: number): { values: number[]; perMinute: boolean } {
  const minutes = b.cpuMinutes.slice(-width);
  const known = minutes.filter(Number.isFinite).length;
  if (known >= Math.min(5, width)) {
    const recent = b.cpu.slice(-30);
    const now = recent.length ? recent.reduce((a, v) => a + v, 0) / recent.length : Number.NaN;
    return { values: [...minutes.slice(1 - width), now], perMinute: true };
  }
  return { values: b.cpu.slice(-width), perMinute: false };
}

/** A bar of `width` cells: how many are the used part. At least one for anything used, never all but for all. */
export function barCells(share: number, width: number): number {
  const s = clamp(share);
  if (s <= 0) return 0;
  if (s >= 1) return width;
  return Math.max(1, Math.min(width - 1, Math.round(s * width)));
}

export type BoxRow = {
  label: string;
  share: number;
  level: Level;
  /** what it leaves, in words */
  words: string;
  /** the CPU's graph; null for a bar */
  graph: GraphCell[] | null;
};

/** The parts' widths on a row of `width` columns: the label, the share, the graph or bar, the words. */
export function boxColumns(width: number, words: readonly string[]): { label: number; share: number; meter: number; words: number } {
  const label = 7;
  const share = 4;
  const wordsW = Math.max(0, ...words.map((w) => w.length));
  const meter = width - label - share - 2 - (wordsW ? wordsW + 2 : 0);
  // short of room, the words go before the graph does
  if (meter < 6) return { label, share, meter: Math.max(0, width - label - share - 2), words: 0 };
  return { label, share, meter, words: wordsW };
}

/** The box's rows for a block `width` columns wide: CPU, memory, and the disk where it's known. */
export function boxRows(b: Box, width: number): { rows: BoxRow[]; columns: ReturnType<typeof boxColumns> } {
  const mem = b.memTotal ? 1 - b.memAvailable / b.memTotal : 0;
  const cpuNow = b.cpu.length ? b.cpu[b.cpu.length - 1] : 0;
  const words = [`load ${b.load.toFixed(1)}`, `${gb(b.memAvailable)} free`, ...(b.disk ? [`${gb(b.disk.free)} free`] : [])];
  const columns = boxColumns(width, words);
  const rows: BoxRow[] = [
    { label: "cpu", share: cpuNow, level: levelOf(cpuNow), words: words[0], graph: graphCells(cpuSeries(b, columns.meter).values, columns.meter) },
    { label: "memory", share: mem, level: levelOf(mem), words: words[1], graph: null },
  ];
  if (b.disk) {
    const used = b.disk.used / Math.max(1, b.disk.used + b.disk.free);
    rows.push({ label: "disk", share: used, level: levelOf(used), words: words[2], graph: null });
  }
  return { rows, columns };
}
