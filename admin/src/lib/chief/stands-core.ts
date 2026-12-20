// The pinned "Where it stands" block of a thread (chat-view.tsx): whether it is folded, whether the chief changed it
// while it was, and which of the chief's agents a staff line opens. Pure, tested (stands-core.test.ts).

import type { TeamMember } from "./team-core";

/** This browser's choice, per person: "0" folded, anything else (or nothing) open. */
export const standsKey = (who: string) => `admin.chief.stands.${who}`;
/** The `summaryAt` of each thread as it was last shown open (or first seen), per person: {threadId: iso}. */
export const standsSeenKey = (who: string) => `admin.chief.stands.seen.${who}`;

/** Open unless this browser folded it. */
export const standsOpen = (stored: string | null) => stored !== "0";

/** The seen map as stored; anything unreadable is nothing seen. */
export function parseSeen(raw: string | null): Record<string, string> {
  try {
    const v: unknown = JSON.parse(raw ?? "{}");
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    return {};
  }
}

/** A thread's key in the seen map (not a bare number: those keys would be kept in number order, not in order of use). */
export const seenKeyOf = (thread: number) => `t${thread}`;

/** Keep the map small: the latest 50 threads' entries (insertion order; an updated key moves to the end). */
export function withSeen(seen: Record<string, string>, thread: number, at: string): Record<string, string> {
  const rest = Object.entries(seen).filter(([k]) => k !== seenKeyOf(thread));
  return Object.fromEntries([...rest, [seenKeyOf(thread), at]].slice(-50));
}

/**
 * The "updated" dot of the folded line: the chief changed where it stands since this person last had it open or in
 * sight. Nothing seen yet for the thread: no dot (the first look is recorded, not alarmed).
 */
export function standsUpdated(folded: boolean, summaryAt: string | null, seenAt: string | undefined): boolean {
  return folded && !!summaryAt && !!seenAt && seenAt !== summaryAt;
}

/**
 * Which agent a staff line opens in the Agents overlay: the id the chief reported with `--agent`, else the one the team
 * joined it to (a start-rule join), and only with the chief's terminal to ask the overlay on. A Codex or Muse run, a job
 * on a server: no agent, no link.
 */
export function agentTarget(chiefName: string | null, reported: string | null | undefined, member: Pick<TeamMember, "agentId"> | null | undefined): { terminal: string; agent: string } | null {
  const agent = reported || member?.agentId || null;
  return chiefName && agent ? { terminal: chiefName, agent } : null;
}

/** The team's row for a thread's staffer: the one in this thread by that name (a name is one per thread). */
export function memberOf(members: readonly TeamMember[] | undefined, thread: number, name: string): TeamMember | null {
  return members?.find((m) => m.thread?.id === thread && m.name === name) ?? null;
}
