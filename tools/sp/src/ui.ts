// What sp's screens are drawn with besides tui's own: one look for where the keyboard is (the focused part, its picked
// row, the picked row elsewhere), a table whose cells each have their style, bars and short graphs coloured by level,
// the key hints, the confirmation and the line that says what an action did.

import { center, defaultTheme, definePrimitive, drawBox, type Frame, type Key, mergeStyles, paint, type PrimitiveContext, type Rect, scrollIntoView, type StyleInput, text, type Theme, truncate, widthOf, wrap } from "tui";

import { focusOn } from "./focus.ts";

/** The terminal's own palette, so it follows its light or dark theme. */
export const C = { red: 1, green: 2, yellow: 3, blue: 4, magenta: 5, cyan: 6 } as const;
export const RED: StyleInput = { fg: C.red, bold: true };
export const GREEN: StyleInput = { fg: C.green };
export const YELLOW: StyleInput = { fg: C.yellow };
export const DIM: StyleInput = { dim: true };
export const BOLD: StyleInput = { bold: true };

// ── Where the keyboard is ───────────────────────────────────────────────────
//
// One treatment everywhere, never by colour alone: the part with the focus has its edge (▌) and title in the keys'
// colour; its picked row is a bar in that colour (inverse: it reads in 16 colours and with none); the picked row of a
// part without the focus keeps its ▸ and is bold. The open tab is cut out of the header's bar; with the focus on the
// tabs it takes the edge's colour and the ▸ too.

/** The keys' colour: the hints' keys, the focused part's edge and title, its picked row. */
export const ACCENT = C.cyan;
export const FOCUS: StyleInput = { fg: ACCENT, bold: true };
/** The picked row of the part with the focus. */
export const PICKED: StyleInput = { fg: ACCENT, inverse: true, bold: true };
/** The picked row of a part without it (with MARK before it). */
export const PICKED_IDLE: StyleInput = { bold: true };
/** A focused part's edge, at its title. */
export const EDGE = "▌";
/** The picked row's mark. */
export const MARK = "▸";

/** sp's theme for tui's own components (the logs' list): the same picked rows. */
export const THEME: Theme = { ...defaultTheme, primary: FOCUS, highlight: PICKED, selected: PICKED_IDLE };

/** How a part shows its picked row: with the focus, without it, or not at all (a list nothing is picked in). */
export type Focus = "focused" | "idle" | "none";

/**
 * A part's title row: the edge in the gutter (the column left of `x`) when it has the focus, the title in the keys'
 * colour then, muted otherwise. Returns where the title ends.
 */
export function title(frame: Frame, x: number, y: number, label: string, focused: boolean, clip?: Rect): number {
  if (focused) text(frame, x - 1, y, EDGE, { fg: ACCENT });
  return text(frame, x, y, label, focused ? FOCUS : mergeStyles(frame.theme.heading, frame.theme.muted), clip);
}

/**
 * A list's row, picked or not: with the focus, a bar from the gutter to the right edge; without it, the mark in the
 * gutter. Returns the style its text is drawn in (cells keep their own colours but on the bar).
 */
export function pickedRow(frame: Frame, rect: Rect, y: number, focus: Focus, picked: boolean, style: StyleInput = {}): StyleInput {
  if (!picked || focus === "none") return style;
  if (focus === "focused") {
    paint(frame, { x: rect.x - 1, y, columns: rect.columns + 1, rows: 1 }, PICKED);
    text(frame, rect.x - 1, y, MARK, PICKED);
    return PICKED;
  }
  text(frame, rect.x - 1, y, MARK, {});
  return mergeStyles(style, PICKED_IDLE);
}

// ── Levels ──────────────────────────────────────────────────────────────────

/** How hot a share of one core is: a process at 90 % of a core or more is red, from 30 % yellow. */
export const coreStyle = (pct: number): StyleInput => (pct >= 90 ? RED : pct >= 30 ? YELLOW : {});
/** How much of the box a group takes (`cpu` in shares of one core): red from half the cores, yellow from a fifth. */
export const boxStyle = (cpu: number, cores: number): StyleInput => (cpu >= cores * 50 ? RED : cpu >= cores * 20 ? YELLOW : {});
/** How full something is, 0–100: red from 90 %, yellow from 75 %. */
export const fullStyle = (pct: number): StyleInput => (pct >= 90 ? RED : pct >= 75 ? YELLOW : GREEN);
/** The same, for a figure beside a bar: only what needs looking at stands out. */
export const levelText = (pct: number): StyleInput => (pct >= 90 ? RED : pct >= 75 ? { fg: C.yellow, bold: true } : BOLD);

// ── Tables ──────────────────────────────────────────────────────────────────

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
 * Rows under a header, `sel` the picked one (-1 for none), scrolled so it shows; the header is the part's title, with
 * its edge in the gutter left of `rect` when it has the focus (unless `titled` is false: another line is the title).
 * Returns the first row in view, to keep for the next frame.
 */
export function drawTable(frame: Frame, rect: Rect, cols: readonly Col[], rows: readonly Row[], sel: number, offset: number, focus: Focus = "focused", titled = true): number {
  if (rect.rows < 1 || rect.columns < 1) return offset;
  const widths = columnWidths(cols, rect.columns);
  const focused = focus === "focused" && titled;
  let x = rect.x;
  let end = rect.x;
  cols.forEach((c, i) => {
    const label = fit(c.label, widths[i], c.align);
    if (i === 0) title(frame, x, rect.y, label, focused, rect);
    else text(frame, x, rect.y, label, focused ? FOCUS : mergeStyles(frame.theme.heading, frame.theme.muted), rect);
    if (c.label) end = x + (c.align === "right" ? widths[i] : widthOf(truncate(c.label, widths[i], "…")));
    x += widths[i] + 1;
  });
  const visible = rect.rows - 1;
  const top = sel >= 0 ? scrollIntoView(offset, sel, visible, rows.length) : Math.min(offset, Math.max(0, rows.length - visible));
  for (let r = 0; r < visible && top + r < rows.length; r++) {
    const row = rows[top + r];
    const y = rect.y + 1 + r;
    const base = pickedRow(frame, rect, y, focus, top + r === sel, row.style);
    const bar = focus === "focused" && top + r === sel;
    let cx = rect.x;
    cols.forEach((c, i) => {
      const cell = row.cells[i] ?? "";
      const s = typeof cell === "string" ? cell : cell.text;
      const style = bar || typeof cell === "string" || !cell.style ? base : mergeStyles(base, cell.style);
      text(frame, cx, y, fit(s, widths[i], c.align), style, rect);
      cx += widths[i] + 1;
    });
  }
  // where the view is, when it doesn't all show: at the header's right, if it's free there
  if (rows.length > visible && visible > 0) {
    const long = ` ${top + 1}–${Math.min(rows.length, top + visible)} of ${rows.length} `;
    const short = ` ${Math.max(1, sel + 1)}/${rows.length} `;
    const label = end + widthOf(long) <= rect.x + rect.columns ? long : end + widthOf(short) <= rect.x + rect.columns ? short : "";
    if (label) text(frame, rect.x + rect.columns - widthOf(label), rect.y, label, frame.theme.muted, rect);
  }
  return top;
}

// ── Bars and graphs ─────────────────────────────────────────────────────────

/** A cell filled from the bottom by one to eight eighths. */
const RISE = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
/** A bar's fill, its last half cell, and the track it runs on (thin and quiet, so the fill reads at a glance). */
export const FILL = "━";
export const HALF = "╸";
export const TRACK = "─";

/**
 * A bar filled to `frac` (0–1) to the half cell: a heavy line on a thin quiet one, a meter without its words. Lines,
 * not blocks: blocks fill the whole cell and stacked meters run into one slab (xterm.js draws them the line's full
 * height); a line also reads without colour, heavy against thin.
 */
export function bar(frame: Frame, x: number, y: number, width: number, frac: number, style: StyleInput) {
  const share = Number.isFinite(frac) ? Math.max(0, Math.min(1, frac)) : 0;
  const halves = Math.round(share * width * 2);
  const full = halves >> 1;
  if (full) text(frame, x, y, FILL.repeat(full), style);
  if (halves & 1) text(frame, x + full, y, HALF, style);
  const used = full + (halves & 1);
  if (used < width) text(frame, x + used, y, TRACK.repeat(width - used), DIM);
}

/** A graph's colour for a share: quiet while all's well, the level's own (yellow, red) once it's high. */
export const calm = (pct: number): StyleInput => (pct >= 75 ? fullStyle(pct) : { fg: C.green, dim: true });

/** A labelled meter on one row: "CPU ████▌───────── 47%". */
export function meter(frame: Frame, x: number, y: number, width: number, label: string, frac: number, value: string, style: StyleInput) {
  const lw = widthOf(label);
  text(frame, x, y, label, BOLD);
  const vw = widthOf(value);
  const room = Math.max(1, width - lw - vw - 2);
  bar(frame, x + lw + 1, y, room, frac, style);
  text(frame, x + lw + 2 + room, y, value, style);
}

/**
 * A value's recent history as rising bars, a column each (NaN: nothing read then, left blank), each column coloured by
 * its own level (`level`, fullStyle by default) so a peak shows in the colour it reached.
 */
export function graph(frame: Frame, rect: Rect, values: readonly number[], max = 100, level: (v: number) => StyleInput = (v) => fullStyle((100 * v) / max)) {
  const shown = values.slice(-rect.columns);
  const x0 = rect.x + rect.columns - shown.length;
  shown.forEach((v, i) => {
    if (!Number.isFinite(v)) return;
    const eighths = Math.max(1, Math.round((Math.min(max, Math.max(0, v)) / max) * rect.rows * 8));
    let left = eighths;
    for (let row = rect.rows - 1; row >= 0 && left > 0; row--) {
      text(frame, x0 + i, rect.y + row, RISE[Math.min(8, left) - 1], level(v));
      left -= 8;
    }
  });
}

// ── Hints ───────────────────────────────────────────────────────────────────

/** The keys, on one row: "n nice · p pause". */
export function hints(frame: Frame, rect: Rect, y: number, list: readonly (readonly [string, string])[]) {
  let x = rect.x;
  for (const [k, what] of list) {
    if (x >= rect.x + rect.columns) break;
    x = text(frame, x, y, k, frame.theme.primary, rect);
    x = text(frame, x, y, ` ${what}  `, frame.theme.muted, rect);
  }
}

// ── The confirmation ────────────────────────────────────────────────────────

/** A question in a box over everything: its safe answer first, the other one named by what it does (`verb`). */
export type Ask = { title: string; lines: string[]; verb?: string; run: () => Promise<string> };

type ModalProps = { id: string; label?: string; keys: (key: Key, frame: Frame) => boolean; press: (yes: boolean, key: Key) => boolean };

/** The confirmation's parts: tui's trap holds the keys and the focus in it while it's drawn; its two answers. */
const Modal = definePrimitive({
  name: "modal",
  state: (_c: PrimitiveContext<ModalProps>) => ({}),
  api: () => ({}),
  slots: (slot, Root) => ({
    Root,
    Content: slot("content", { trap: true, keys: (key, part) => part.props.keys(key, part.frame) }),
    No: slot("no", { focusable: true, keys: (key, part) => part.props.press(false, key) }),
    Yes: slot("yes", { focusable: true, keys: (key, part) => part.props.press(true, key) }),
  }),
});

/** The focus ids of a confirmation's answers. */
export const ASK_NO = "ask/no";
export const ASK_YES = "ask/yes";

/**
 * The question over everything. It holds the keys while it's open: y, or Enter on the answer that does it, does it;
 * n, Escape, or Enter on the safe answer (where the focus starts: the opener puts it there) doesn't; Tab, Shift+Tab,
 * ← and → move between the two. `answer` closes it (and gives the focus back: the opener's job, as it took it).
 */
export function drawAsk(frame: Frame, ask: Ask, answer: (yes: boolean) => void) {
  // each answer: its mark's place, its key, what it does
  const buttons = [`n  Cancel `, `y  ${ask.verb ?? "Do it"} `];
  const bw = widthOf(buttons[0]) + widthOf(buttons[1]) + 4;
  const width = Math.min(frame.rect.columns - 2, Math.max(36, widthOf(ask.title) + 6, bw + 4, ...ask.lines.map((l) => widthOf(l) + 4)));
  // a narrow screen (a cockpit) wraps what it says
  const lines = ask.lines.flatMap((l) => wrap(l, width - 4));
  const box = center(frame.rect, width, lines.length + 4);
  const enter = (key: Key) => (key.name === "enter" || (key.name === "char" && key.text === " ")) && key.alone;
  Modal.Root(
    frame,
    {
      id: "ask",
      label: ask.title,
      keys: (key, f) => {
        if (key.name === "char" && key.text === "y" && key.alone) return (answer(true), true);
        if ((key.name === "char" && key.text === "n" && key.alone) || key.name === "escape") return (answer(false), true);
        if (key.name === "left" || key.name === "right") {
          focusOn(f, f.focused === ASK_YES ? ASK_NO : ASK_YES);
          return true;
        }
        return false;
      },
      press: (yes, key) => (enter(key) ? (answer(yes), true) : false),
    },
    (root) =>
      Modal.Content(root, box, (content) => {
        // a column clear on each side, so what's behind doesn't touch its edges
        paint(frame, { x: Math.max(0, box.x - 1), y: box.y, columns: Math.min(frame.rect.columns, box.columns + 2), rows: box.rows });
        const inner = drawBox(frame.cells, box, { border: "rounded", style: frame.styles.style(RED), title: ` ${truncate(ask.title, width - 6, "…")} `, titleStyle: frame.styles.style(BOLD) });
        lines.forEach((l, i) => text(frame, inner.x + 1, inner.y + i, l, {}, inner));
        // the safe answer first, at the left
        const y = inner.y + inner.rows - 1;
        let x = inner.x + 1;
        ([[Modal.No, buttons[0]], [Modal.Yes, buttons[1]]] as const).forEach(([Part, label]) => {
          const at = x;
          const rect = { x: at, y, columns: widthOf(label) + 1, rows: 1 };
          Part(content, rect, (b) => {
            if (b.focused) {
              paint(frame, rect, PICKED);
              text(frame, at, y, `${MARK}${label}`, PICKED, inner);
            } else {
              text(frame, at + 1, y, label.slice(0, 1), frame.theme.primary, inner);
              text(frame, at + 2, y, label.slice(1), {}, inner);
            }
          });
          x += widthOf(label) + 3;
        });
      }),
  );
}

/** What the last action did, for a few seconds: in red when it went wrong. */
export type Note = { text: string; bad: boolean; until: number };

export const note = (text: string, ms = 6000): Note => ({ text, bad: /fail|couldn't|denied|not permitted|need root|error|refuse/i.test(text), until: Date.now() + ms });
