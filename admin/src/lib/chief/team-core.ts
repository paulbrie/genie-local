// The Chief of Staff page's "N staff · M advisors active" (pure, client-safe, tested). "Staff" are the agents the chief
// delegates work to (the owner's word, as "worker" is the Frontier page's simulation workers; the code's identifiers
// keep "worker"), advisors those asked only for advice. Two sources, never a terminal's
// screen: the chief's sub-agents as the admin already reads them for the Agents overlay and the sidebar's Chief of Staff
// row (lib/agent-team.ts: the transcripts Claude Code links for the chief's session), and the workers the chief reports
// in its threads (`cos -- thread worker`, chief_thread_workers). Advisor or worker is agent-team's `roleOf`: a Fable
// agent, or one whose brief opens by addressing it as an advisor; everything else, and everything reported in a thread,
// is a worker. A thread's worker given `--agent <id>` is that sub-agent (one entry, shown with its thread); one without
// is a worker of its own (a Codex run, a job on a server, another terminal): never matched by its name, which would
// guess.

/** A sub-agent as agent-team gives it (the fields used here). */
export type TeamAgentIn = {
  id: string;
  title: string;
  role: "advisor" | "worker";
  family: string;
  state: "running" | "quiet" | "done" | "failed" | "stopped";
  startedAt: string | null;
  lastAt: string | null;
  doing: string | null;
};

/** What the chief's team source answered: its agents, or why they can't be known. */
export type TeamSource = { known: true; terminal: string; agents: TeamAgentIn[] } | { known: false; why: string };

/** A worker the chief reported in a thread. */
export type ThreadWorkerIn = {
  threadId: number;
  threadTitle: string;
  name: string;
  state: "running" | "waiting" | "finished" | "failed";
  note: string | null;
  agentId: string | null;
  startedAt: Date;
  updatedAt: Date;
};

export type MemberState = "running" | "quiet" | "waiting" | "finished" | "failed" | "stopped";

export type TeamMember = {
  key: string;
  kind: "advisor" | "worker";
  name: string;
  /** what it's doing (running), how it ended (finished, failed) */
  doing: string | null;
  state: MemberState;
  active: boolean;
  /** started at */
  since: string | null;
  /** ended at (not active) */
  endedAt: string | null;
  model: string | null;
  thread: { id: number; title: string } | null;
  source: "agent" | "thread";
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

const FAMILY_LABEL: Record<string, string> = { fable: "Fable", opus: "Opus", sonnet: "Sonnet", haiku: "Haiku" };

/** The team as the page shows it: who's active (running, quiet mid-task, waiting), then who ended in the last 30 min. */
export function teamView(source: TeamSource, threadWorkers: ThreadWorkerIn[], now: Date | number = Date.now()): TeamView {
  const t = typeof now === "number" ? now : now.getTime();
  const agents = source.known ? source.agents : [];
  const byAgent = new Map<string, ThreadWorkerIn>();
  for (const w of threadWorkers) if (w.agentId && agents.some((a) => a.id === w.agentId)) byAgent.set(w.agentId, w);

  const members: TeamMember[] = [];
  for (const a of agents) {
    const active = a.state === "running" || a.state === "quiet";
    const endedAt = active ? null : a.lastAt;
    if (!active && (!endedAt || t - Date.parse(endedAt) > RECENT_MS)) continue;
    const w = byAgent.get(a.id);
    members.push({
      key: `a:${a.id}`,
      kind: a.role,
      name: a.title || a.id,
      doing: a.doing ?? w?.note ?? null,
      state: a.state === "done" ? "finished" : a.state,
      active,
      since: a.startedAt,
      endedAt,
      model: FAMILY_LABEL[a.family] ?? null,
      thread: w ? { id: w.threadId, title: w.threadTitle } : null,
      source: "agent",
    });
  }
  for (const w of threadWorkers) {
    if (w.agentId && byAgent.get(w.agentId) === w) continue;
    const active = w.state === "running" || w.state === "waiting";
    if (!active && t - w.updatedAt.getTime() > RECENT_MS) continue;
    members.push({
      key: `w:${w.threadId}:${w.name}`,
      kind: "worker",
      name: w.name,
      doing: w.note,
      state: w.state,
      active,
      since: w.startedAt.toISOString(),
      endedAt: active ? null : w.updatedAt.toISOString(),
      model: null,
      thread: { id: w.threadId, title: w.threadTitle },
      source: "thread",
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
