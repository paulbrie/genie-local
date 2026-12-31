// The staffer's details in a thread's right column (components/chief/staff-details.tsx): which staffer the address
// names, which of the chief's agents it is (so which transcript to read), the links into it, how often it is asked
// again, and what to say about one with no transcript. Pure and client-safe, tested (staff-detail-core.test.ts).

import { agentTarget } from "./stands-core";
import type { TeamMember } from "./team-core";

/** A staffer is one per thread by name: `?thread=<n>&staff=<name>` is the address of its details. */
const NAME_MAX = 120;

/** The staffer's name from the address: any text without control characters, as long as a name can be; else none. */
export function parseStaffParam(raw: string | null | undefined): string | null {
  if (!raw || raw.length > NAME_MAX || /[\u0000-\u001f\u007f]/.test(raw)) return null;
  return raw.trim() ? raw : null;
}

/** The page's address for a staffer's details in a thread (the sidebar's agents open it). */
export const staffHref = (thread: number, name: string) => `/chief?thread=${thread}&staff=${encodeURIComponent(name)}`;

/**
 * The chief's agent a staffer is: the id its report gave with `--agent`, else the one the team joined it to (the start
 * rule), and only with the chief's terminal to ask. Null for a Codex or Muse run, a model label alone, a job elsewhere.
 */
export function staffAgentId(chiefName: string | null, worker: { agentId?: string | null } | null | undefined, member: Pick<TeamMember, "agentId"> | null | undefined): string | null {
  return agentTarget(chiefName, worker?.agentId, member)?.agent ?? null;
}

/** The thread and staffer name an agent is recorded under (the sidebar's agent link), or null when no thread records it. */
export function staffOfAgent(members: readonly TeamMember[] | null | undefined, agentId: string): { thread: number; name: string } | null {
  const m = members?.find((x) => x.agentId === agentId && x.thread);
  return m?.thread ? { thread: m.thread.id, name: m.name } : null;
}

/** Said on `window` by the sidebar when the page is already open: `{ detail: { thread, name } }` opens that staffer's details. */
export const STAFF_OPEN_EVENT = "admin:chief-open-staff";

/**
 * Where the sidebar leaves the staffer to open when it takes the page from another one (sessionStorage): the page's
 * first render, in a client navigation, still sees the old address, so it asks here too. Fresh for a few seconds only.
 */
export const STAFF_PENDING_KEY = "admin.chief.openStaff";
export const STAFF_PENDING_MS = 15_000;

/** Leaves the staffer for the page (client only); nothing when the browser keeps no storage. */
export function leavePendingStaff(found: { thread: number; name: string }): void {
  try {
    sessionStorage.setItem(STAFF_PENDING_KEY, JSON.stringify({ ...found, at: Date.now() }));
  } catch {
    /* the address alone then */
  }
}

export function parsePendingStaff(raw: string | null | undefined, now: number): { thread: number; name: string } | null {
  try {
    const v: unknown = JSON.parse(raw ?? "null");
    if (!v || typeof v !== "object") return null;
    const { thread, name, at } = v as { thread?: unknown; name?: unknown; at?: unknown };
    if (typeof thread !== "number" || !Number.isInteger(thread) || thread < 1 || typeof at !== "number" || now - at > STAFF_PENDING_MS || now < at - 1000) return null;
    const n = typeof name === "string" ? parseStaffParam(name) : null;
    return n ? { thread, name: n } : null;
  } catch {
    return null;
  }
}

/** Where the chief's agents are read, for the details: its terminal's session alone (strict), never another's. */
export const teamPath = (chiefName: string) => `/api/claude/team?terminal=${encodeURIComponent(chiefName)}&strict=1`;

/** One agent with its story (asked while its details are open, and only then). */
export const agentPath = (session: string, agent: string) => `/api/claude/team?session=${encodeURIComponent(session)}&agent=${encodeURIComponent(agent)}&story=1`;

/** How often the details ask again: 5 s while it runs (2 s while its story is being written), 15 s otherwise. */
export const DETAIL_LIVE_MS = 5_000;
export const DETAIL_IDLE_MS = 15_000;
export const DETAIL_PENDING_MS = 2_000;
export const detailPollMs = (live: boolean) => (live ? DETAIL_LIVE_MS : DETAIL_IDLE_MS);

/** What the details say of a staffer with no transcript to show, from what its thread recorded. */
export function noTranscriptWords(model: string | null | undefined, hasChief: boolean): string {
  if (!hasChief) return "There is no Chief of Staff terminal here, so there is no transcript to show: this is what its thread recorded.";
  const how = model ? `It was recorded as ${model}, not as an agent of the chief's` : "It was recorded without an agent of the chief's";
  return `${how} (no --agent), so there is no transcript to show: this is what its thread recorded.`;
}
