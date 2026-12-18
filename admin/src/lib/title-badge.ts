// The browser tab's count (pure, tested): what waits for this person on the Chief of Staff page, shown while they're in
// another tab as "(3) <title>" and a badge on the favicon (use-title-badge.ts draws it). For an admin, the decisions
// waiting for an answer plus the chief's chat answers to them they haven't looked at; for a member, those answers only
// (they don't answer decisions). Nothing for someone who hid the page from their sidebar.

/** "(3) " or "(99+) " at the start of a title, as this file puts it there ("(3)" alone: document.title trims it). */
const PREFIX = /^\(\d{1,2}\+?\)(?: |$)/;

/** The title with the count in front (none at 0, nor on an empty title), whatever count was there before. */
export function badgedTitle(title: string, count: number): string {
  const plain = title.replace(PREFIX, "");
  if (!(count > 0) || !plain.trim()) return plain;
  return `(${count > 99 ? "99+" : Math.floor(count)}) ${plain}`;
}

/** The title without the count. */
export const plainTitle = (title: string) => title.replace(PREFIX, "");

/** What the count is for this person (the numbers from /api/chief/count). */
export function tabCount(c: { waiting: number; answers: number; admin: boolean | null; shown: boolean }): number {
  if (!c.shown) return 0;
  return (c.admin ? Math.max(0, c.waiting) : 0) + Math.max(0, c.answers);
}

/** The favicon's badge text: the count up to 9, then "9+". */
export const iconLabel = (count: number) => (count > 9 ? "9+" : String(Math.max(0, Math.floor(count))));
