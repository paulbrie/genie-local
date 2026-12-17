// The Overview's top: how the box is, to read in a second. A row each for CPU, memory and the root disk (swap only
// when there is some): the name, the share, a bar coloured by level (sp's thresholds: yellow from 75 %, red from 90 %),
// what that is in cores or bytes, and for CPU and memory the last ten minutes as a graph; then the services, the
// healthy ones quiet and a down one standing out. Every part has its place and width whatever the numbers, so nothing
// moves as they change. The layout and the services' line are pure (stats.test.ts).

import { type Frame, type Rect, type StyleInput, text, truncate, widthOf } from "tui";

import { fmtBytes, type Sample, timeline } from "./core.ts";
import type { Mount, Service } from "./sys.ts";
import { bar, BOLD, C, calm, DIM, fullStyle, graph, levelText, RED, YELLOW } from "./ui.ts";

/** What the graphs show: the last ten minutes. */
export const GRAPH_MS = 10 * 60_000;

/** The services the box can't do without: one of them not running is trouble (admin-dev is off by design). */
export const NEEDED = /^(admin|nginx|docker)\.service$|^postgresql@/;

// ── Layout ──────────────────────────────────────────────────────────────────

/**
 * Each part's width on a row: the name, the share, the bar, what it is (0: none), and the graphs: one under the other
 * a row each, at the right of their rows, or (`side`, from 110 columns) two side by side, taller, captioned under them.
 */
export type StatsLayout = { label: number; value: number; bar: number; detail: number; graph: number; side: boolean };

const GAP = 2;

/** The parts' widths in `width` columns: the bar and the words first, the graphs get the rest (none under 8). */
export function statsLayout(width: number): StatsLayout {
  const label = 5;
  const value = 5;
  if (width >= 110) {
    const barW = Math.max(16, Math.min(30, Math.round(width * 0.15)));
    const detail = 26;
    const each = Math.floor((width - label - value - barW - GAP - detail - 3 - 3) / 2);
    if (each >= 16) return { label, value, bar: barW, detail, graph: each, side: true };
  }
  const [barW, detail] = width >= 60 ? [18, 16] : [Math.max(6, Math.min(12, width - 30)), 0];
  const rest = width - label - value - barW - GAP - (detail ? detail + GAP : 0);
  return { label, value, bar: barW, detail, graph: rest >= 8 ? rest : 0, side: false };
}

/** A share as the rows show it: "  7%", " 39%", "100%" (always four columns). */
export const pct = (v: number) => `${Math.round(Math.max(0, Math.min(100, v)))}%`.padStart(4);

/** What a share of the memory or a disk is, in the words that fit `room`. */
export function memDetail(m: { total: number; available: number }, room: number): string {
  const used = m.total - m.available;
  const long = `${fmtBytes(used)} of ${fmtBytes(m.total)} · ${fmtBytes(m.available)} free`;
  return widthOf(long) <= room ? long : `${fmtBytes(used)} of ${fmtBytes(m.total)}`;
}

export function diskDetail(d: { size: number; free: number }, room: number): string {
  const long = `${fmtBytes(d.free)} free of ${fmtBytes(d.size)}`;
  return widthOf(long) <= room ? long : `${fmtBytes(d.free)} free`;
}

// ── The services ────────────────────────────────────────────────────────────

/** How a service is, for the line: running, on its way, off as it's meant to be, or down when it shouldn't be. */
export type ServiceState = "up" | "busy" | "off" | "down";

export function serviceState(s: Pick<Service, "unit" | "active">): ServiceState {
  if (s.active === "active") return "up";
  if (s.active === "failed") return "down";
  if (s.active === "activating" || s.active === "reloading" || s.active === "deactivating") return "busy";
  return NEEDED.test(s.unit) ? "down" : "off";
}

/** A piece of the services' line. */
export type Seg = { text: string; style: StyleInput };

const MARKS: Record<ServiceState, string> = { up: "●", busy: "◐", off: "○", down: "✗" };
const WORD: Record<ServiceState, string> = { up: "", busy: " starting", off: " off", down: " down" };

/**
 * The services on a line of `room` columns: a down one first, in red and said ("✗ nginx down"), then those on their
 * way, then the running ones (a green dot, the name quiet), the ones off by design last ("○ admin-dev off"). When they
 * don't all fit, the running ones are counted ("● 5 up"), then the off ones too; trouble is always named.
 */
export function serviceLine(list: readonly Pick<Service, "unit" | "active">[], room: number): Seg[][] {
  const named = list.map((s) => ({ name: s.unit.replace(/\.service$/, ""), state: serviceState(s), failed: s.active === "failed" }));
  const order: ServiceState[] = ["down", "busy", "up", "off"];
  const sorted = order.flatMap((st) => named.filter((s) => s.state === st));
  const seg = (s: (typeof named)[number]): Seg[] => {
    const word = s.state === "down" && s.failed ? " failed" : WORD[s.state];
    if (s.state === "down") return [{ text: `${MARKS.down} ${s.name}${word}`, style: RED }];
    if (s.state === "busy") return [{ text: `${MARKS.busy} ${s.name}${word}`, style: YELLOW }];
    if (s.state === "up") return [{ text: MARKS.up, style: { fg: C.green } }, { text: ` ${s.name}`, style: DIM }];
    return [{ text: `${MARKS.off} ${s.name}${word}`, style: DIM }];
  };
  const count = (st: "up" | "off", n: number): Seg[] => (st === "up" ? [{ text: MARKS.up, style: { fg: C.green } }, { text: ` ${n} up`, style: DIM }] : [{ text: `${MARKS.off} ${n} off`, style: DIM }]);
  const width = (line: Seg[][]) => line.reduce((n, s) => n + s.reduce((m, x) => m + widthOf(x.text), 0), 0) + Math.max(0, line.length - 1) * 2;
  const of = (st: ServiceState) => sorted.filter((s) => s.state === st);
  const tries: Seg[][][] = [
    sorted.map(seg),
    [...[...of("down"), ...of("busy")].map(seg), ...(of("up").length ? [count("up", of("up").length)] : []), ...of("off").map(seg)],
    [...[...of("down"), ...of("busy")].map(seg), ...(of("up").length ? [count("up", of("up").length)] : []), ...(of("off").length ? [count("off", of("off").length)] : [])],
  ];
  return tries.find((t) => width(t) <= room) ?? tries[tries.length - 1];
}

// ── Drawing ─────────────────────────────────────────────────────────────────

export type StatsData = {
  cpu: number;
  perCore: readonly number[];
  cores: number;
  mem: { total: number; available: number; swapTotal: number; swapFree: number };
  disk: Pick<Mount, "size" | "free" | "used"> | null;
  services: readonly Pick<Service, "unit" | "active">[];
  /** CPU and memory %, as read (every 2 s) and from the stats history's last minutes. */
  cpuSamples: readonly Sample[];
  memSamples: readonly Sample[];
  now: number;
};

/** The rows the block takes: CPU, memory, swap when there is some, the disk; the services, and a blank one. */
export const statsRows = (d: Pick<StatsData, "mem" | "disk">) => 2 + (d.mem.swapTotal > 0 ? 1 : 0) + (d.disk?.size ? 1 : 0) + 2;

/** A graph of the last ten minutes, or why there isn't one yet: it fills in from the right, the empty part says so. */
function history(frame: Frame, rect: Rect, samples: readonly Sample[], now: number) {
  const line = timeline(samples, now, GRAPH_MS, rect.columns);
  graph(frame, rect, line, 100, calm);
  const first = line.findIndex(Number.isFinite);
  if ((first < 0 ? rect.columns : first) > widthOf(COLLECTING)) text(frame, rect.x, rect.y + rect.rows - 1, COLLECTING, DIM);
}
const COLLECTING = "collecting…";

/** The block, in `rect` (its width; the rows it needs: statsRows). */
export function drawStats(frame: Frame, rect: Rect, d: StatsData) {
  const L = statsLayout(rect.columns);
  const memPct = d.mem.total ? (100 * (d.mem.total - d.mem.available)) / d.mem.total : 0;
  const rows: { label: string; pct: number; detail: string; graph: readonly Sample[] | null; cores?: boolean }[] = [
    { label: "CPU", pct: d.cpu, detail: `${d.cores} cores`, graph: d.cpuSamples, cores: true },
    { label: "MEM", pct: memPct, detail: memDetail(d.mem, L.detail), graph: d.memSamples },
  ];
  if (d.mem.swapTotal > 0) {
    const used = d.mem.swapTotal - d.mem.swapFree;
    rows.push({ label: "SWAP", pct: (100 * used) / d.mem.swapTotal, detail: `${fmtBytes(used)} of ${fmtBytes(d.mem.swapTotal)}`, graph: null });
  }
  if (d.disk && d.disk.size) rows.push({ label: "DISK", pct: (100 * d.disk.used) / d.disk.size, detail: diskDetail(d.disk, L.detail), graph: null });
  const x = { value: rect.x + L.label, bar: rect.x + L.label + L.value, detail: rect.x + L.label + L.value + L.bar + GAP };
  const gx = x.detail + (L.detail ? L.detail + GAP : 0) + (L.side ? 1 : 0);
  const side = L.side && rows.length >= 2;
  rows.forEach((r, i) => {
    const y = rect.y + i;
    text(frame, rect.x, y, r.label, BOLD);
    text(frame, x.value, y, pct(r.pct), levelText(r.pct));
    bar(frame, x.bar, y, L.bar, r.pct / 100, fullStyle(r.pct));
    if (L.detail) {
      // the CPU's cores, a little rising bar each, when they fit (with their count, if it does too)
      const n = r.cores ? d.perCore.length : 0;
      const strip = n && n <= L.detail;
      if (strip) graph(frame, { x: x.detail, y, columns: n, rows: 1 }, d.perCore, 100, calm);
      if (!strip || n + 1 + widthOf(r.detail) <= L.detail) text(frame, x.detail + (strip ? n + 1 : 0), y, truncate(r.detail, L.detail, "…"), DIM);
    }
    if (side || !L.graph) return;
    // one under the other: CPU's and memory's on their rows, their span under them (on the next row, if it has room)
    const g = { x: gx, y, columns: L.graph, rows: 1 };
    if (r.graph) history(frame, g, r.graph, d.now);
    else if (!L.detail) text(frame, gx, y, truncate(r.detail, L.graph, "…"), DIM);
    else if (i === 2 && L.graph >= 16) span(frame, gx, y, L.graph);
  });
  if (side) {
    // side by side, as tall as the rows less one, captioned under them
    const h = Math.max(1, rows.length - 1);
    [
      ["CPU", d.cpuSamples],
      ["MEM", d.memSamples],
    ].forEach(([label, samples], i) => {
      const at = gx + i * (L.graph + 3);
      history(frame, { x: at, y: rect.y, columns: L.graph, rows: h }, samples as readonly Sample[], d.now);
      text(frame, at, rect.y + h, label as string, BOLD);
      span(frame, at + 4, rect.y + h, L.graph - 4);
    });
  }
  // the services
  let sx = rect.x;
  const sy = rect.y + rows.length;
  for (const seg of serviceLine(d.services, rect.columns)) {
    for (const piece of seg) sx = text(frame, sx, sy, piece.text, piece.style, rect);
    sx += 2;
  }
}

/** Under a graph: how far back it goes, and now. */
function span(frame: Frame, x: number, y: number, width: number) {
  text(frame, x, y, "10 min ago", DIM);
  text(frame, x + width - 3, y, "now", DIM);
}
