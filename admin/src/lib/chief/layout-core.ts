// The Chief of Staff page's columns on a wide screen (from 1280 px; below it the thread is in the main chat's place, then
// the phone's tabs). Pure and client-safe, tested in layout-core.test.ts.
//
// The rail, the thread open right beside the row it was picked from (the flexible width), the main chat at the right as
// the side column (the owner's choice of 2026-12-19, after trying it against "main chat in the middle": "the thread
// details column is in the middle so it is clearly connected to the Thread"). With no thread open: the rail and the
// main chat. The panes come in this order in the page too (ChatView), so the keyboard and a screen reader go as the eye.

export type Column = "rail" | "main" | "thread";

/** The columns from left to right on a wide screen, which is also their order in the page. */
export function columnsOf(threadOpen: boolean): Column[] {
  return threadOpen ? ["rail", "thread", "main"] : ["rail", "main"];
}

/** The main chat as the side column (a thread open): its bounds (px) and the width it has until dragged (chief-chat.css says it too). */
export const SIDE_MAIN = { min: 320, default: 400, max: 960 } as const;
