// Which parts the keyboard reaches with Tab, and in what order: the composer, the questions that wait, the
// conversation, the team, the tickets; Tab wraps (tui's), and a part with nothing in it to pick or read is left out.
// And where a list's pick goes when the list changes: it stays on its item, by id, or moves to its neighbour when the
// item has gone. Pure, so focus.test.ts runs it directly.

export type Part = "composer" | "asks" | "chat" | "team" | "tickets";

export const ORDER: readonly Part[] = ["composer", "asks", "chat", "team", "tickets"];

/** What each part has: whether it is drawn and holds something to read or pick. */
export type Present = { asks: boolean; chat: boolean; team: boolean; tickets: boolean };

/** Each part's tabIndex: its place in ORDER where it has something, −1 (Tab passes it by) where not. */
export function tabIndexes(p: Present): Record<Part, number> {
  const has: Record<Part, boolean> = { composer: true, ...p };
  const out = {} as Record<Part, number>;
  ORDER.forEach((part, i) => (out[part] = has[part] ? i : -1));
  return out;
}

/** The parts Tab goes through, in order. */
export function tabCycle(p: Present): Part[] {
  const ix = tabIndexes(p);
  return ORDER.filter((part) => ix[part] >= 0);
}

/**
 * The pick in a list that changed: the same item if it's still there, else the one now where it was (its
 * neighbour), else the first; null for an empty list.
 */
export function keepPick<T>(ids: readonly T[], pick: T | null, before: readonly T[] = []): T | null {
  if (!ids.length) return null;
  if (pick !== null && ids.includes(pick)) return pick;
  const was = pick === null ? -1 : before.indexOf(pick);
  if (was >= 0) {
    // the nearest one after it that's still there, else before it
    for (let i = was + 1; i < before.length; i++) if (ids.includes(before[i])) return before[i];
    for (let i = was - 1; i >= 0; i--) if (ids.includes(before[i])) return before[i];
  }
  return ids[0];
}
