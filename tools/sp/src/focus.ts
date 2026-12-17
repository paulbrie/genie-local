// Where the keyboard is, in sp's screens: which part has the focus (tui's own: the parts register as they're drawn,
// Tab and Shift+Tab go round them in that order, a dialog holds it), and which row of each list is picked, kept on its
// item as the list is read again. The rules are pure and tested (focus.test.ts); `Pane` and `focusOn` are the tui end.

import { definePrimitive, type Frame, type Key, type PrimitiveContext } from "tui";

// ── Picking a row that stays on its item ───────────────────────────────────

/**
 * A list's pick: the item's key (null until a row is picked: then it's the first row, the busiest, whatever it is),
 * the row it was on, and the keys as they were then (for the nearest when it goes).
 */
export type RowPick = { key: string | null; index: number; offset: number; keys: readonly string[] };

export const freshPick = (): RowPick => ({ key: null, index: 0, offset: 0, keys: [] });

/**
 * The row picked in `keys` (the list as read now): its item wherever it went; when it's gone, the nearest of the items
 * that were around it (the one after it first, then before, and so on outwards); with nothing picked yet, the same row.
 * -1 for an empty list.
 */
export function follow(p: RowPick, keys: readonly string[]): number {
  if (!keys.length) return -1;
  const clamp = (i: number) => Math.max(0, Math.min(keys.length - 1, i));
  if (p.key === null) return clamp(p.index);
  const here = keys.indexOf(p.key);
  if (here >= 0) return here;
  const was = p.keys.indexOf(p.key);
  if (was >= 0) {
    const now = new Map(keys.map((k, i) => [k, i]));
    for (let d = 1; d < p.keys.length; d++) {
      for (const j of [was + d, was - d]) {
        const k = p.keys[j];
        if (k !== undefined && now.has(k)) return now.get(k)!;
      }
    }
  }
  return clamp(p.index);
}

/** The pick after the list was read again: on its item (or the nearest), the keys kept for the next time. */
export function settle(p: RowPick, keys: readonly string[]): RowPick {
  const index = follow(p, keys);
  return { key: index >= 0 && p.key !== null ? keys[index] : p.key, index: Math.max(0, index), offset: p.offset, keys };
}

/** The pick moved to row `to` (clamped), on that row's item. */
export function moveTo(p: RowPick, keys: readonly string[], to: number): RowPick {
  const index = Math.max(0, Math.min(keys.length - 1, to));
  return { ...p, index: Math.max(0, index), key: keys[index] ?? null, keys };
}

/** Where a list key moves the pick to, or null when it isn't one: ↑↓ (and Ctrl+P/N), the page keys, Home and End. */
export function listMove(key: Key, at: number, count: number, page = 10): number | null {
  if (key.ctrl && key.name === "char" && (key.text === "p" || key.text === "n")) return key.text === "p" ? at - 1 : at + 1;
  if (key.ctrl || key.alt) return null;
  switch (key.name) {
    case "up":
      return at - 1;
    case "down":
      return at + 1;
    case "pageup":
      return at - page;
    case "pagedown":
      return at + page;
    case "home":
      return 0;
    case "end":
      return count - 1;
    default:
      return null;
  }
}

// ── The tabs in the header ──────────────────────────────────────────────────

/**
 * The tabs' labels in `room` columns: each in full (" 1 Overview ") when they all fit; else the open one in full and
 * the others by their number (" 2 "), so the open tab is always there to see. Never wider than the full ones.
 */
export function tabLabels(labels: readonly string[], open: number, room: number): string[] {
  const full = labels.map((l, i) => ` ${i + 1} ${l} `);
  if (full.reduce((n, l) => n + l.length, 0) <= room) return full;
  return full.map((l, i) => (i === open ? l : ` ${i + 1} `));
}

// ── tui's end ───────────────────────────────────────────────────────────────

export type PaneProps = { id: string; label?: string; keys?: (key: Key) => boolean };

/**
 * A part of the screen that takes the keys while it has the focus: a list, a picker. tui registers it as it's drawn,
 * so Tab and Shift+Tab reach it in the order the screen is drawn in; `keys` gets what it's sent first.
 */
export const Pane = definePrimitive({
  name: "pane",
  state: (_c: PrimitiveContext<PaneProps>) => ({}),
  api: () => ({}),
  slots: (slot, Root) => ({
    Root,
    Body: slot("body", { focusable: true, keys: (key, part) => part.props.keys?.(key) ?? false }),
  }),
});

/** The id tui knows a pane's focus by. */
export const paneId = (id: string) => `${id}/body`;

/**
 * Gives the focus to a part by its id, or to the screen's first part with "". tui has no call for this: its own agent
 * server sets `frame.focused` the same way. A part that isn't drawn in the next frame doesn't keep it.
 */
export function focusOn(frame: Frame, id: string) {
  frame.focused = id;
}
