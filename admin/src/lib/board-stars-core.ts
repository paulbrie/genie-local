// Starred boards (src/lib/board-stars.ts, store/board-stars.ts): what the sidebar lists under Boards. Pure, so
// board-stars-core.test.ts runs it directly. The Boards page puts the starred first as the project lists do
// (`starredFirst`), and a list from the server meets the clicks made since as projects' do (`mergeStars`), both from
// project-stars-core.ts.

/** A board as the sidebar lists it; `starred` on the ones listed for their star. */
export type SidebarBoard = { id: number; title: string; starred?: boolean };

type Named = { id: number; title: string };

/**
 * The sidebar's rows under Boards: every starred board first, in the board list's order, then the boards opened lately,
 * as before (those opened on this browser, most recent first, then the boards edited last, `max` in all), less the
 * starred ones: none twice. `live` is the board list (not archived, most recently edited first, as /api/boards sends
 * it), null until it came: the stars come from it alone, so a board archived or deleted is never listed as starred, and
 * until then it's the boards opened here, as they were.
 */
export function sidebarBoards(
  live: readonly Named[] | null,
  opened: readonly Named[],
  starred: (id: number) => boolean,
  max: number,
): SidebarBoard[] {
  const titles = live && new Map(live.map((b) => [b.id, b.title]));
  // (a board archived or deleted since drops out; a renamed one shows its new name)
  const mine = titles ? opened.filter((b) => titles.has(b.id)).map((b) => ({ id: b.id, title: titles.get(b.id)! })) : opened;
  const seen = new Set<number>();
  const recent: Named[] = [];
  for (const b of [...mine, ...(live ?? [])]) {
    if (recent.length >= max) break;
    if (seen.has(b.id)) continue;
    seen.add(b.id);
    recent.push(b);
  }
  const top = (live ?? []).filter((b) => starred(b.id));
  const onTop = new Set(top.map((b) => b.id));
  return [
    ...top.map((b) => ({ id: b.id, title: b.title, starred: true })),
    ...recent.filter((b) => !onTop.has(b.id)).map((b) => ({ id: b.id, title: b.title })),
  ];
}
