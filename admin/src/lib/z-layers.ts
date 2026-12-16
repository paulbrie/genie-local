import type { CSSProperties } from "react";

/**
 * The app's stacking bands, lowest to highest. Page content (sticky headers, drawers' insides, a page's own panels)
 * stays under 100, so the floating terminals always sit above whatever a page draws, and the small global controls stay
 * reachable above the terminals. Over all of them: what a person opens from wherever they are (a dialog, a menu, a
 * tooltip), so nothing a click opens can be covered by a window, however recently it was raised, or by an overlay.
 * Those three are set where they are drawn: ui/dialog.tsx, ui/alert-dialog.tsx, ui/sheet.tsx, ui/context-menu.tsx,
 * ui/select.tsx, ui/tooltip.tsx, and the hand-made menus through ui/menu-layer.tsx.
 */

/** The file explorer's file windows (Files, a project's Files tab) count up from here as they're raised: above the page, under the terminals. */
export const Z_FILE_WINDOWS = 1_000;

/**
 * Floating terminal windows count up from here as they're raised (only when one that isn't on top is: terminal-dock.tsx),
 * so they stay far under the bands above.
 */
export const Z_TERMINAL_WINDOWS = 10_000;

/** The ⌘K / Ctrl+K command palette: over every window. */
export const Z_COMMAND_PALETTE = 200_000;

/** App-wide controls above every terminal: the run dock, the minimized terminals bar, the Jarvis console, the upload list. */
export const Z_GLOBAL_CONTROLS = 1_000_000;

/** Full-screen terminal on phones, and Jarvis's speaking orb: on top of the windows and the controls. */
export const Z_GLOBAL_OVERLAY = 1_000_010;

/** The Agents overlay (agent-team-overlay.tsx): opened from a terminal, so over it, the phone's full-screen one too. */
export const Z_AGENT_TEAM = 1_000_020;

/**
 * Dialogs, alert dialogs and sheets, their backdrops too (and the confirm / prompt of ask-host.tsx): over every window
 * and overlay, the Agents overlay included, so one opened from a menu, a terminal or the overlay is in front of it. Two
 * open at once: the later one's portal comes later in <body>, so it is the one on top.
 */
export const Z_DIALOGS = 2_000_000;

/**
 * Menus and what pops up from a control: context menus and their submenus, dropdowns, selects, popovers, the hand-made
 * ones. Over the dialogs, so a menu opened in a dialog is over that dialog.
 */
export const Z_MENUS = 2_000_100;

/** Tooltips: over the menu or the dialog they explain. */
export const Z_TOOLTIPS = 2_000_200;

/** Toasts (ui/sonner.tsx): sonner's own default, the highest of all, said here so the order reads whole. */
export const Z_TOASTS = 999_999_999;

/**
 * A component's `style` with a layer's z-index under it (a caller's own z-index still wins): a plain object, or Base
 * UI's function of the component's state.
 */
export function atLayer<S>(
  z: number,
  style?: CSSProperties | ((state: S) => CSSProperties | undefined),
): CSSProperties | ((state: S) => CSSProperties) {
  return typeof style === "function" ? (state: S) => ({ zIndex: z, ...style(state) }) : { zIndex: z, ...style };
}
