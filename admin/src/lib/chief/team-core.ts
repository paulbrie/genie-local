// The Chief of Staff page's "N staff · M advisors active" (pure, client-safe, tested). "Staff" are the agents the chief
// delegates work to (the owner's word, as "worker" is the Frontier page's simulation workers; the code's identifiers
// keep "worker"), advisors those asked only for advice. Two sources, never a terminal's
// screen: the chief's sub-agents as the admin already reads them for the Agents overlay and the sidebar's Chief of Staff
// row (lib/agent-team.ts: the transcripts Claude Code links for the chief's session), and the workers the chief reports
// in its threads (`cos -- thread worker`, chief_thread_workers). Advisor or worker is agent-team's `roleOf`: a Fable
// agent, or one whose brief opens by addressing it as an advisor; everything else, and everything reported in a thread,
// is a worker. A thread's worker given `--agent <id>` is that sub-agent: one entry, named and noted as the chief
// reported it, with the agent's model, live line and times, and its thread. One without is a worker of its own (a Codex
// run, a job on a server, another terminal), never matched by its name, which would guess; only when it and one of the
// chief's agents started together and nothing else could be either of them (`startJoins`) are they taken for one.

import type { ModelFamily } from "../agent-team-core";

import { elapsed } from "./chat-core";

/** A sub-agent as agent-team gives it (the fields used here). */
export type TeamAgentIn = {
  id: string;
  title: string;
  role: "advisor" | "worker";
  family: string;
  /** its model's id as the transcripts give it ("claude-opus-5-5"), for one of no family known (optional: older callers) */
  model?: string | null;
  state: "running" | "quiet" | "done" | "failed" | "stopped";
  startedAt: string | null;
  lastAt: string | null;
  doing: string | null;
};

/** What the chief's team source answered: its agents (and its Claude session's id, for their transcripts), or why they
 *  can't be known. */
export type TeamSource = { known: true; terminal: string; session?: string; agents: TeamAgentIn[] } | { known: false; why: string };

/** A worker the chief reported in a thread. */
export type ThreadWorkerIn = {
  threadId: number;
  threadTitle: string;
  name: string;
  state: "running" | "waiting" | "finished" | "failed";
  note: string | null;
  agentId: string | null;
  /** the model the chief reported (`thread staff --model`, migration 0054); absent or null: not reported */
  model?: string | null;
  startedAt: Date;
  updatedAt: Date;
};

export type MemberState = "running" | "quiet" | "waiting" | "finished" | "failed" | "stopped";

export type TeamMember = {
  key: string;
  kind: "advisor" | "worker";
  /** the name the chief reported it by in its thread, else the agent's brief's first line */
  name: string;
  /** the chief's note from its thread's report (null for an agent it didn't report) */
  note: string | null;
  /** the agent's own line: what it's doing (running), how it ended (finished, failed); null for one only reported */
  doing: string | null;
  /** the agent's brief's first line, when the row is named by the chief's report (source "both") */
  brief: string | null;
  state: MemberState;
  active: boolean;
  /** started at */
  since: string | null;
  /** ended at (not active) */
  endedAt: string | null;
  /** "Opus", "Sonnet" (the agent's), else the one the chief reported (`--model`); null: not known, or not reported */
  model: string | null;
  thread: { id: number; title: string } | null;
  /** the chief's agents, a thread's report, or both of them (one staffer) */
  source: "agent" | "thread" | "both";
  /** how a report and an agent were found to be one (source "both"): the agent's id given with it, or the start rule */
  joined: "id" | "start" | null;
  /** the chief's agent this row is (source "agent" or "both"): the id the Agents overlay opens it by; absent or null for a report alone */
  agentId?: string | null;
};

export type TeamView = {
  known: boolean;
  /** why the chief's agents can't be read (known: false) */
  why: string | null;
  /** null: unknown, never 0 for it */
  workers: number | null;
  advisors: number | null;
  members: TeamMember[];
};

/** An agent or a thread's worker that ended this long ago still shows, as "finished recently". */
export const RECENT_MS = 30 * 60_000;

/**
 * The start rule (`startJoins`): a staffer reported without `--agent` and one of the chief's staff agents are one when
 * they started at most this far apart (the chief reports it just before or after the Agent tool starts it; a long brief
 * takes a minute or two to write)…
 */
export const JOIN_START_MS = 3 * 60_000;
/** …and, both ended, ended at most this far apart (the chief reports it finished once it has read its result). */
export const JOIN_END_MS = 10 * 60_000;

const FAMILY_LABEL: Record<string, string> = { fable: "Fable", opus: "Opus", sonnet: "Sonnet", haiku: "Haiku" };

const agentActive = (a: TeamAgentIn) => a.state === "running" || a.state === "quiet";
const reportActive = (w: ThreadWorkerIn) => w.state === "running" || w.state === "waiting";
/** Shown in the team now: at work, or ended in the last 30 minutes. */
const agentShown = (a: TeamAgentIn, t: number) => agentActive(a) || (!!a.lastAt && t - Date.parse(a.lastAt) <= RECENT_MS);
const reportShown = (w: ThreadWorkerIn, t: number) => reportActive(w) || t - w.updatedAt.getTime() <= RECENT_MS;
/** An agent's model in words: its family, else its model's id (one not of the four), else null (not known yet). */
const agentModel = (a: TeamAgentIn) => FAMILY_LABEL[a.family] ?? (a.model ? a.model.slice(0, 40) : null);

/**
 * The start rule: which staffers reported without `--agent` are which of the chief's agents, when nothing else could be.
 * A report and an agent may be one when all of these hold: the report names no agent; the agent is staff (an advisor
 * isn't a thread's staffer) and no report names it; both are shown in the team now; both are at work, or both ended;
 * they started within JOIN_START_MS of each other and, ended, ended within JOIN_END_MS; and a model the report gives is
 * the agent's family (a Claude family known on both sides: "Codex" is never a Claude sub-agent). They are joined only
 * when each is the other's ONLY such match: two staffers started together, or two agents, and nothing is joined. Never
 * by name. Returns the agent's id for each report joined.
 */
export function startJoins(agents: readonly TeamAgentIn[], reports: readonly ThreadWorkerIn[], now: Date | number = Date.now()): Map<ThreadWorkerIn, string> {
  const t = typeof now === "number" ? now : now.getTime();
  const named = new Set(reports.flatMap((w) => (w.agentId ? [w.agentId] : [])));
  const free = agents.filter((a) => a.role === "worker" && !named.has(a.id) && a.startedAt && agentShown(a, t));
  const open = reports.filter((w) => !w.agentId && reportShown(w, t));
  const fits = (w: ThreadWorkerIn, a: TeamAgentIn) => {
    if (reportActive(w) !== agentActive(a)) return false;
    if (Math.abs(w.startedAt.getTime() - Date.parse(a.startedAt!)) > JOIN_START_MS) return false;
    if (!reportActive(w) && (!a.lastAt || Math.abs(w.updatedAt.getTime() - Date.parse(a.lastAt)) > JOIN_END_MS)) return false;
    if (w.model && (markFamily(w.model) === "other" || markFamily(w.model) !== a.family)) return false;
    return true;
  };
  const joins = new Map<ThreadWorkerIn, string>();
  for (const w of open) {
    const mine = free.filter((a) => fits(w, a));
    if (mine.length !== 1) continue;
    if (open.filter((x) => fits(x, mine[0])).length !== 1) continue;
    joins.set(w, mine[0].id);
  }
  return joins;
}

/**
 * The team as the page shows it: who's active (running, quiet mid-task, waiting), then who ended in the last 30 min.
 * One staffer is one entry: a report naming its agent (`--agent`), or joined to it by the start rule (startJoins), is
 * that agent's entry with the report's name, note and thread; the state and times are the agent's (what it really does).
 */
export function teamView(source: TeamSource, threadWorkers: ThreadWorkerIn[], now: Date | number = Date.now()): TeamView {
  const t = typeof now === "number" ? now : now.getTime();
  const agents = source.known ? source.agents : [];
  const byAgent = new Map<string, { w: ThreadWorkerIn; joined: "id" | "start" }>();
  for (const w of threadWorkers) if (w.agentId && agents.some((a) => a.id === w.agentId)) byAgent.set(w.agentId, { w, joined: "id" });
  for (const [w, id] of startJoins(agents, threadWorkers, t)) byAgent.set(id, { w, joined: "start" });
  const taken = new Set([...byAgent.values()].map((j) => j.w));

  const members: TeamMember[] = [];
  for (const a of agents) {
    const active = agentActive(a);
    const endedAt = active ? null : a.lastAt;
    if (!active && (!endedAt || t - Date.parse(endedAt) > RECENT_MS)) continue;
    const j = byAgent.get(a.id);
    const w = j?.w;
    members.push({
      key: `a:${a.id}`,
      kind: a.role,
      name: w?.name || a.title || a.id,
      note: w?.note ?? null,
      doing: a.doing,
      brief: w ? a.title || null : null,
      state: a.state === "done" ? "finished" : a.state,
      active,
      since: a.startedAt,
      endedAt,
      model: agentModel(a) ?? w?.model ?? null,
      thread: w ? { id: w.threadId, title: w.threadTitle } : null,
      source: w ? "both" : "agent",
      joined: j?.joined ?? null,
      agentId: a.id,
    });
  }
  for (const w of threadWorkers) {
    if (taken.has(w)) continue;
    const active = reportActive(w);
    if (!active && t - w.updatedAt.getTime() > RECENT_MS) continue;
    members.push({
      key: `w:${w.threadId}:${w.name}`,
      kind: "worker",
      name: w.name,
      note: w.note,
      doing: null,
      brief: null,
      state: w.state,
      active,
      since: w.startedAt.toISOString(),
      endedAt: active ? null : w.updatedAt.toISOString(),
      model: w.model ?? null,
      thread: { id: w.threadId, title: w.threadTitle },
      source: "thread",
      joined: null,
    });
  }
  const rank = (m: TeamMember) => (m.active ? 0 : 1);
  members.sort((a, b) => rank(a) - rank(b) || (a.kind === b.kind ? 0 : a.kind === "advisor" ? -1 : 1) || (b.since ?? "").localeCompare(a.since ?? ""));
  const live = members.filter((m) => m.active);
  return {
    known: source.known,
    why: source.known ? null : source.why,
    workers: source.known ? live.filter((m) => m.kind === "worker").length : null,
    advisors: source.known ? live.filter((m) => m.kind === "advisor").length : null,
    members,
  };
}

/** The header's words: "3 staff · 1 advisor active", "team unknown". */
export function teamLine(v: Pick<TeamView, "workers" | "advisors">): string {
  if (v.workers === null || v.advisors === null) return "team unknown";
  const n = (k: number, one: string) => `${k} ${one}${k === 1 ? "" : "s"}`;
  return `${v.workers} staff · ${n(v.advisors, "advisor")} active`;
}

// ─── The roll call: one mark per member in the header's button ──────────────

/** The Agents overlay's model families (its FAMILY colours); "other" is its neutral slate, for a model not known. */
export type MarkFamily = ModelFamily;
export type MarkState = "running" | "quiet" | "waiting" | "failed";
export type TeamMark = { key: string; kind: "advisor" | "worker"; family: MarkFamily; state: MarkState; member: TeamMember };
/** One group's marks as drawn: one row of big marks, or two of small ones, then "+N" for what doesn't fit. */
export type MarkGroup = { count: number; marks: TeamMark[]; rows: 1 | 2; cols: number; small: boolean; more: number };
export type TeamMarks = { known: false } | { known: true; staff: MarkGroup; advisors: MarkGroup; failed: MarkGroup };

/**
 * How many marks fit: in one row (11 px marks), then in two rows of at most `cols` (8 px marks, the same height), then
 * "+N" (`more`; a phone fades its last column instead). The header at its full width, and on a phone (`compact`, where
 * the words go and the numbers stay).
 */
export const MARKS_FIT = { wide: { oneRow: 8, cols: 8 }, compact: { oneRow: 5, cols: 4 } } as const;

const FAMILIES: readonly MarkFamily[] = ["fable", "opus", "sonnet", "haiku"];
/**
 * A member's model as the overlay colours it: its family, by the family's name as a word ("Opus", "Sonnet 4.5",
 * "claude-haiku-4-5", as the chief may report it), "other" when unknown (a staffer reported with no model or another
 * vendor's).
 */
export const markFamily = (model: string | null): MarkFamily => {
  const words = (model ?? "").toLowerCase().split(/[^a-z]+/);
  return FAMILIES.find((f) => words.includes(f)) ?? "other";
};

const MARK_ORDER: Record<MarkState, number> = { running: 0, waiting: 1, quiet: 2, failed: 3 };

function fold(marks: TeamMark[], compact: boolean): MarkGroup {
  const fit = compact ? MARKS_FIT.compact : MARKS_FIT.wide;
  const n = marks.length;
  if (n <= fit.oneRow) return { count: n, marks, rows: 1, cols: n, small: false, more: 0 };
  const cols = Math.min(Math.ceil(n / 2), fit.cols);
  return { count: n, marks: marks.slice(0, cols * 2), rows: 2, cols, small: true, more: Math.max(0, n - cols * 2) };
}

/**
 * The header's roll call: one mark per active member, staff and advisors apart (running, then waiting, then quiet;
 * the longest at it first, so a newcomer joins at the end), and those that failed in the last 30 minutes after them.
 * Finished and stopped ones aren't drawn (the panel lists them). Unknown team: no marks at all, never zero.
 */
export function teamMarks(v: TeamView, compact = false): TeamMarks {
  if (!v.known || v.workers === null || v.advisors === null) return { known: false };
  const mark = (m: TeamMember): TeamMark => ({ key: m.key, kind: m.kind, family: markFamily(m.model), state: m.state as MarkState, member: m });
  const ordered = (list: TeamMember[]) =>
    list.map(mark).sort((a, b) => MARK_ORDER[a.state] - MARK_ORDER[b.state] || (a.member.since ?? "").localeCompare(b.member.since ?? ""));
  const live = v.members.filter((m) => m.active);
  const failed = v.members.filter((m) => !m.active && m.state === "failed");
  return {
    known: true,
    staff: fold(ordered(live.filter((m) => m.kind === "worker")), compact),
    advisors: fold(ordered(live.filter((m) => m.kind === "advisor")), compact),
    failed: fold(
      failed.map(mark).sort((a, b) => (a.member.endedAt ?? "").localeCompare(b.member.endedAt ?? "")),
      compact,
    ),
  };
}

/** The button's accessible name: the sentence, "3 staff, 1 advisor active", a failure added; "team unknown". */
export function teamLabel(v: TeamView): string {
  if (!v.known || v.workers === null || v.advisors === null) return "team unknown: the chief's agents can't be read now";
  const failed = v.members.filter((m) => !m.active && m.state === "failed").length;
  return `${v.workers} staff, ${v.advisors} advisor${v.advisors === 1 ? "" : "s"} active${failed ? `, ${failed} failed in the last 30 minutes` : ""}`;
}

/** A mark's tooltip: its name, then "staff · Opus · running for 14 min" (the model only when known). */
export function markTip(m: TeamMember, now: Date | number): { name: string; line: string } {
  const since = m.since ? elapsed(m.since, now) : null;
  const ended = m.endedAt ? elapsed(m.endedAt, now) : null;
  const ago = (e: string) => (e === "just now" ? e : `${e} ago`);
  const state =
    m.state === "running"
      ? `running${since === "just now" ? ", just started" : since ? ` for ${since}` : ""}`
      : m.state === "quiet"
        ? `quiet: nothing written for 5 min or more${since ? `, started ${ago(since)}` : ""}`
        : m.state === "waiting"
          ? `waiting${since ? `, started ${ago(since)}` : ""}`
          : `${m.state}${ended ? ` ${ago(ended)}` : ""}`;
  const parts = [m.kind === "advisor" ? "advisor" : "staff", m.model, state, m.thread ? `T-${m.thread.id}` : null];
  return { name: m.name, line: parts.filter(Boolean).join(" · ") };
}
