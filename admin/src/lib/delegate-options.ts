// Pure (tested): how a delegated agent works, as picked in a task's right-click menu (task-board.tsx): its model and
// how hard it thinks. A new agent starts with them (`claude --model … --effort …`, its session only); an agent already
// running gets `/model` and `/effort` before its brief (task-delegate.ts), which Claude also saves as the default for
// every new session, so the default the user's settings held is put back (restoreDefaults).

/** Claude Code's model families, by their aliases (the CLI resolves each to its latest). */
export const MODELS = ["fable", "opus", "sonnet", "haiku"] as const;
export type Model = (typeof MODELS)[number];

export const MODEL_LABEL: Record<Model, string> = { fable: "Fable", opus: "Opus", sonnet: "Sonnet", haiku: "Haiku" };

export const isModel = (v: unknown): v is Model => typeof v === "string" && (MODELS as readonly string[]).includes(v);

/** Claude Code's effort levels, least to most (xhigh and max where the model has them). */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export const EFFORT_LABEL: Record<Effort, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

export const isEffort = (v: unknown): v is Effort => typeof v === "string" && (EFFORTS as readonly string[]).includes(v);

/** The line a delegation leaves in the ticket's thread: to whom, how (a fresh context, a model, an effort), the note. */
export function delegationLine(
  assignee: string,
  o: { fresh?: boolean; model?: Model | null; effort?: Effort | null; note?: string | null } = {},
): string {
  const how = [o.fresh ? "fresh context" : null, o.model ?? null, o.effort ? `${o.effort} effort` : null].filter(Boolean);
  return `Delegated to ${assignee}${how.length ? ` (${how.join(", ")})` : ""}${o.note ? `: ${o.note}` : ""}`;
}

/** "#10, #12 and #15". */
const idList = (ids: number[]) => {
  const refs = ids.map((id) => `#${id}`);
  return refs.length > 1 ? `${refs.slice(0, -1).join(", ")} and ${refs[refs.length - 1]}` : refs.join("");
};

/**
 * The one-line brief typed into the agent that gets several tickets at once, to do one after the other in the
 * order given (the board's "Delegate N…" on a selection, one agent for all). One line, as delegateBrief: tmux
 * submits at every newline. Each ticket is read through the local-genie MCP, as for one.
 */
export function delegateManyBrief(slug: string, tasks: { id: number; title: string }[], note: string | null): string {
  const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
  const order = tasks.map((t, i) => `${i + 1}) #${t.id} "${oneLine(t.title)}"`).join(", ");
  const parts = [
    `Tickets ${idList(tasks.map((t) => t.id))} of project "${slug}" are assigned to you, to do one after the other, in this order: ${order}.`,
    `For each in turn: read it with the local-genie MCP (list_tasks (project "${slug}"), list_task_comments and list_task_attachments (its id)), move it to in_progress when you start it (set_task_status), comment on the ticket with questions and progress (add_task_comment), and when it's finished set it to done with the commit sha; then go on to the next.`,
  ];
  if (note) parts.push(`Note: ${oneLine(note)}`);
  return parts.join(" ");
}

/** What a ticket's thread says of its place in a batch given to one agent: "2 of 3, in order #10, #12, #15" (then the note). */
export function batchNote(index: number, ids: number[], note: string | null): string {
  const place = `${index + 1} of ${ids.length}, in order ${ids.map((id) => `#${id}`).join(", ")}`;
  return note ? `${place}. ${note}` : place;
}

/** Where Claude Code keeps the defaults /model and /effort save for new sessions, in its user settings. */
const DEFAULT_KEYS = ["model", "effortLevel", "modelSettings", "fastMode"] as const;

/**
 * Claude's user settings after `/model` and `/effort` (`after`), with the defaults they held before (`before`) put
 * back: those commands save their choice as the default for every new session, and a delegation means it for its one
 * agent. Only those keys go back; anything else changed meanwhile stays. null: nothing to put back, or a file that
 * isn't settings.
 */
export function restoreDefaults(before: string | null, after: string | null): string | null {
  const parse = (t: string | null): Record<string, unknown> | null => {
    if (t === null || !t.trim()) return {};
    try {
      const o = JSON.parse(t);
      return o && typeof o === "object" && !Array.isArray(o) ? o : null;
    } catch {
      return null;
    }
  };
  const was = parse(before);
  const now = parse(after);
  if (!was || !now) return null;
  const out: Record<string, unknown> = { ...now };
  let changed = false;
  for (const k of DEFAULT_KEYS) {
    if (JSON.stringify(now[k]) === JSON.stringify(was[k])) continue;
    changed = true;
    if (was[k] === undefined) delete out[k];
    else out[k] = was[k];
  }
  return changed ? `${JSON.stringify(out, null, 2)}\n` : null;
}
