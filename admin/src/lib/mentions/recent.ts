// The files this person mentioned lately, kept in their browser (T-983), latest first: pure list handling (recent.test.ts)
// and a thin localStorage layer that never throws (a private window, a full disk: the list is just empty).

export const RECENT_MAX = 30;

/** `list` with `path` moved to the front, no repeats, at most `max`. */
export function pushRecent(list: readonly string[], path: string, max = RECENT_MAX): string[] {
  return [path, ...list.filter((p) => p !== path)].slice(0, max);
}

/** A stored value as a list of paths: anything else is an empty list. */
export function readRecent(raw: string | null): string[] {
  try {
    const v: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length < 400).slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

const keyOf = (project: string | null | undefined) => `admin.mentions.recent.${project || "*"}`;

export function loadRecent(project: string | null | undefined, store: Pick<Storage, "getItem"> | null = typeof localStorage === "undefined" ? null : localStorage): string[] {
  try {
    return readRecent(store?.getItem(keyOf(project)) ?? null);
  } catch {
    return [];
  }
}

export function saveRecent(project: string | null | undefined, path: string, store: Pick<Storage, "getItem" | "setItem"> | null = typeof localStorage === "undefined" ? null : localStorage): void {
  try {
    store?.setItem(keyOf(project), JSON.stringify(pushRecent(loadRecent(project, store), path)));
  } catch {
    // (nothing kept)
  }
}
