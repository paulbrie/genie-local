// The Chief of Staff page's columns and what its view column shows. Pure and client-safe, tested in layout-core.test.ts.
//
// The owner, 2026-12-20: "it is confusing to have the main chat open to the right; instead show in the 3rd column the
// project view … In this way it is clear what the chat is connected to, and we don't need the extra 'to' select", and
// on the page (D-73) "(c) General thread + request box". So the main chat is General, one more row of the rail opening
// in the view column as a thread does, never a side column; the composer writes to what the view shows. From 1024 px:
// the rail and the view (a thread, or General). The project's panel, the third column, is step 2: `columnsOf` takes it
// already. The panes come in this order in the page too (ChatView), so the keyboard and a screen reader go as the eye.

export type Column = "rail" | "view" | "project";

/** The columns from left to right from 1024 px, which is also their order in the page. */
export function columnsOf(o: { project?: boolean } = {}): Column[] {
  return o.project ? ["rail", "view", "project"] : ["rail", "view"];
}

/**
 * What the view shows when nothing was picked (a page opened without `?thread=`): General, as the main chat was (the
 * closest to before), or "empty", a quiet line saying what to pick. The owner hasn't said which yet: change it here.
 */
export const NOTHING_PICKED: "general" | "empty" = "general";

/** What the view column shows: General (the main chat), a thread, or nothing yet. */
export type View = { kind: "general" } | { kind: "thread"; id: number } | { kind: "empty" };

/** The view for the page's state: a thread open; else General once picked (or by NOTHING_PICKED); else nothing. */
export function viewOf(threadId: number | null, picked: boolean, nothing: typeof NOTHING_PICKED = NOTHING_PICKED): View {
  if (threadId !== null) return { kind: "thread", id: threadId };
  return picked || nothing === "general" ? { kind: "general" } : { kind: "empty" };
}

/**
 * Where the composer (the chat bar) writes: always what the view shows, General (`thread: null`) or the thread open;
 * nothing while the view is empty. `key` names its draft: each view keeps its own words and files.
 */
export type ComposerTarget = { thread: number | null; key: string; label: string; placeholder: string };

export function composerTarget(v: View): ComposerTarget | null {
  if (v.kind === "empty") return null;
  if (v.kind === "general") return { thread: null, key: "general", label: "Message to General", placeholder: "Message the chief in General…" };
  return { thread: v.id, key: `t${v.id}`, label: `Message to thread T-${v.id}`, placeholder: `Reply in T-${v.id}…` };
}
