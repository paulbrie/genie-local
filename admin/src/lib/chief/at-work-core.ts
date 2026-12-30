// The "at work" block under a person's message on the Chief of Staff page (the owner, 2026-12-30: "What if we were
// showing the terminal stream under my question when it is working so that I don't have to open it in a separate
// window … I'm blind while the cos is working and I miss UX feedback"; agreed instead of the raw terminal): while the
// chief works on a message, what it does, in lines, under that message; folded into "worked 6 min · 23 commands" once
// its reply posts. Pure and client-safe, tested (at-work-core.test.ts): the block's scope in the chief's own
// transcript (`workBlocks`, run on the server over the parse of at-work-parse.ts), and what the page does with an
// answer (`mergeWork`, the header's and the fold's words, the pace).
//
// The scope of a message's block: from when the chief got it (the line the admin typed into its terminal for it,
// "Chat: 1 new message from … (main chat)", as its transcript received it: a prompt of its own when it was idle, or
// one Claude Code put into the turn it was in; else when the CLI printed it, read_at) until its reply (answered_at:
// `chat post --re M-n`, or a post in the stream after reading it) or the end of the turn it was in, whichever comes
// first. Two messages in one turn: each has its own scope, so the steps after the second came are in both (the chief
// works on both then, and each fold counts what it did while on it); on the page only the latest block of a stream is
// open while both are at work, the earlier one a line ("also on your later message"), so the same lines never show
// twice. Told but not yet taken up (the chief busy with a turn that hasn't reached it): "waiting", no lines, only what
// the chief is busy with. Never in it: a command's output, thinking, what a read, search or fetch returned, an edit's
// text, a prompt's words, a sub-agent's transcript (the parse keeps none of them).

/** A step's kind: a command (Bash), a file edited, any other call (a read, a search, a tool), a helper agent
 *  started, the chief's own words, a mark (interrupted, an API error). */
export type WorkKind = "cmd" | "edit" | "look" | "agent" | "say" | "mark";

/** What a call is doing, for the block's header ("Working · 3 min · running a command"). */
export type WorkAct = "command" | "reading" | "editing" | "web" | "staff" | "tool";

export type WorkStep = {
  /** its place from the parse's start */
  n: number;
  /** the revision it last changed at */
  v: number;
  at: string | null;
  kind: WorkKind;
  /** its line: a command's description (else `$ ` and the command's first line), "Edit src/x.ts", "Read …", the first
   *  line of its own words; masked before it is cut */
  text: string;
  /** a command shown by its own first line (it had no description): drawn as code */
  code?: true;
  act?: WorkAct;
  /** a call: no answer yet, answered, failed */
  state?: "run" | "ok" | "fail";
  /** sent to the background (a command, a helper agent) */
  bg?: true;
  /** an edit: lines in and out */
  plus?: number;
  minus?: number;
};

/** A delivery of the chat as the chief's transcript received it (never its words): where its messages are. */
export type WorkPrompt = {
  at: string | null;
  /** the parse's step count when it came: its steps are those after */
  after: number;
  main: boolean;
  threads: number[];
  /** "… and 3 more" threads: one not listed may be among them */
  more: boolean;
};

/** Where a turn of the chief's ended: the steps up to `after` were in it. */
export type WorkEnd = { at: string | null; after: number };

/** The chief's own transcript as parsed (at-work-parse.ts), what the scoping needs of it. */
export type WorkTimeline = {
  seq: number;
  steps: readonly WorkStep[];
  prompts: readonly WorkPrompt[];
  ends: readonly WorkEnd[];
  /** its last message: whether it called a tool, wrote words, its stop reason, when, and the steps by then */
  tail: { tool: boolean; words: boolean; stop: string | null; at: string | null; after: number } | null;
  firstAt: string | null;
  lastAt: string | null;
  /** read from its tail: what came before isn't in it */
  partial: boolean;
};

/** A person's message the chief was told of (chat-store.ts toldMessages). */
export type WorkMessage = { id: number; threadId: number | null; toldAt: Date | null; readAt: Date | null; answeredAt: Date | null };

/** The chief's terminal now (its pane): at work, waiting on a prompt there (a permission, a choice), idle; null unknown. */
export type ChiefState = "working" | "input" | "idle" | null;

/** Its pane's status (terminals.ts classify) as a block reads it: idle with work in the background is idle (its turn
 *  ended); anything not Claude is unknown. */
export function chiefStateOf(status: string | null | undefined): ChiefState {
  if (status === "claude-working") return "working";
  if (status === "claude-input") return "input";
  if (status === "claude-idle" || status === "claude-background") return "idle";
  return null;
}

/**
 * A message's block: waiting (told, not taken up yet), live (at work on it), ended (its turn ended with no reply), done
 * (the reply posted). `from` and `to`: its steps' numbers (from excluded; to null while live). `doing`: the header's
 * words while waiting or live.
 */
export type WorkBlock = {
  id: number;
  state: "waiting" | "live" | "ended" | "done";
  startedAt: string | null;
  endedAt: string | null;
  from: number;
  to: number | null;
  doing: string | null;
  commands: number;
  steps: number;
  /** its start is before what was read of the transcript: its counts are what was read */
  partial: boolean;
};

/** A block as the page gets it: with its steps new or changed since the page's cursor (all of them with `full`). */
export type WorkBlockView = WorkBlock & { lines?: WorkStep[]; full?: true };

/** GET /api/chief/at-work?stream=main|<n>&since=<cursor>&open=<id,…> */
export type WorkData = {
  now: string;
  stream: "main" | number;
  /** whether the chief's transcript could be read (else `why`) */
  known: boolean;
  why: string | null;
  /** the parse's `<epoch>.<rev>`: the next ask's `since` */
  cursor: string | null;
  /** the cursor was another parse's (or none): the page drops the steps it had */
  reset: boolean;
  blocks: WorkBlockView[];
};

/** How often the page asks while a block of the stream shown is waiting or live (or a message told has none yet). */
export const WORK_POLL_MS = 2_500;
/** lines shown while at work; "Show all" for the rest */
export const WORK_SHOWN = 6;
/** steps a block keeps (sent once, then only what changed): "Show all" shows these */
export const WORK_BLOCK_STEPS = 150;
/** a prompt for a message is looked for from this long before it was told (the line is typed, then marked told) */
const PROMPT_SLACK_MS = 15_000;
/** read_at is set by the CLI as it prints; its command started a little before */
const READ_SLACK_MS = 10_000;
/** the reply's command finished a little after answered_at */
const ANSWER_SLACK_MS = 1_000;
/** its last words with no stop reason recorded, its terminal not seen at work: its turn ended once this quiet */
const END_QUIET_MS = 45_000;
/** its terminal idle and nothing written for this long: its turn ended (a turn ended without words, an interruption) */
const IDLE_QUIET_MS = 5_000;
/** told and never taken up for this long: no block (the message's pill says "the chief told", as before) */
const WAITING_MS = 6 * 3600_000;
/** messages in the stream that get a block: the latest told */
export const WORK_MESSAGES = 20;

const ms = (v: Date | string | null | undefined): number | null => {
  if (!v) return null;
  const t = typeof v === "string" ? Date.parse(v) : v.getTime();
  return Number.isFinite(t) ? t : null;
};

/** Whether a delivery names a message's stream (the main chat, or its thread; one of "… and N more" may be it). */
export function covers(p: WorkPrompt, threadId: number | null): boolean {
  return threadId === null ? p.main : p.threads.includes(threadId) || p.more;
}

const ACT_WORDS: Record<WorkAct, string> = {
  command: "running a command",
  reading: "reading",
  editing: "editing",
  web: "looking on the web",
  staff: "waiting on staff",
  tool: "calling a tool",
};

/** What the chief is doing now by its latest step: a call not answered yet says its act; else thinking. */
export function doingOf(last: WorkStep | undefined, chief: ChiefState): string {
  if (chief === "input") return "waiting for an answer in its terminal";
  if (last?.state === "run" && last.act) return ACT_WORDS[last.act];
  return "thinking";
}

/** The steps of a block: those after `from`, up to `to` (all after while live). */
export function stepsIn(t: Pick<WorkTimeline, "steps">, from: number, to: number | null): WorkStep[] {
  return t.steps.filter((s) => s.n > from && (to === null || s.n <= to));
}

/**
 * The blocks of a stream's messages told to the chief, oldest first. Each from its delivery's prompt (the first one
 * naming its stream from shortly before it was told on, one delivery's messages sharing it, deliveries matched in
 * order), else from when the CLI printed it; until its reply or its turn's end, whichever is first. A turn's end: one
 * the parse marked (its last words with a stop reason, an interruption, a new prompt after its last words), or its
 * last words quiet for 45 s with its terminal not seen at work, or its terminal idle and nothing written for 5 s.
 */
export function workBlocks(t: WorkTimeline, messages: readonly WorkMessage[], now: Date | number, chief: ChiefState): WorkBlock[] {
  const nowMs = typeof now === "number" ? now : now.getTime();
  const lastMs = ms(t.lastAt);
  const firstMs = ms(t.firstAt);
  const told = messages
    .filter((m) => m.toldAt || m.readAt)
    .map((m) => ({ m, told: (ms(m.toldAt) ?? ms(m.readAt)) as number }))
    .sort((a, b) => a.told - b.told || a.m.id - b.m.id);
  // (each delivery's prompt once, in order: a later delivery never takes an earlier one's, received late in a turn)
  const taken = new Set<WorkPrompt>();
  const byTold = new Map<number, WorkPrompt | null>();
  const out: WorkBlock[] = [];
  for (const { m, told: toldMs } of told) {
    let prompt = byTold.get(toldMs);
    if (prompt === undefined || (prompt && !covers(prompt, m.threadId))) {
      prompt = t.prompts.find((p) => !taken.has(p) && (ms(p.at) ?? -Infinity) >= toldMs - PROMPT_SLACK_MS && covers(p, m.threadId)) ?? null;
      if (prompt) taken.add(prompt);
      byTold.set(toldMs, prompt);
    }
    let from: number;
    let startMs: number;
    const readMs = ms(m.readAt);
    if (prompt) {
      from = prompt.after;
      startMs = ms(prompt.at) ?? toldMs;
    } else if (readMs !== null) {
      startMs = readMs - READ_SLACK_MS;
      const first = t.steps.find((s) => (ms(s.at) ?? -Infinity) >= startMs);
      from = first ? first.n - 1 : t.seq;
    } else {
      // (told, not taken up: what the chief is busy with meanwhile, no lines; none past WAITING_MS, the pill says it)
      if (nowMs - toldMs > WAITING_MS) continue;
      const busy = chief === "working" || chief === "input" ? doingOf(t.steps.at(-1), chief) : null;
      out.push({ id: m.id, state: "waiting", startedAt: null, endedAt: null, from: t.seq, to: t.seq, doing: busy, commands: 0, steps: 0, partial: false });
      continue;
    }
    const partial = t.partial && (firstMs === null || startMs < firstMs);
    // the end of its turn: one marked, else the last words quiet (its terminal not at work), else its terminal idle
    let end: { to: number; at: number | null } | null = null;
    const marked = t.ends.find((e) => e.after > from);
    if (marked) end = { to: marked.after, at: ms(marked.at) };
    else if (t.tail && t.tail.after > from && !t.tail.tool && t.tail.words && chief !== "working" && chief !== "input") {
      const tailMs = ms(t.tail.at);
      const stopped = t.tail.stop === "end_turn" || t.tail.stop === "stop_sequence";
      if (stopped || chief === "idle" || (tailMs !== null && nowMs - tailMs >= END_QUIET_MS)) end = { to: t.tail.after, at: tailMs };
    }
    if (!end && chief === "idle" && lastMs !== null && nowMs - lastMs >= IDLE_QUIET_MS && lastMs >= startMs) end = { to: t.seq, at: lastMs };
    const answerMs = ms(m.answeredAt);
    let state: WorkBlock["state"];
    let to: number | null;
    let endMs: number | null;
    if (answerMs !== null && (!end || end.at === null || answerMs <= end.at)) {
      // (the reply: its steps up to answered_at, the reply's own command among them)
      state = "done";
      const after = t.steps.filter((s) => s.n > from && (ms(s.at) ?? Infinity) <= answerMs + ANSWER_SLACK_MS);
      to = after.at(-1)?.n ?? from;
      if (end && to > end.to) to = end.to;
      endMs = answerMs;
    } else if (end) {
      state = answerMs !== null ? "done" : "ended";
      to = end.to;
      endMs = end.at ?? lastMs;
    } else {
      state = "live";
      to = null;
      endMs = null;
    }
    const inside = stepsIn(t, from, to);
    out.push({
      id: m.id,
      state,
      startedAt: new Date(startMs).toISOString(),
      endedAt: endMs === null ? null : new Date(Math.max(endMs, startMs)).toISOString(),
      from,
      to,
      doing: state === "live" ? doingOf(inside.at(-1), chief) : null,
      commands: inside.filter((s) => s.kind === "cmd").length,
      steps: inside.length,
      partial,
    });
  }
  return out.sort((a, b) => a.id - b.id);
}

/**
 * A cursor's revision when it is this parse's (`<epoch>.<rev>`, as the last answer gave it), else null: the page then
 * gets everything again (`reset`).
 */
export function cursorRev(cursor: string | null | undefined, epoch: string, rev: number): number | null {
  const m = cursor ? /^([0-9a-z]{1,40})\.(\d{1,12})$/.exec(cursor) : null;
  return m && m[1] === epoch && Number(m[2]) <= rev ? Number(m[2]) : null;
}

/** A block's steps for the page: the latest WORK_BLOCK_STEPS, only those changed since `since` (null: all of them). */
export function linesOf(steps: readonly WorkStep[], since: number | null): WorkStep[] {
  const kept = steps.slice(-WORK_BLOCK_STEPS);
  return since === null ? kept : kept.filter((s) => s.v > since);
}

// ─── What the page does with an answer ──────────────────────────────────────

/** An answer's steps into those the page has for a block: all on a reset or a full list, else merged by number; then
 *  only those in its scope (after `from`, up to `to`), in order, the latest WORK_BLOCK_STEPS. */
export function mergeWork(have: readonly WorkStep[] | null | undefined, b: Pick<WorkBlockView, "lines" | "full" | "from" | "to">, reset: boolean): WorkStep[] {
  const base = reset || b.full || !have ? [] : have;
  const byN = new Map(base.map((s) => [s.n, s]));
  for (const s of b.lines ?? []) byN.set(s.n, s);
  return [...byN.values()]
    .filter((s) => s.n > b.from && (b.to === null || s.n <= b.to))
    .sort((a, b2) => a.n - b2.n)
    .slice(-WORK_BLOCK_STEPS);
}

/** "3 min", "just started", "1 h 40": how long, short. */
export function spanWords(fromIso: string | null, toIso: string | null, now: Date | number): string {
  const from = ms(fromIso);
  if (from === null) return "";
  const to = ms(toIso) ?? (typeof now === "number" ? now : now.getTime());
  const m = Math.max(0, Math.round((to - from) / 60_000));
  if (m < 1) return toIso ? "under a minute" : "just started";
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60}` : `${h} h`;
}

/** The header of a block at work: "Working · 3 min · running a command"; waiting: "Waiting · busy with …". */
export function headWords(b: WorkBlock, now: Date | number): string[] {
  if (b.state === "waiting") return b.doing ? ["Waiting", `the chief is busy with something else: ${b.doing}`] : ["Told", "the chief hasn't taken it up yet"];
  return ["Working", spanWords(b.startedAt, null, now), b.doing ?? "thinking"].filter(Boolean);
}

/** The folded line: "worked 6 min · 23 commands", and "no reply yet" for a turn that ended without one. */
export function foldWords(b: WorkBlock, now: Date | number): string {
  const span = spanWords(b.startedAt, b.endedAt ?? (typeof now === "number" ? new Date(now) : now).toISOString(), now);
  const count = b.commands ? `${b.commands}${b.partial ? "+" : ""} command${b.commands === 1 ? "" : "s"}` : b.steps ? `${b.steps}${b.partial ? "+" : ""} step${b.steps === 1 ? "" : "s"}` : "";
  return [`worked ${span}`, count, b.state === "ended" ? "no reply yet" : ""].filter(Boolean).join(" · ");
}

/** Whether a block is at work (its lines live). */
export const atWork = (b: Pick<WorkBlock, "state">) => b.state === "waiting" || b.state === "live";

/**
 * The block open by itself in a stream while at work: the latest message's the chief has taken up (its newest live
 * block), the earlier ones live a line, so the same lines never show twice. A block waiting has no lines: always
 * its own card, never the lead (the one before it is still what the chief is doing).
 */
export function leadOf(blocks: Iterable<Pick<WorkBlock, "id" | "state">>): number | null {
  let lead: number | null = null;
  for (const b of blocks) if (b.state === "live" && (lead === null || b.id > lead)) lead = b.id;
  return lead;
}

/** Whether the page asks again soon: a block at work, or a message told that has no block yet. */
export function workPollMs(blocks: Iterable<Pick<WorkBlock, "id" | "state">>, told: readonly number[]): number | null {
  const known = new Set<number>();
  for (const b of blocks) {
    if (atWork(b)) return WORK_POLL_MS;
    known.add(b.id);
  }
  return told.some((id) => !known.has(id)) ? WORK_POLL_MS : null;
}
