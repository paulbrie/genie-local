// Where things go for a screen size. Three shapes: wide (a reading column with the time in a gutter, and a rail with
// the team, the finished, tickets and the box), mid (the same, narrower, the box in the top bar), and narrow (a phone:
// one column, a row of tabs). The wisp sits at the top left, three rows tall, the name and the state beside it (on a
// phone, the tabs under the name, beside it too); a window too short for it has a one-row bar. Pure, so
// text.test.ts runs it directly.

import type { Rect } from "tui";

export type Mode = "wide" | "mid" | "narrow";

export type Layout = {
  mode: Mode;
  top: Rect;
  tabs: Rect | null;
  /** the conversation's column, composer included */
  main: Rect;
  rail: Rect | null;
  footer: Rect;
  /** the conversation's text: where it starts, how wide, and the gutter left of it; its scroll bar is a column past
   *  a gap right of it */
  body: { x: number; columns: number; gutter: number };
  /** the wisp's place and size, or null where there's no room for it */
  wisp: { x: number; y: number; rows: number; columns: number } | null;
};

/** The wisp's rows at the top: 3 where the window has 20 rows or more. */
export const WISP_ROWS = 3;
/** Its columns at that size (wisp.ts fit(3)). */
export const WISP_COLUMNS = 4;

export const NARROW_BELOW = 84;
export const MEASURE = 100;

/** The rows over the composer, from the bottom up: a choice it waits on, the questions, "working", the conversation. */
export type Stack = { prompt: number; asks: number; working: number; convo: number };

/**
 * How the `room` rows over the composer are shared: each block (with a blank row under it) gets what it wants while
 * the conversation, over them all past a blank row, keeps `convoMin` rows. Short of room, "working" gives way first
 * (the top bar says it too), then the questions to their heading and one, the choice to its heading, a line and where
 * to answer it, the questions to one row; then the conversation to one row, the choice to its heading, and with no
 * room at all the choice (still named in the top bar). The questions keep a row whatever the room: never none while
 * one is open.
 */
export function stackFor(room: number, want: { prompt: number; asks: number; working: boolean }, convoMin: number): Stack {
  const s = { prompt: want.prompt, asks: want.asks, working: want.working ? 1 : 0 };
  const blocks = () => (s.prompt ? s.prompt + 1 : 0) + (s.asks ? s.asks + 1 : 0) + (s.working ? s.working + 1 : 0);
  const left = () => room - blocks() - 1;
  // each: what gives way, down to how many rows, while the conversation has fewer than how many
  const cuts: [keyof typeof s, number, number][] = [
    ["working", 0, convoMin],
    ["asks", Math.min(want.asks, 2), convoMin],
    ["prompt", Math.min(want.prompt, 3), convoMin],
    ["asks", Math.min(want.asks, 1), convoMin],
    ["prompt", Math.min(want.prompt, 1), 1],
  ];
  for (const [part, floor, needs] of cuts) {
    if (left() >= needs) continue;
    s[part] = Math.max(floor, s[part] - (needs - left()));
  }
  if (left() < 0) s.prompt = Math.max(0, s.prompt + left());
  return { ...s, convo: Math.max(0, left()) };
}

export function layoutFor(columns: number, rows: number): Layout {
  const mode: Mode = columns < NARROW_BELOW ? "narrow" : columns >= 150 && rows >= 34 ? "wide" : "mid";
  const pad = mode === "narrow" ? 1 : 2;
  const hasWisp = rows >= 20 && columns >= 30;
  const wisp = hasWisp ? { x: pad, y: 0, rows: WISP_ROWS, columns: WISP_COLUMNS } : null;
  // beside the wisp: the name and the state, and on a phone the tabs
  const beside = wisp ? WISP_COLUMNS + 2 : 0;
  const top = { x: pad + beside, y: 0, columns: Math.max(1, columns - pad * 2 - beside), rows: wisp && mode !== "narrow" ? 2 : 1 };
  const footer = { x: pad, y: rows - 1, columns: Math.max(1, columns - pad * 2), rows: 1 };
  // under the wisp, a blank row where the window has rows to spare
  const contentY = wisp && mode !== "narrow" && rows >= 40 ? 4 : mode === "narrow" || wisp ? 3 : 2;
  const contentRows = Math.max(1, rows - contentY - 1 - (mode === "narrow" ? 0 : 1));
  if (mode === "narrow") {
    const main = { x: pad, y: contentY, columns: Math.max(1, columns - pad * 2), rows: contentRows };
    return { mode, top, tabs: { x: pad + beside, y: 1, columns: Math.max(1, main.columns - beside), rows: 1 }, main, rail: null, footer, body: { x: main.x, columns: main.columns - 2, gutter: 0 }, wisp };
  }
  const railColumns = mode === "wide" ? Math.max(48, Math.min(64, Math.floor(columns * 0.29))) : Math.max(30, Math.min(44, Math.floor(columns * 0.36)));
  const gap = 3;
  const mainColumns = Math.max(20, columns - pad * 2 - railColumns - gap);
  const main = { x: pad, y: contentY, columns: mainColumns, rows: contentRows };
  const rail = { x: pad + mainColumns + gap, y: contentY, columns: railColumns, rows: contentRows };
  const gutter = mode === "wide" ? 7 : 0;
  // (two columns kept right of it: a gap, and the scroll bar)
  const measure = Math.min(MEASURE, mainColumns - gutter - 2);
  // the reading column in the middle of the room it has
  const spare = Math.max(0, mainColumns - gutter - measure - 2);
  const x = main.x + gutter + Math.floor(spare / 2);
  return { mode, top, tabs: null, main, rail, footer, body: { x, columns: measure, gutter }, wisp };
}
