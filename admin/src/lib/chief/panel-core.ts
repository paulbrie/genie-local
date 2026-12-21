// The Chief of Staff page's project panel (step 2 of D-73), what it shows and in which order: pure and client-safe,
// tested in panel-core.test.ts. Beside a thread with a project, the project's open and in-progress tickets, its git, its
// decisions waiting and with the chief, and its other threads (the owner, 2026-12-20: "Open/in progress tickets, git,
// waiting decisions and related threads"); beside one whose project is only a tag, or with none, the thread's own staff,
// decisions and what happened. The tickets and git come from GET /api/chief/project (panel-api.ts, which caps the tickets
// here); the decisions and threads from what the page already reads every 5 s, so a decision answered in the panel shows
// answered everywhere at once.

import type { DecisionView } from "./api";
import type { ThreadDetail, ThreadSummary, WorkerView } from "./chat-api";
import type { ThreadView } from "./chat-core";
import type { TicketCounts, TicketProject, TicketView } from "./tickets-core";
import type { TimelineItem } from "./timeline-core";

// ─── What GET /api/chief/project says ───────────────────────────────────────

/** A commit as the panel lists it: its short hash, its subject's first line, when it was made. */
export type PanelCommit = { sha: string; subject: string; at: string };

/** Where a checkout's branch stands against origin, by local refs only (nothing is fetched for the panel). */
export type PanelSync = { origin: boolean; onOrigin: boolean; ahead: number; behind: number };

/**
 * The project's git, as its Git page reads it (its folder's repository, else its apps'): `none` (no repository of its
 * own: the Git page offers to start or import one), `reading` (not read yet: asked again shortly; the panel never waits
 * on git), `failed`, or what it is. `own`: the project's folder is a clone of this server's own repository (the same
 * origin), and what's shown is that repository (`dir`), the one the admin itself runs from; `cloneDir` the folder's.
 */
export type PanelGit =
  | { state: "none" }
  | { state: "reading" }
  | { state: "failed"; why: string }
  | {
      state: "ok";
      app: string;
      dir: string;
      own: boolean;
      cloneDir: string | null;
      branch: string | null;
      sync: PanelSync | null;
      /** files changed or new, not committed (git status's entries) */
      changes: number;
      commits: PanelCommit[];
      /** the project's other repositories (its apps'), by folder name: on the Git page */
      others: string[];
      readAt: string;
    };

/** The project's tickets for the panel: the counts, the ones shown (capped), how many more, the thread's own. */
export type PanelTickets = {
  counts: TicketCounts;
  shown: TicketView[];
  more: number;
  /** the thread's ticket, when it is one of those shown */
  mine: number | null;
  /** the thread's ticket when it isn't open or in progress any more (done), or not of this project */
  mineElse: { id: number; title: string; status: string } | null;
  /** whether the holders' terminals could be read (else no claim is "lapsed") */
  terminals: boolean;
  staleDays: number;
};

export type PanelProject = {
  slug: string;
  name: string;
  archived: boolean;
  /** an app of it has its dev or start server up; null when that couldn't be read */
  running: boolean | null;
  ports: number[];
  /** its production address, as its header shows it */
  production: string | null;
};

export type PanelData =
  | { known: false; slug: string; now: string }
  | { known: true; now: string; project: PanelProject; tickets: PanelTickets; git: PanelGit };

// ─── The tickets ────────────────────────────────────────────────────────────

/** How many tickets the panel lists before "N more on the board". */
export const PANEL_TICKETS = 8;

/**
 * The tickets the panel lists: in progress first (by the board's order), then to do, `cap` at most; the thread's own
 * ticket always among them when it is open or in progress (added after the cap if it would fall past it, and marked).
 */
export function panelTickets(p: Pick<TicketProject, "inProgress" | "open" | "moreOpen" | "counts"> | null | undefined, o: { cap?: number; ticket?: number | null } = {}): Pick<PanelTickets, "counts" | "shown" | "more" | "mine"> {
  const cap = o.cap ?? PANEL_TICKETS;
  if (!p) return { counts: { inProgress: 0, open: 0, stale: 0 }, shown: [], more: 0, mine: null };
  const all = [...p.inProgress, ...p.open];
  const total = p.counts.inProgress + p.counts.open;
  const shown = all.slice(0, cap);
  const own = o.ticket ? all.find((t) => t.id === o.ticket) : undefined;
  if (own && !shown.includes(own)) shown.push(own);
  return { counts: p.counts, shown, more: Math.max(0, total - shown.length), mine: own ? own.id : null };
}

// ─── The decisions ──────────────────────────────────────────────────────────

/** How many answered decisions, with the chief, the panel names before "N more". */
export const PANEL_WITH_CHIEF = 3;

/**
 * The project's decisions, from the page's list: those asked about it (their project) or in one of its threads. Open
 * ones first, the oldest asked first as on the Decisions tab, then those put off (soonest back first); then the
 * answered ones the chief is carrying out, the latest answer first, `cap` of them and how many more.
 */
export function panelDecisions(list: readonly DecisionView[] | null | undefined, o: { slug: string; threads?: Iterable<number>; cap?: number }): { waiting: DecisionView[]; withChief: DecisionView[]; moreWithChief: number } {
  const threads = new Set(o.threads ?? []);
  const mine = (list ?? []).filter((d) => d.project === o.slug || (d.threadId !== null && threads.has(d.threadId)));
  const at = (s: string | null | undefined) => (s ? Date.parse(s) : 0);
  const open = mine.filter((d) => d.state === "open").sort((a, b) => at(a.askedAt) - at(b.askedAt) || a.number - b.number);
  const off = mine.filter((d) => d.state === "snoozed").sort((a, b) => at(a.snoozedUntil) - at(b.snoozedUntil) || a.number - b.number);
  const answered = mine.filter((d) => d.state === "answered").sort((a, b) => at(b.answer?.at) - at(a.answer?.at) || b.number - a.number);
  const cap = o.cap ?? PANEL_WITH_CHIEF;
  return { waiting: [...open, ...off], withChief: answered.slice(0, cap), moreWithChief: Math.max(0, answered.length - cap) };
}

// ─── The threads ────────────────────────────────────────────────────────────

const LIVE_ORDER: Partial<Record<ThreadView, number>> = { needs_you: 0, working: 1, waiting: 2 };

/**
 * The project's other threads, from the rail's list (open ones, and those closed lately): needs you, then working, each
 * the latest changed first; then done and closed ones (folded on the page), the latest first. A tag's threads the same
 * way (the same stored project). The thread open is left out: it is beside the panel.
 */
export function panelThreads(threads: readonly ThreadSummary[], o: { slug: string; current: number | null }): { live: ThreadSummary[]; done: ThreadSummary[] } {
  const mine = threads.filter((t) => t.project === o.slug && t.id !== o.current);
  const changed = (a: ThreadSummary, b: ThreadSummary) => Date.parse(b.changedAt) - Date.parse(a.changedAt) || b.id - a.id;
  const live = mine.filter((t) => t.view in LIVE_ORDER).sort((a, b) => LIVE_ORDER[a.view]! - LIVE_ORDER[b.view]! || changed(a, b));
  const done = mine.filter((t) => !(t.view in LIVE_ORDER)).sort(changed);
  return { live, done };
}

/** The project's thread ids (to find its decisions asked in them), the thread open's too. */
export const threadIdsOf = (threads: readonly ThreadSummary[], slug: string, current: number | null): number[] => [
  ...new Set([...threads.filter((t) => t.project === slug).map((t) => t.id), ...(current ? [current] : [])]),
];

// ─── A thread with no project here: its own facts ───────────────────────────

/** How many of its staff, its decisions and what happened the panel shows for a thread of no project here. */
export const OWN_SHOWN = { staff: 6, decisions: 6, timeline: 5 } as const;

const STAFF_ORDER: Record<string, number> = { running: 0, waiting: 1, failed: 2, finished: 3 };
const DECISION_ORDER: Record<string, number> = { open: 0, snoozed: 1, answered: 2, done: 3, failed: 3, withdrawn: 4 };

/**
 * A thread's own facts for the panel when it has no project of this server (a tag only, or none): its staff (at work
 * first, then failed, then finished, the latest word first), its decisions (open, put off, answered, then closed ones,
 * the latest asked first within each), and the latest of what happened (oldest first, as the thread's timeline).
 */
export function ownFacts(t: Pick<ThreadDetail, "workers" | "decisions" | "timeline">): {
  staff: WorkerView[];
  moreStaff: number;
  decisions: DecisionView[];
  moreDecisions: number;
  timeline: TimelineItem[];
  earlier: number;
} {
  const staff = [...t.workers].sort((a, b) => (STAFF_ORDER[a.state] ?? 9) - (STAFF_ORDER[b.state] ?? 9) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const decisions = [...t.decisions].sort((a, b) => (DECISION_ORDER[a.state] ?? 9) - (DECISION_ORDER[b.state] ?? 9) || Date.parse(b.askedAt) - Date.parse(a.askedAt) || b.number - a.number);
  const items = t.timeline ?? [];
  return {
    staff: staff.slice(0, OWN_SHOWN.staff),
    moreStaff: Math.max(0, staff.length - OWN_SHOWN.staff),
    decisions: decisions.slice(0, OWN_SHOWN.decisions),
    moreDecisions: Math.max(0, decisions.length - OWN_SHOWN.decisions),
    timeline: items.slice(-OWN_SHOWN.timeline),
    earlier: Math.max(0, items.length - OWN_SHOWN.timeline),
  };
}

// ─── Words ──────────────────────────────────────────────────────────────────

/** A branch against origin, in words: "2 ahead, 1 behind origin", "in step with origin", "not on origin", "no origin". */
export function syncWords(s: PanelSync | null): string {
  if (!s) return "detached HEAD";
  if (!s.origin) return s.ahead ? `no origin remote · ${s.ahead} commit${s.ahead === 1 ? "" : "s"} on no remote` : "no origin remote";
  if (!s.onOrigin) return s.ahead ? `not on origin · ${s.ahead} commit${s.ahead === 1 ? "" : "s"} to push` : "not on origin";
  if (!s.ahead && !s.behind) return "in step with origin";
  return [s.ahead ? `${s.ahead} ahead` : "", s.behind ? `${s.behind} behind` : ""].filter(Boolean).join(", ") + " origin";
}

/** Changes not committed, in words: "nothing uncommitted", "1 uncommitted change", "12 uncommitted changes". */
export const changesWords = (n: number) => (n ? `${n} uncommitted change${n === 1 ? "" : "s"}` : "nothing uncommitted");

/** A commit's subject on one line, cut at a word to `max` characters (the whole of it goes in the tooltip). */
export function shortSubject(s: string, max = 72): string {
  const line = (s.split("\n")[0] ?? "").replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  const cut = line.slice(0, max - 1);
  const at = cut.lastIndexOf(" ");
  return `${(at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:.·-]+$/, "")}…`;
}

/** The section's heading count for the tickets: "3 in progress · 7 to do", or "nothing open". */
export function ticketsWords(c: TicketCounts): string {
  return [c.inProgress ? `${c.inProgress} in progress` : "", c.open ? `${c.open} to do` : ""].filter(Boolean).join(" · ") || "nothing open";
}

/** An answered decision in one line: "Yes · Paul · being carried out". */
export function withChiefWords(d: Pick<DecisionView, "answer">): string {
  return d.answer ? `${d.answer.option} · ${d.answer.by}` : "answered";
}
