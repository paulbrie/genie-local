"use client";

import { Subject } from "subjecto";

export type ViewMode = "grid" | "list";

/**
 * Ephemeral client-side UI state, held outside React via `subjecto`.
 * Server data stays in RSC/DB — these subjects only drive presentation.
 */
export const viewMode = new Subject<ViewMode>("grid", { name: "viewMode" });
export const search = new Subject<string>("", { name: "search" });
export const busy = new Subject<boolean>(false, { name: "busy" });

/** Whether the ⌘K / Ctrl+K command palette is open (components/command-palette.tsx). */
export const commandPalette = new Subject<boolean>(false, { name: "commandPalette" });

/** Whether the mobile nav drawer is open (below the `md` breakpoint only). */
export const mobileNav = new Subject<boolean>(false, { name: "mobileNav" });

/** Whether the "Report a bug or idea" dialog is open (components/feedback-dialog.tsx). */
export const feedbackDialog = new Subject<boolean>(false, { name: "feedbackDialog" });

/**
 * The Agents overlay (components/agent-team-overlay.tsx): open or not, and on whose team: a terminal's session, a
 * session by id, or (neither) the latest one that started agents; `agent`: with that agent's panel open. `seq` makes
 * each opening a fresh view.
 */
export type AgentTeamOpen = { open: boolean; terminal?: string; session?: string; agent?: string; seq: number };
export const agentTeam = new Subject<AgentTeamOpen>({ open: false, seq: 0 }, { name: "agentTeam" });
