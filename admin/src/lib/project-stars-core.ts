// Starred projects (src/lib/project-stars.ts, store/project-stars.ts): the order the lists put projects in, what the
// sidebar's Projects section shows folded, and how a list from the server meets the clicks made since it was asked
// for. Pure, so project-stars-core.test.ts runs it directly.

/** The starred ones first, then the rest, each group in the order given. */
export function starredFirst<T>(list: readonly T[], starred: (item: T) => boolean): T[] {
  const yes: T[] = [];
  const no: T[] = [];
  for (const item of list) (starred(item) ? yes : no).push(item);
  return [...yes, ...no];
}

export type SidebarProjects<T> = {
  /** The rows above the "N more" row: the starred ones, and the open project when it's among the folded rest. */
  top: T[];
  /** The rows under the "N more" row: the rest, while unfolded; none while folded. */
  below: T[];
  /** Whether there's a "N more" row: only with something starred and something not. */
  folds: boolean;
  /** How many projects the "N more" row stands for (folded, not the open one shown above), and how many of them run. */
  more: number;
  moreRunning: number;
};

/**
 * The sidebar's Projects section: the starred projects first, then a row that unfolds the rest. With nothing starred
 * (or everything) it's the whole list as it was, with no such row. The project open now stays in sight, folded or not.
 */
export function sidebarProjects<T extends { slug: string; running: boolean }>(
  list: readonly T[],
  starred: (slug: string) => boolean,
  { expanded, open }: { expanded: boolean; open: string | null },
): SidebarProjects<T> {
  const top = list.filter((p) => starred(p.slug));
  const rest = list.filter((p) => !starred(p.slug));
  if (!top.length || !rest.length) return { top: [...list], below: [], folds: false, more: 0, moreRunning: 0 };
  if (expanded) return { top, below: rest, folds: true, more: rest.length, moreRunning: rest.filter((p) => p.running).length };
  const pinned = rest.find((p) => p.slug === open);
  const hidden = pinned ? rest.filter((p) => p !== pinned) : rest;
  return {
    top: pinned ? [...top, pinned] : top,
    below: [],
    // (the open one alone among the rest: nothing left to fold)
    folds: hidden.length > 0,
    more: hidden.length,
    moreRunning: hidden.filter((p) => p.running).length,
  };
}

/** A star set or cleared in this browser, and when. */
export type StarChange = { on: boolean; at: number };

/**
 * The starred slugs a list from the server says, with this browser's own changes made after that list was asked for
 * (`askedAt`) laid over it: a poll that left before a click and came back after mustn't undo the click. (Boards'
 * stars use it with their ids, board-stars-core.ts.)
 */
export function mergeStars<K = string>(server: Iterable<K>, changes: ReadonlyMap<K, StarChange>, askedAt: number): Set<K> {
  const out = new Set(server);
  for (const [slug, c] of changes) {
    if (c.at < askedAt) continue;
    if (c.on) out.add(slug);
    else out.delete(slug);
  }
  return out;
}

/** Whether two sets of slugs (or ids) hold the same ones. */
export function sameStars<K = string>(a: ReadonlySet<K>, b: ReadonlySet<K>): boolean {
  if (a.size !== b.size) return false;
  for (const s of a) if (!b.has(s)) return false;
  return true;
}
