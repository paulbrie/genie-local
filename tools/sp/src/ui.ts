// What sp's screens are drawn with besides tui's own: a table whose cells each have their style, meters with a label,
// the key hints, the confirmation and the line that says what an action did.

import { center, drawBox, drawMeter, type Frame, mergeStyles, paint, type Rect, scrollIntoView, type StyleInput, text, truncate, widthOf, wrap } from "tui";

/** The terminal's own palette, so it follows its light or dark theme. */
export const C = { red: 1, green: 2, yellow: 3, blue: 4, magenta: 5, cyan: 6 } as const;
export const RED: StyleInput = { fg: C.red, bold: true };
export const GREEN: StyleInput = { fg: C.green };
export const YELLOW: StyleInput = { fg: C.yellow };
export const DIM: StyleInput = { dim: true };
export const BOLD: StyleInput = { bold: true };

/** How hot a share of one core is: a process at 90 % of a core or more is red, from 30 % yellow. */
export const coreStyle = (pct: number): StyleInput => (pct >= 90 ? RED : pct >= 30 ? YELLOW : {});
/** How much of the box a group takes (`cpu` in shares of one core): red from half the cores, yellow from a fifth. */
export const boxStyle = (cpu: number, cores: number): StyleInput => (cpu >= cores * 50 ? RED : cpu >= cores * 20 ? YELLOW : {});
/** How full something is, 0–100: red from 90 %, yellow from 75 %. */
export const fullStyle = (pct: number): StyleInput => (pct >= 90 ? RED : pct >= 75 ? YELLOW : GREEN);

export type Cell = string | { text: string; style?: StyleInput };
export type Col = { label: string; width?: number; align?: "left" | "right" };
export type Row = { cells: readonly Cell[]; style?: StyleInput };

/** Each column's width in `room`: the fixed ones as given, the rest sharing what's left (a space between columns). */
export function columnWidths(cols: readonly Col[], room: number): number[] {
  const gaps = Math.max(0, cols.length - 1);
  const fixed = cols.reduce((n, c) => n + (c.width ?? 0), 0);
  const flex = cols.filter((c) => !c.width).length;
  const share = flex ? Math.max(4, Math.floor((room - gaps - fixed) / flex)) : 0;
  return cols.map((c) => c.width ?? share);
}

const fit = (s: string, width: number, align: "left" | "right" = "left") => {
  const t = truncate(s, width, "…");
  const pad = " ".repeat(Math.max(0, width - widthOf(t)));
  return align === "right" ? pad + t : t + pad;
};

/**
 * Rows under a header, `sel` the highlighted one (-1 for none), scrolled so it shows. Returns the first row in view,
 * to keep for the next frame.
 */
export function drawTable(frame: Frame, rect: Rect, cols: readonly Col[], rows: readonly Row[], sel: number, offset: number, focused = true): number {
  if (rect.rows < 1 || rect.columns < 1) return offset;
  const widths = columnWidths(cols, rect.columns);
  let x = rect.x;
  cols.forEach((c, i) => {
    text(frame, x, rect.y, fit(c.label, widths[i], c.align), mergeStyles(frame.theme.heading, frame.theme.muted), rect);
    x += widths[i] + 1;
  });
  const visible = rect.rows - 1;
  const top = sel >= 0 ? scrollIntoView(offset, sel, visible, rows.length) : Math.min(offset, Math.max(0, rows.length - visible));
  for (let r = 0; r < visible && top + r < rows.length; r++) {
    const row = rows[top + r];
    const y = rect.y + 1 + r;
    const chosen = top + r === sel && focused;
    const base = chosen ? mergeStyles(row.style ?? {}, frame.theme.highlight) : (row.style ?? {});
    if (chosen) paint(frame, { x: rect.x, y, columns: rect.columns, rows: 1 }, base);
    let cx = rect.x;
    cols.forEach((c, i) => {
      const cell = row.cells[i] ?? "";
      const s = typeof cell === "string" ? cell : cell.text;
      const style = typeof cell === "string" || !cell.style ? base : mergeStyles(base, cell.style);
      text(frame, cx, y, fit(s, widths[i], c.align), style, rect);
      if (chosen && i < cols.length - 1) text(frame, cx + widths[i], y, " ", base, rect);
      cx += widths[i] + 1;
    });
  }
  if (rows.length > visible && visible > 0) {
    const label = ` ${top + 1}–${Math.min(rows.length, top + visible)} of ${rows.length} `;
    text(frame, rect.x + rect.columns - widthOf(label), rect.y, label, frame.theme.muted, rect);
  }
  return top;
}

/** A labelled meter on one row: "CPU ▕████▌     ▏ 47%". */
export function meter(frame: Frame, x: number, y: number, width: number, label: string, frac: number, value: string, style: StyleInput) {
  const lw = widthOf(label);
  text(frame, x, y, label, BOLD);
  const vw = widthOf(value);
  const bar = Math.max(1, width - lw - vw - 2);
  drawMeter(frame, { x: x + lw + 1, y, columns: bar, rows: 1 }, Math.max(0, Math.min(1, frac)), { style, track: { dim: true } });
  text(frame, x + lw + 2 + bar, y, value, style);
}

/** The keys, on one row: "n nice · p pause". */
export function hints(frame: Frame, rect: Rect, y: number, list: readonly (readonly [string, string])[]) {
  let x = rect.x;
  for (const [k, what] of list) {
    if (x >= rect.x + rect.columns) break;
    x = text(frame, x, y, k, frame.theme.primary, rect);
    x = text(frame, x, y, ` ${what}  `, frame.theme.muted, rect);
  }
}

/** A question in a box over everything: y or Enter does it, n or Escape doesn't. */
export type Ask = { title: string; lines: string[]; run: () => Promise<string> };

export function drawAsk(frame: Frame, ask: Ask) {
  const width = Math.min(frame.rect.columns - 2, Math.max(36, widthOf(ask.title) + 6, ...ask.lines.map((l) => widthOf(l) + 4)));
  // a narrow screen (a cockpit) wraps what it says
  const lines = ask.lines.flatMap((l) => wrap(l, width - 4));
  const box = center(frame.rect, width, lines.length + 4);
  paint(frame, box);
  const inner = drawBox(frame.cells, box, { border: "rounded", style: frame.styles.style(RED), title: ` ${truncate(ask.title, width - 6, "…")} `, titleStyle: frame.styles.style(BOLD) });
  lines.forEach((l, i) => text(frame, inner.x + 1, inner.y + i, l, {}, inner));
  hints(frame, { ...inner, x: inner.x + 1 }, inner.y + inner.rows - 1, [
    ["y", "do it"],
    ["n", "cancel"],
  ]);
}

/** What the last action did, for a few seconds: in red when it went wrong. */
export type Note = { text: string; bad: boolean; until: number };

export const note = (text: string, ms = 6000): Note => ({ text, bad: /fail|couldn't|denied|not permitted|need root|error|refuse/i.test(text), until: Date.now() + ms });
