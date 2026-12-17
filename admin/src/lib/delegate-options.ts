// Pure (tested): how a delegated agent works, as picked in a task's right-click menu (task-board.tsx): its model and
// how hard it thinks. A new agent starts with them (`claude --model … --effort …`, its session only); an agent already
// running gets `/model` and `/effort` before its brief (task-delegate.ts), which Claude also saves as the default for
// every new session, so the default the user's settings held is put back (restoreDefaults). And which live terminal
// may take a ticket now (delegateRule): the Chief of Staff whatever it's doing.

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

/** A ticket as the delegation pickers mention it: what an agent is on, what it had last. */
export type TicketRef = { id: number; title: string; status: string; project: string };

/** What delegateRule says of a live terminal for some tickets. */
export type DelegateVerdict = {
  /** why it isn't offered, short (the menus); null: it is */
  why: string | null;
  /** the same as a sentence, which the server answers with */
  reason: string | null;
  /** a fact said beside one that is offered: the Chief of Staff's "on #955 · armata · takes more" */
  note: string | null;
  /** its /model and /effort go before the brief */
  tune: boolean;
  /** a model or an effort was asked for and it keeps its own (the Chief of Staff) */
  kept: boolean;
};

/**
 * Whether a live terminal can be given tickets `ids` now, and how: a ticket's Delegate to and Delegate with clear
 * context, the drawer's list, Delegate N…, and the actions behind them, which refuse what this refuses (the typing
 * itself checks again: task-delegate.ts). An agent on another ticket in progress isn't given more: one task in its
 * context at a time, and its brief would land in the middle of that work. The Chief of Staff is: it delegates, so it
 * holds several, and whatever it's doing (working, background work) its brief waits its turn in Claude's queue; only
 * a /clear is refused while it holds another one (it would lose that work), and it keeps its own model and effort
 * (typed into it at work they'd land mid-task, and its model is its, not one ticket's). Nobody's brief goes into a
 * prompt (a permission, a choice): typed text could answer it.
 */
export function delegateRule(
  target: { name: string; status: string; chief: boolean; holding: readonly TicketRef[] },
  ids: readonly number[],
  ask: { fresh?: boolean; tune?: boolean } = {},
): DelegateVerdict {
  const { name, status, chief } = target;
  const others = target.holding.filter((t) => t.status === "in_progress" && !ids.includes(t.id));
  const first = others[0];
  const on = first ? `#${first.id}${others.length > 1 ? ` +${others.length - 1}` : ""} · ${first.project}` : null;
  const onWords = first ? `#${first.id} (${first.project})${others.length > 1 ? ` and ${others.length - 1} more` : ""}` : "";
  const no = (why: string, reason: string): DelegateVerdict => ({ why, reason, note: null, tune: false, kept: false });
  if (!status.startsWith("claude-")) return no("not Claude", `"${name}" isn't running Claude`);
  if (on && !chief) return no(`on ${on}`, `${name} is on ${onWords}, still in progress: pick a free agent`);
  if (on && ask.fresh) {
    return no(`on ${on} · keeps its context`, `${name} is on ${onWords}, still in progress: a /clear would lose that work. Send it without one`);
  }
  if (status === "claude-input") return no("at a prompt", `"${name}" is waiting on a prompt (permission or choice); answer it first`);
  // (a /clear, and another agent's /model and /effort, go into an idle Claude only: at work it would take them mid-task)
  if ((ask.fresh || (ask.tune && !chief)) && status !== "claude-idle") {
    const what = ask.fresh ? "its context can only be cleared" : "its model and effort can only be set";
    return status === "claude-working"
      ? no("working", `"${name}" is working: ${what} when it's idle`)
      : no("background work", `"${name}" has work running in the background: ${what} when it's idle`);
  }
  return { why: null, reason: null, note: chief && on ? `on ${on} · takes more` : null, tune: !!ask.tune && !chief, kept: !!ask.tune && chief };
}

/**
 * What the brief adds for an agent that holds other tickets (the Chief of Staff): this one comes on top of them, and
 * they stay its own. null when it holds none.
 */
export function alongsideLine(others: readonly TicketRef[]): string | null {
  if (!others.length) return null;
  const refs = others.map((t) => `#${t.id} ("${t.title.replace(/\s+/g, " ").trim()}", ${t.project})`);
  const list = refs.length > 1 ? `${refs.slice(0, -1).join(", ")} and ${refs[refs.length - 1]}` : refs[0];
  return `It comes on top of what you're on, ${list}, not in its place: keep ${others.length > 1 ? "those" : "that one"} going, don't release or close ${others.length > 1 ? "them" : "it"} for this.`;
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
export function delegateManyBrief(
  slug: string,
  tasks: { id: number; title: string }[],
  note: string | null,
  /** the tickets it's on already (the Chief of Staff): alongsideLine */
  others: readonly TicketRef[] = [],
): string {
  const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
  const order = tasks.map((t, i) => `${i + 1}) #${t.id} "${oneLine(t.title)}"`).join(", ");
  const parts = [
    `Tickets ${idList(tasks.map((t) => t.id))} of project "${slug}" are assigned to you, to do one after the other, in this order: ${order}.`,
    `For each in turn: read it with the local-genie MCP (list_tasks (project "${slug}"), list_task_comments and list_task_attachments (its id)), move it to in_progress when you start it (set_task_status), comment on the ticket with questions and progress (add_task_comment), and when it's finished set it to done with the commit sha; then go on to the next.`,
  ];
  const along = alongsideLine(others);
  if (along) parts.push(along.replace("It comes", "They come"));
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
