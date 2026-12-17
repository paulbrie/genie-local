// A terminal renamed (its window's pencil, becoming the Chief of Staff or stopping, another tab, another browser) keeps
// its tmux session id ("$12"): two lists polled one after the other tell what was renamed, so whatever a browser keeps
// under the old name (its window, place and size, colour, font) follows it instead of being dropped as gone
// (terminal-dock.tsx). Pure, so terminal-renames.test.ts runs it directly.

/** A terminal as the poll lists it, as far as this goes. */
export type Named = { id?: string | null; name: string };

/**
 * [old name, new name] for each session of `before` called otherwise in `after`, in an order that can be carried out
 * one by one: a name taken by one is freed by the other first (the former Chief of Staff before the new one), and two
 * names swapped go through a third that no terminal can have (a NUL in it).
 */
export function renamedSince(before: readonly Named[], after: readonly Named[]): [string, string][] {
  const was = new Map(before.filter((t) => t.id).map((t) => [t.id!, t.name]));
  const pending: [string, string][] = [];
  for (const t of after) {
    const old = t.id ? was.get(t.id) : undefined;
    if (old !== undefined && old !== t.name) pending.push([old, t.name]);
  }
  const out: [string, string][] = [];
  while (pending.length) {
    const i = pending.findIndex(([, to]) => !pending.some(([from]) => from === to));
    if (i >= 0) {
      out.push(pending.splice(i, 1)[0]);
      continue;
    }
    const [from, to] = pending.shift()!;
    const aside = `${from}\u0000`;
    out.push([from, aside]);
    pending.push([aside, to]);
  }
  return out;
}
