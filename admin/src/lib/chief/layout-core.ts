// The Chief of Staff page's columns on a wide screen (from 1280 px; below it both layouts are the same: the thread in the
// main chat's place, then the phone's tabs). Pure and client-safe, tested in layout-core.test.ts.
//
// "Main chat in the middle" (as before, the default): the threads' rail, the main chat (the flexible width), the thread
// open at the right. "Thread in the middle" (the owner's test of 2026-12-19: "the thread details column is in the
// middle so it is clearly connected to the Thread"): the rail, the thread open right beside the row it was picked from
// (the flexible width), the main chat at the right as the side column. With no thread open, both are the rail and the
// main chat. The panes come in this order in the page too (ChatView), so the keyboard and a screen reader go as the eye.

export const LAYOUTS = ["chat-middle", "thread-middle"] as const;
export type ChiefLayout = (typeof LAYOUTS)[number];

/** Today's, until the owner has tried the other on his real threads. */
export const DEFAULT_LAYOUT: ChiefLayout = "chat-middle";

export const LAYOUT_LABEL: Record<ChiefLayout, string> = {
  "chat-middle": "Main chat in the middle",
  "thread-middle": "Thread in the middle",
};

/** What each one does, for the switch's tooltip. */
export const LAYOUT_TIP: Record<ChiefLayout, string> = {
  "chat-middle": "the threads, the main chat, and the thread you open at the right.",
  "thread-middle": "the threads, the thread you open right beside them, and the main chat at the right.",
};

/** A layout as written (the address's `?layout=`, this browser's memory), or null for anything else. */
export function parseLayout(raw: string | null | undefined): ChiefLayout | null {
  const v = (raw ?? "").trim().toLowerCase();
  return (LAYOUTS as readonly string[]).includes(v) ? (v as ChiefLayout) : null;
}

/** Where this browser keeps a person's choice (the page's other keys: admin.chief.rail.<name>, …). */
export const layoutKey = (who: string) => `admin.chief.layout.${who}`;

/**
 * Which layout shows: the one asked for (the address's `?layout=`, a link sent to someone, or a click on the switch;
 * the page then keeps it for this person), else the one kept in this browser, else the default.
 */
export function pickLayout(asked: string | null | undefined, kept: string | null | undefined): ChiefLayout {
  return parseLayout(asked) ?? parseLayout(kept) ?? DEFAULT_LAYOUT;
}

export type Column = "rail" | "main" | "thread";

/** The columns from left to right on a wide screen, which is also their order in the page. */
export function columnsOf(layout: ChiefLayout, threadOpen: boolean): Column[] {
  if (!threadOpen) return ["rail", "main"];
  return layout === "thread-middle" ? ["rail", "thread", "main"] : ["rail", "main", "thread"];
}

/** The column that takes the width left (what is being read); the others keep theirs. */
export function flexibleColumn(layout: ChiefLayout, threadOpen: boolean): "main" | "thread" {
  return threadOpen && layout === "thread-middle" ? "thread" : "main";
}

/** The column at the right with a width of its own (a handle on its left edge), or null with no thread open. */
export function sideColumn(layout: ChiefLayout, threadOpen: boolean): "main" | "thread" | null {
  if (!threadOpen) return null;
  return layout === "thread-middle" ? "main" : "thread";
}

/** The main chat as the side column: its bounds (px) and the width it has until dragged (chief-chat.css says it too). */
export const SIDE_MAIN = { min: 320, default: 400, max: 960 } as const;
