// One ticket at a time (projects.one_at_a_time): which ticket of a project stands in the way of starting another.
// Pure, tested (project-lock-core.test.ts); the same rule as tools/local-genie-mcp/claims.mjs lockingTask, for the
// admin's side (delegating, a new agent, the portal's Start work): project-lock.ts reads the rows and the terminals.

export type LockCandidate = { id: number; title: string; status: string; assignee: string | null; claimedUntil: Date | null };

/**
 * The ticket, other than `taskId`, in progress and still held: its assignee's terminal is open (`live`), or its
 * lease (`claimedUntil`) hasn't run out. One whose agent went away blocks nothing. Null when none.
 */
export function lockingTicket<T extends LockCandidate>(tasks: T[], taskId: number | null, live: Set<string>, now = Date.now()): T | null {
  return (
    tasks.find(
      (t) =>
        t.id !== taskId &&
        t.status === "in_progress" &&
        t.assignee !== null &&
        (live.has(t.assignee) || (t.claimedUntil !== null && t.claimedUntil.getTime() > now)),
    ) ?? null
  );
}

/** The sentence that refuses: who is on what, so the reader knows what to wait for. */
export function lockMessage(t: { id: number; title: string; assignee: string | null }, project: string): string {
  return `${project} works one ticket at a time, and #${t.id} ("${t.title}") is under way${t.assignee ? ` with ${t.assignee}` : ""}: wait for it, or finish or release it first.`;
}
