"use client";

import { Subject } from "subjecto";

/**
 * Global state for the floating terminal windows. Lives outside React (via
 * `subjecto`) and is mounted by `<TerminalDock>` in the root layout, so the
 * windows persist across route changes — navigating between pages no longer
 * unmounts them. Membership is mirrored to localStorage so it also survives a
 * full page reload (the tmux sessions themselves already do).
 *
 * `open`      — every window the user has opened.
 * `minimized` — the subset collapsed into the bottom dock bar (⊆ `open`).
 */
export type DockState = { open: string[]; minimized: string[] };

/**
 * Per-terminal live status. Kept in a separate, NON-persisted subject (status is
 * ephemeral) so any surface — a floating window, the bottom bar chip, the
 * management list — can render the same dot, including while a window is
 * collapsed (a minimized window stays mounted and keeps reporting).
 */
export type TermStatus =
  | "idle"
  | "busy"
  | "claude-working"
  | "claude-idle"
  | "claude-background"
  | "claude-input";
export const termStatus = new Subject<Record<string, TermStatus>>(
  {},
  { name: "terminalStatus" },
);
export function setTerminalStatus(name: string, status: TermStatus) {
  const cur = termStatus.getValue();
  if (cur[name] === status) return;
  termStatus.next({ ...cur, [name]: status });
}

/**
 * Authoritative live terminal list (name + status), refreshed by <TerminalDock>'s
 * poll of /api/terminals. Unlike `termStatus` (which only accumulates and never
 * prunes), this reflects exactly the sessions that currently exist — so surfaces
 * like the sidebar can list "currently working" terminals without showing dead
 * ones. NON-persisted: it's server-derived and ephemeral.
 */
export type SessionTokens = { input: number; output: number; total: number };
export type LiveTerminal = {
  /** tmux's session id: the same through a rename (lib/terminal-renames.ts) */
  id?: string;
  name: string;
  status: TermStatus;
  tokens?: SessionTokens | null; // cumulative session tokens (Claude only)
  /** claude-background: what's running, e.g. "1 shell", "2 agents" */
  background?: string | null;
  /** Memory (PSS) of the pane's process tree: its shell and everything it started. */
  memBytes?: number;
  /** The Chief of Staff (lib/chief-of-staff.ts): first in the lists, a row of its own in the sidebar. */
  chief?: boolean;
};
export const liveTerminals = new Subject<LiveTerminal[]>([], {
  name: "liveTerminals",
});
export function setLiveTerminals(list: LiveTerminal[]) {
  liveTerminals.next(list);
}

const KEY = "admin.terminals.dock";
const EMPTY: DockState = { open: [], minimized: [] };

// Start empty for a stable SSR/first-client render; `hydrateDock()` fills it in
// from localStorage after mount to avoid a hydration mismatch.
export const dock = new Subject<DockState>(EMPTY, { name: "terminalDock" });

function persist(s: DockState) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* private mode / no storage */
  }
}

function set(next: DockState) {
  persist(next);
  dock.next(next);
}

/** Restore persisted membership. Call once, client-side, after mount. */
export function hydrateDock() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return;
    const s = JSON.parse(raw);
    const open = Array.isArray(s.open) ? (s.open as string[]) : [];
    const minimized = Array.isArray(s.minimized)
      ? (s.minimized as string[]).filter((n) => open.includes(n))
      : [];
    dock.next({ open, minimized });
  } catch {
    /* ignore malformed state */
  }
}

// In one of the desktop's windows (a frame): terminals open in the page around it, over everything (app-shell's
// FramedPage sets this), not inside the frame.
let openElsewhere: ((name: string) => void) | null = null;
export function openTerminalsIn(fn: ((name: string) => void) | null) {
  openElsewhere = fn;
}

/** Open a window (or un-minimize + focus one that already exists). Moves the
 *  name to the end of `open` so it's the frontmost — on mobile the last visible
 *  terminal is the one shown full-screen. */
export function openTerminal(name: string) {
  if (openElsewhere) return openElsewhere(name);
  const s = dock.getValue();
  const open = s.open.includes(name)
    ? [...s.open.filter((n) => n !== name), name]
    : [...s.open, name];
  set({ open, minimized: s.minimized.filter((n) => n !== name) });
}

/** Close a window entirely (the tmux session keeps running). */
export function closeTerminal(name: string) {
  const s = dock.getValue();
  set({
    open: s.open.filter((n) => n !== name),
    minimized: s.minimized.filter((n) => n !== name),
  });
}

/** Collapse a window into the bottom dock bar. */
export function minimizeTerminal(name: string) {
  const s = dock.getValue();
  if (!s.open.includes(name) || s.minimized.includes(name)) return;
  set({ open: s.open, minimized: [...s.minimized, name] });
}

/** Restore a minimized window back to a floating window. */
export function restoreTerminal(name: string) {
  const s = dock.getValue();
  set({ open: s.open, minimized: s.minimized.filter((n) => n !== name) });
}

// How many times a renamed session took each name here: the dock keys a window by it (windowKey), so when a name
// passes to another session (the new Chief of Staff takes it from the former one, in the same poll), the window under
// that name is a new one attached to its new session, never the old one showing the session that went on elsewhere.
const generation = new Map<string, number>();

/** The React key of a terminal's window: its name, and a new one each time a renamed session took that name. */
export const windowKey = (name: string) => `${name}\u0000${generation.get(name) ?? 0}`;

/** Carry a window's dock membership over when its session is renamed. */
export function renameTerminal(oldName: string, next: string) {
  generation.set(next, (generation.get(next) ?? 0) + 1);
  const s = dock.getValue();
  // (never two windows of one name, whatever order renames come in)
  const moved = (names: string[]) => names.map((n) => (n === oldName ? next : n)).filter((n, i, all) => all.indexOf(n) === i);
  set({ open: moved(s.open), minimized: moved(s.minimized) });
}

/** Drop windows whose tmux session has disappeared. */
export function reconcileTerminals(existing: string[]) {
  const s = dock.getValue();
  const open = s.open.filter((n) => existing.includes(n));
  if (open.length === s.open.length) return;
  set({ open, minimized: s.minimized.filter((n) => open.includes(n)) });
}
