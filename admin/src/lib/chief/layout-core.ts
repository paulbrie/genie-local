// The Chief of Staff page's columns and what its view column shows. Pure and client-safe, tested in layout-core.test.ts.
//
// The owner, 2026-12-20: "it is confusing to have the main chat open to the right; instead show in the 3rd column the
// project view … In this way it is clear what the chat is connected to, and we don't need the extra 'to' select", and
// on the page (D-73) "(c) General thread + request box". So the main chat is General, one more row of the rail opening
// in the view column as a thread does, never a side column; the composer writes to what the view shows. From 1024 px:
// the rail and the view (a thread, or General); beside a thread, from 1280 px, the project's panel (step 2 of D-73:
// "show in the 3rd column the project view … In this way it is clear what the chat is connected to"), below that a
// sheet opened from the thread's header. The panes come in this order in the page too (ChatView), so the keyboard and
// a screen reader go as the eye.

export type Column = "rail" | "view" | "project";

/** The columns from left to right from 1024 px (the project's panel from 1280), which is also their order in the page. */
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

// ─── The project's panel (step 2 of D-73) ───────────────────────────────────

/** From this window width the project's panel is the third column beside a thread; below it, a sheet. */
export const PANEL_FROM = 1280;
export const PANEL_QUERY = `(min-width: ${PANEL_FROM}px)`;

/**
 * What the panel beside a thread is about: a project of this server (`project`: its tickets, git, decisions and
 * threads), a thread's project that is only a tag (`tag`: no project of that folder name here), or none (`unset`).
 * Null for General (no panel: the view keeps its width), nothing picked, or a thread not known yet.
 */
export type PanelFor = { kind: "project"; slug: string; label: string; ticket: number | null } | { kind: "tag"; slug: string; label: string } | { kind: "unset" };

export function panelFor(v: View, t: { id: number; project: string | null; projectTag: { label: string; known: boolean } | null; ticket: number | null } | null | undefined): PanelFor | null {
  if (v.kind !== "thread" || !t || t.id !== v.id) return null;
  if (!t.project) return { kind: "unset" };
  if (t.projectTag?.known) return { kind: "project", slug: t.project, label: t.projectTag.label || t.project, ticket: t.ticket };
  return { kind: "tag", slug: t.project, label: t.projectTag?.label || t.project };
}

/**
 * How the panel shows: the third column (wide, open), a strip with its handle (wide, collapsed by this person), a sheet
 * opened from the thread's header (under PANEL_FROM: a drawer, full screen on a phone), or not at all.
 */
export type PanelMode = "column" | "strip" | "sheet" | "none";

export function panelMode(p: PanelFor | null, wide: boolean, collapsed: boolean): PanelMode {
  if (!p) return "none";
  if (!wide) return "sheet";
  return collapsed ? "strip" : "column";
}

/** The page's columns for a panel's mode: the third one while it's a column or a strip. */
export const columnsFor = (mode: PanelMode): Column[] => columnsOf({ project: mode === "column" || mode === "strip" });

/** Where this browser keeps a person's choice (collapsed or not), as the rail's width and the folds are kept. */
export const panelKey = (who: string) => `admin.chief.panel.${who}`;

/** Collapsed only when this person collapsed it: anything else stored, or nothing, is open. */
export const panelCollapsed = (raw: string | null) => raw === "closed";
