// The list's state across refreshes (T-983), pure so it is tested (list-state.test.ts): which item stays highlighted when
// the same query's list is fetched again, how the project's own files and the rest of the server's merge, and which
// keys leave the list alone.

export type Hit = { path: string; dir: boolean };

/** After a refetch for the same token and query: the highlighted item's place in the new list (by path), else 0. */
export function nextIndexAfterRefresh(prevItems: readonly Hit[], prevIndex: number, newItems: readonly Hit[]): number {
  const was = prevItems[prevIndex]?.path;
  if (was === undefined) return 0;
  const at = newItems.findIndex((h) => h.path === was);
  return at < 0 ? 0 : at;
}

/** The project's own files first, then the others' (the same path once). */
export function mergeHits(own: readonly Hit[], others: readonly Hit[]): Hit[] {
  const seen = new Set(own.map((h) => h.path));
  return [...own, ...others.filter((h) => !seen.has(h.path))];
}

/** Keys that neither move the caret nor change the text, or that the open list handles itself: no refetch on their keyup. */
const QUIET_KEYS = new Set(["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape", "Shift", "Control", "Alt", "AltGraph", "Meta", "OS", "CapsLock", "NumLock", "ScrollLock", "Fn", "FnLock", "Hyper", "Super", "Symbol", "SymbolLock", "ContextMenu", "Pause", "PrintScreen", "Insert", "Dead", "Process", "Unidentified"]);
export const isQuietKey = (key: string): boolean => QUIET_KEYS.has(key) || /^F\d{1,2}$/.test(key);
