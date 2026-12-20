// The staff terminal of the project panel (staff-terminal.tsx; GET /api/chief/staff-terminal, staff-term-api.ts): which
// staff of a thread it shows, in which order, how often it asks, and how an answer's steps join what the page has. Pure
// and client-safe, tested (staff-term-core.test.ts). A thread's staff are the team's members joined to it (team-core.ts
// teamView: a report naming its agent with --agent, or joined to one by the start rule), so only the chief's agents
// working on that thread are ever read; another thread's agents, the chief's own messages and people's never are.

import type { TermDelta, TermStep } from "../agent-term-core";

import { elapsed } from "./chat-core";
import { teamView, type MemberState, type TeamMember, type TeamSource, type ThreadWorkerIn } from "./team-core";

/** One staffer of the thread, as the terminal's switcher and header show it. */
export type StaffEntry = {
  /** the team's key for it (`a:<agent>` or `w:<thread>:<name>`): what the page asks for */
  key: string;
  name: string;
  state: MemberState;
  /** at work: running, quiet mid-task, or waiting */
  active: boolean;
  /** "Opus" (its agent's), else the one the chief reported; null: not known */
  model: string | null;
  since: string | null;
  endedAt: string | null;
  /** when it last did something: its agent's last line, else the chief's last report of it */
  lastAt: string | null;
  /** the chief's agent whose steps are shown; null for a staffer with none here */
  agentId: string | null;
  /** an agent id the chief reported for it that isn't one of its agents read here (another session's, or gone) */
  reported: string | null;
  /** the chief's note from its report */
  note: string | null;
};

/** The terminal of the staffer picked: its steps since the page's cursor, or why there are none. */
export type StaffTerm = { key: string; agent: string; state: "ok"; partial: boolean; delta: TermDelta } | { key: string; agent: string; state: "missing" };

export type StaffTermData = {
  now: string;
  thread: number;
  /** whether the chief's agents could be read (else `why`) */
  known: boolean;
  why: string | null;
  /** at work first, the one most recently active first; then those ended in the last 30 minutes */
  staff: StaffEntry[];
  /** the staffer the answer is about (the one asked for, else the first) */
  picked: string | null;
  term: StaffTerm | null;
};

/** How often the page asks while a staffer of the thread is running (or quiet mid-task) with an agent, and otherwise. */
export const TERM_POLL_MS = 2_500;
export const TERM_IDLE_MS = 15_000;
/** steps the page keeps per staffer (the server keeps as many: agent-term-core TERM_STEPS) */
export const TERM_KEPT = 40;

const time = (iso: string | null) => (iso ? Date.parse(iso) || 0 : 0);

/**
 * A thread's staff as the terminal lists them: the team's members joined to it (teamView, the same joins as the pinned
 * "Staff at work" and the team panel), at work first, the most recently active first, then those ended in the last 30
 * minutes, the latest ended first.
 */
export function threadStaff(source: TeamSource, workers: readonly ThreadWorkerIn[], threadId: number, now: Date | number): StaffEntry[] {
  const view = teamView(source, [...workers], now);
  const agents = source.known ? source.agents : [];
  const entries = view.members
    .filter((m) => m.thread?.id === threadId)
    .map((m): StaffEntry => {
      const agent = m.agentId ? agents.find((a) => a.id === m.agentId) : undefined;
      const report = m.source === "thread" ? workers.find((w) => w.threadId === threadId && w.name === m.name) : undefined;
      return {
        key: m.key,
        name: m.name,
        state: m.state,
        active: m.active,
        model: m.model,
        since: m.since,
        endedAt: m.endedAt,
        lastAt: agent?.lastAt ?? (report ? report.updatedAt.toISOString() : m.since),
        agentId: m.agentId ?? null,
        reported: report?.agentId ?? null,
        note: m.note,
      };
    });
  return entries.sort((a, b) => (a.active === b.active ? 0 : a.active ? -1 : 1) || (a.active ? time(b.lastAt) - time(a.lastAt) : time(b.endedAt) - time(a.endedAt)) || a.key.localeCompare(b.key));
}

/** Whether the panel shows the terminal for a thread: one of its staff is at work (the page's own read of the team). */
export function termShown(members: readonly TeamMember[] | null | undefined, threadId: number): boolean {
  return !!members?.some((m) => m.thread?.id === threadId && m.active);
}

/**
 * The switcher's order, steady: the staff already shown keep their places, a newcomer joins after them, and at work
 * stays before ended. The server's order (the most recently active first) gives the first order only; two staff writing
 * turn about would otherwise swap places at every answer.
 */
export function steadyOrder(shown: readonly string[], staff: readonly StaffEntry[]): StaffEntry[] {
  const at = new Map(shown.map((k, i) => [k, i]));
  const known = staff.filter((e) => at.has(e.key)).sort((a, b) => at.get(a.key)! - at.get(b.key)!);
  const all = [...known, ...staff.filter((e) => !at.has(e.key))];
  return [...all.filter((e) => e.active), ...all.filter((e) => !e.active)];
}

/** The staffer shown: the one picked while it is listed, else the first (the most recently active at work). */
export function pickOf(staff: readonly StaffEntry[], picked: string | null): StaffEntry | null {
  return staff.find((e) => e.key === picked) ?? staff[0] ?? null;
}

/** The next ask: soon while a staffer with an agent runs (or is quiet mid-task), slowly otherwise. */
export function termPollMs(staff: readonly StaffEntry[]): number {
  return staff.some((e) => e.agentId && (e.state === "running" || e.state === "quiet")) ? TERM_POLL_MS : TERM_IDLE_MS;
}

/** An answer's steps into those the page has: all of them on a reset, else the new and the changed by number, those
 *  the server no longer keeps dropped; in order, the latest TERM_KEPT. */
export function mergeTerm(have: readonly TermStep[] | null | undefined, d: Pick<TermDelta, "reset" | "first" | "steps">): TermStep[] {
  const base = d.reset || !have ? [] : have.filter((s) => s.n >= d.first);
  const byN = new Map(base.map((s) => [s.n, s]));
  for (const s of d.steps) byN.set(s.n, s);
  return [...byN.values()].sort((a, b) => a.n - b.n).slice(-TERM_KEPT);
}

const STATE_WORDS: Record<MemberState, string> = {
  running: "running",
  quiet: "quiet: nothing written for 5 min+",
  waiting: "waiting",
  finished: "finished",
  failed: "failed",
  stopped: "stopped",
};

/** The header's words after the name: its model, its state, and for how long ("for 14 min", "finished 3 min ago"). */
export function entryWords(e: StaffEntry, now: Date | number): string[] {
  const since = e.since ? elapsed(e.since, now) : null;
  const ended = e.endedAt ? elapsed(e.endedAt, now) : null;
  const how = e.active ? (since ? (since === "just now" ? "just started" : `for ${since}`) : null) : ended ? (ended === "just now" ? "just now" : `${ended} ago`) : null;
  return [e.model, STATE_WORDS[e.state], how].filter((x): x is string => !!x);
}

/** Why a staffer has no terminal: the team unknown, an agent reported that isn't read here, or no agent at all. */
export function noTermWords(e: StaffEntry, team: { known: boolean; why: string | null }): string {
  if (!team.known) return `The chief's agents can't be read now${team.why ? `: ${team.why.replace(/\.$/, "")}` : ""}. ${e.name}'s steps show once they can.`;
  if (e.reported) return `Its agent (${e.reported.slice(0, 12)}) isn't one of the chief's agents read on this server, so its steps can't be shown here.`;
  return `No agent of the chief's${e.model ? ` (${e.model})` : ""}: a Codex or Muse run or a job on a server, whose steps aren't in a transcript the admin reads.${e.note ? ` The chief's note: ${e.note}` : ""}`;
}
