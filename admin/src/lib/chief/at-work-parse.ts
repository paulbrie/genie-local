import { maskSecrets } from "../agent-story-core";
import { commandText, sayText } from "../agent-term-core";
import { stepText, stripReminders } from "../agent-team-core";

import type { WorkAct, WorkEnd, WorkPrompt, WorkStep, WorkTimeline } from "./at-work-core";

/**
 * The chief's own transcript (its Claude Code session's `<session>.jsonl`), read one line at a time for the "at work"
 * blocks under people's messages (at-work-core.ts says what a block is). Pure, tested (at-work-parse.test.ts); fed by
 * the staff terminal's tail reader (agent-term.ts tailReader). The staff terminal's parse is the model (agent-term-core
 * .ts), with less kept: a command's description as its author wrote it (one line; a command without one, its first
 * line, as the staff terminal shows it), a file edited and its +/− line counts, any other call in a line (`stepText`;
 * a helper agent by its description only, never its brief), the first line of its own words between calls, a call's
 * "failed", and marks (interrupted, an API error). Never: a command's output or a failure's text (none is kept at all,
 * not even a tail), its thinking, what a read, search or fetch returned, an edit's text, the prompts it received (they
 * quote people: of the lines the admin types for the chat only where the messages are, "main chat", "thread T-4", is
 * kept, to find a message's start), anything a sub-agent wrote (`isSidechain` lines are skipped; a sub-agent's own
 * transcript is never read here). Each text through the Agents masking of agent-team-core (`maskSecrets`, after the servers'
 * line cleaning in commandText/sayText) before it is cut. Where its turns ended is kept too, for a block's end.
 */

export type WorkParse = WorkTimeline & {
  /** this parse's own name: a cursor of another parse (the file replaced, read again from its tail) starts over */
  epoch: string;
  rev: number;
  steps: WorkStep[];
  prompts: WorkPrompt[];
  ends: WorkEnd[];
  /** a call's id → its step's n (only for the steps kept) */
  calls: Map<string, number>;
  cwd: string | null;
  /** the assistant message the tail is about */
  tailId: string | null;
};

/** steps kept: a day or more of a chief's work; a block's own are kept apart once its reply posts (at-work-api.ts) */
export const WORK_STEPS = 3000;
const WORK_PROMPTS = 400;
const WORK_ENDS = 400;
const SAY_MAX = 200;
const DESC_MAX = 160;
const CODE_MAX = 120;

const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const AGENT_TOOLS = new Set(["Agent", "Task"]);
const READ_TOOLS = new Set(["Read", "Grep", "Glob", "LS", "NotebookRead"]);
const WEB_TOOLS = new Set(["WebFetch", "WebSearch"]);
/** a stop reason that ends a turn (a call's is "tool_use") */
const END_STOPS = new Set(["end_turn", "stop_sequence"]);

let epochs = 0;
const BOOT = Date.now().toString(36);

export function newWorkParse(fromStart: boolean): WorkParse {
  return {
    epoch: `${BOOT}w${(++epochs).toString(36)}`,
    rev: 0,
    seq: 0,
    steps: [],
    prompts: [],
    ends: [],
    calls: new Map(),
    cwd: null,
    tail: null,
    tailId: null,
    firstAt: null,
    lastAt: null,
    partial: !fromStart,
  };
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const lineCount = (v: unknown) => (typeof v === "string" && v.length ? v.split("\n").length : 0);

/** The first line of some text with words, cleaned and masked whole before it is cut ("…" after it when more
 *  followed); empty for none. */
function firstLine(text: string, max: number): string {
  const lines = sayText(text).split("\n");
  const first = cut(lines[0] ?? "", max);
  return lines.length > 1 && !first.endsWith("…") ? `${first} …` : first;
}

function push(p: WorkParse, step: Omit<WorkStep, "n" | "v">): WorkStep {
  const s: WorkStep = { ...step, n: ++p.seq, v: ++p.rev };
  p.steps.push(s);
  while (p.steps.length > WORK_STEPS) {
    const gone = p.steps.shift()!;
    for (const [id, n] of p.calls) if (n === gone.n) p.calls.delete(id);
  }
  return s;
}

function endTurn(p: WorkParse, at: string | null): void {
  if (p.ends.at(-1)?.after === p.seq) return;
  p.ends.push({ at, after: p.seq });
  if (p.ends.length > WORK_ENDS) p.ends.shift();
}

/** A call as a step: what kind, in a line, and what its header says while it runs. */
function callStep(name: string, input: Record<string, unknown>, cwd: string | null, at: string | null): Omit<WorkStep, "n" | "v"> {
  if (name === "Bash") {
    const desc = str(input.description)?.trim();
    const bg = input.run_in_background === true ? { bg: true as const } : {};
    if (desc) return { at, kind: "cmd", text: firstLine(desc.slice(0, 2000), DESC_MAX) || "A command", act: "command", state: "run", ...bg };
    // (no description: its first line, as the staff terminal shows it, masked whole before it is cut)
    const first = commandText(str(input.command) ?? "").split("\n")[0] ?? "";
    return { at, kind: "cmd", text: `$ ${cut(first, CODE_MAX)}`, code: true, act: "command", state: "run", ...bg };
  }
  if (AGENT_TOOLS.has(name)) {
    // (by its description only: a brief can quote people's messages)
    const desc = str(input.description)?.trim();
    return { at, kind: "agent", text: desc ? `Agent: ${firstLine(desc.slice(0, 2000), DESC_MAX)}` : "Agent started", act: "staff", state: "run", ...(input.run_in_background === true ? { bg: true as const } : {}) };
  }
  const text = cut(maskSecrets(stepText(name, input, cwd)), DESC_MAX);
  if (EDIT_TOOLS.has(name)) {
    let plus = 0, minus = 0;
    if (name === "Edit") {
      plus = lineCount(input.new_string);
      minus = lineCount(input.old_string);
    } else if (name === "MultiEdit" && Array.isArray(input.edits)) {
      for (const e of input.edits) {
        plus += lineCount(rec(e)?.new_string);
        minus += lineCount(rec(e)?.old_string);
      }
    } else if (name === "Write") plus = lineCount(input.content);
    return { at, kind: "edit", text, act: "editing", state: "run", ...(plus || minus ? { plus, minus } : {}) };
  }
  const act: WorkAct = READ_TOOLS.has(name) ? "reading" : WEB_TOOLS.has(name) ? "web" : name === "BashOutput" || name === "KillShell" ? "command" : "tool";
  return { at, kind: "look", text, act, state: "run" };
}

/**
 * The line the admin types for the chat (chat-core.ts chatLine: "Chat: 2 new messages from "Paul" on the Chief of
 * Staff page (main chat, thread T-4). Read them with: … chat unread"), found in a prompt's text: where its messages
 * are, never anything else of it. Null when the text has none.
 */
export function chatDelivery(text: string): Omit<WorkPrompt, "at" | "after"> | null {
  const m = /Chat: \d{1,4} new messages? from [^\n]{1,400}? on the Chief of Staff page \(([^()\n]{1,300})\)\. Read (?:it|them) with: /.exec(text);
  if (!m) return null;
  const where = m[1];
  return {
    main: /(?:^|, )main chat(?:,|$)/.test(where),
    threads: [...where.matchAll(/\bT-(\d{1,9})\b/g)].map((x) => Number(x[1])),
    more: /\band \d+ more\b/.test(where),
  };
}

/** A prompt's text: a string, or its text blocks (never a tool's result). */
function userTexts(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((raw) => {
    const b = rec(raw);
    return b?.type === "text" && typeof b.text === "string" ? [b.text] : [];
  });
}

/** The strings of an attachment (a prompt Claude Code put into the turn: a string or text blocks, wherever it keeps it). */
function attachmentTexts(v: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 5 || out.length > 20) return out;
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) attachmentTexts(x, depth + 1, out);
  else {
    const o = rec(v);
    if (!o || o.type === "tool_result" || o.type === "tool_use") return out;
    for (const x of Object.values(o)) attachmentTexts(x, depth + 1, out);
  }
  return out;
}

/** A prompt that brought the chat's line: where its messages are, at what point of the parse. */
function notePrompt(p: WorkParse, texts: string[], at: string | null): void {
  for (const t of texts) {
    const d = chatDelivery(t);
    if (!d) continue;
    p.prompts.push({ at, after: p.seq, ...d });
    if (p.prompts.length > WORK_PROMPTS) p.prompts.shift();
    return;
  }
}

/** One transcript line into the parse. Lines that aren't JSON objects, or carry nothing kept, only move the clock. */
export function ingestWorkLine(p: WorkParse, line: string): void {
  let obj: Record<string, unknown> | null;
  try {
    obj = rec(JSON.parse(line));
  } catch {
    return;
  }
  if (!obj) return;
  // (a sub-agent's lines, where an older Claude Code wrote them into its session's transcript: never read)
  if (obj.isSidechain === true) return;
  const at = str(obj.timestamp);
  if (at) {
    p.firstAt ??= at;
    if (!p.lastAt || at > p.lastAt) p.lastAt = at;
  }
  if (!p.cwd && str(obj.cwd)) p.cwd = obj.cwd as string;

  // a turn's end Claude Code marks (where it writes one), and a prompt it put into the turn at work (a queued one)
  if (obj.type === "system" && (obj.subtype === "turn_duration" || obj.subtype === "stop_hook_summary")) {
    endTurn(p, at);
    return;
  }
  if (obj.type === "attachment") {
    notePrompt(p, attachmentTexts(obj.attachment), at);
    return;
  }
  const msg = rec(obj.message);
  if (!msg) return;

  if (obj.type === "assistant") {
    const synthetic = msg.model === "<synthetic>" || obj.isApiErrorMessage === true;
    const id = str(msg.id) ?? str(obj.requestId) ?? str(obj.uuid);
    if (!p.tail || id === null || id !== p.tailId) {
      p.tail = { tool: false, words: false, stop: null, at, after: p.seq };
      p.tailId = id;
    }
    const tail = p.tail;
    tail.at = at ?? tail.at;
    const blocks = Array.isArray(msg.content) ? msg.content : typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : [];
    for (const raw of blocks) {
      const b = rec(raw);
      if (!b) continue;
      if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
        tail.words = true;
        if (synthetic) {
          push(p, { at, kind: "mark", text: `API error: ${firstLine(b.text, SAY_MAX)}`.trim(), state: "fail" });
          continue;
        }
        const words = firstLine(stripReminders(b.text), SAY_MAX);
        if (words) push(p, { at, kind: "say", text: words });
      } else if (b.type === "tool_use") {
        tail.tool = true;
        const s = push(p, callStep(str(b.name) ?? "tool", rec(b.input) ?? {}, p.cwd, at));
        const callId = str(b.id);
        if (callId) p.calls.set(callId, s.n);
      }
    }
    if (str(msg.stop_reason)) tail.stop = msg.stop_reason as string;
    tail.after = p.seq;
    if (synthetic && !tail.tool) endTurn(p, at);
    else if (!tail.tool && tail.stop && END_STOPS.has(tail.stop)) endTurn(p, at);
    return;
  }

  if (obj.type === "user") {
    if (obj.isCompactSummary === true) return;
    const content = msg.content;
    let results = 0;
    if (Array.isArray(content))
      for (const raw of content) {
        const b = rec(raw);
        if (b?.type !== "tool_result") continue;
        results++;
        const n = p.calls.get(str(b.tool_use_id) ?? "");
        const step = n === undefined ? undefined : p.steps.find((s) => s.n === n);
        if (!step) continue;
        p.calls.delete(b.tool_use_id as string);
        step.state = b.is_error === true ? "fail" : "ok";
        step.v = ++p.rev;
      }
    const texts = userTexts(content);
    const words = stripReminders(texts.join("\n\n"));
    if (/^\[Request interrupted by user/.test(words)) {
      push(p, { at, kind: "mark", text: "Interrupted", state: "fail" });
      endTurn(p, at);
      p.tail = null;
      return;
    }
    // (a person's prompt or the chat's line; never its words: where its messages are, when it is the chat's)
    if (!results) notePrompt(p, texts, at);
    // a prompt after its last words (no call pending) starts a turn: the one before ended there; one put into the
    // turn at work (after a call's answer) doesn't
    if (!results && obj.isMeta !== true && words && p.tail && !p.tail.tool) {
      const before = p.tail;
      if (p.ends.at(-1)?.after !== before.after) {
        p.ends.push({ at: before.at, after: before.after });
        if (p.ends.length > WORK_ENDS) p.ends.shift();
      }
      p.tail = null;
    }
  }
}
