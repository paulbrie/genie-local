import { maskSecrets } from "@/lib/agent-story-core";
import { HANDBACK_TOOL, stepText, stripReminders } from "@/lib/agent-team-core";
import { cleanLine as cleanLogLine } from "@/lib/servers-core";

/**
 * A staffer's terminal (the Chief of Staff page's project panel, staff-terminal.tsx): what one of the chief's
 * sub-agents did lately, as a terminal would show it, read from its transcript's tail (lib/agent-term.ts) one line at a
 * time. Pure, tested (agent-term-core.test.ts). Kept: the latest TERM_STEPS steps, each one of: a command it ran
 * (Bash: the command, its description, and its output's last OUT_LINES lines / OUT_BYTES), a file it edited (its name
 * and how many lines went in and out, never the text), any other call in a line (Read, Grep, an MCP tool, a helper
 * agent: the overlay's `stepText`), its own words between calls (their first SAY_LINES lines), and marks: handed back
 * its report (its first line), interrupted, an API error, a message sent to it (never the words). Never its brief, a
 * message's words, its thinking, a file it read or an edit's text. Every text goes through the overlay's masking
 * (`maskSecrets`: the Comms redaction, the transcript's header, KEY=value and long-token rules, the secrets hook's
 * patterns, prose like "the password is …"); output lines through the servers' log cleaning first (`cleanLine`:
 * terminal escapes and control characters out, the panes' redaction), masked before they are cut. Each step has a
 * number (`n`, from the parse's start) and the revision it last changed at (`v`), so a reader asks only for what
 * changed since its cursor (`termSince`): new steps, and a command whose output came.
 */

export type TermKind = "cmd" | "edit" | "look" | "agent" | "say" | "mark";

export type TermStep = {
  /** its place from the parse's start */
  n: number;
  /** the revision it last changed at */
  v: number;
  at: string | null;
  kind: TermKind;
  /** the command, "Edit src/x.ts", "Read …", its own words, a mark; masked */
  text: string;
  /** a command's description as its author wrote it ("Run the tests"); masked */
  desc?: string;
  /** what came back: a command's output tail, a failure's first lines; masked */
  out?: string;
  /** output lines left out above `out` */
  cut?: number;
  /** a call: no answer yet, answered, failed */
  state?: "run" | "ok" | "fail";
  /** a command sent to the background */
  bg?: true;
  /** an edit: lines in and out */
  plus?: number;
  minus?: number;
};

/** What a reader gets: the cursor to ask from next time, whether to drop what it had, the first step still kept,
 *  and the steps new or changed since its cursor. */
export type TermDelta = { cursor: string; reset: boolean; first: number; steps: TermStep[] };

export type TermParse = {
  /** this parse's own name: a cursor of another parse (the file replaced, read again from its tail) starts over */
  epoch: string;
  rev: number;
  seq: number;
  steps: TermStep[];
  /** a call's id → its step's n and its tool, for its answer (only for the steps kept) */
  calls: Map<string, { n: number; tool: string }>;
  cwd: string | null;
  /** the first person's text is its brief, never shown; read from the tail, it was before */
  briefSeen: boolean;
};

export const TERM_STEPS = 40;
export const OUT_LINES = 20;
export const OUT_BYTES = 2048;
/** how much of an output is cleaned and masked before its tail is cut */
const OUT_WINDOW = 16 * 1024;
/** an output line is cut at this before masking (a minified bundle on one line) */
const OUT_LINE_MAX = 1000;
const CMD_LINES = 4;
const CMD_LINE_MAX = 300;
const SAY_LINES = 4;
const SAY_LINE_MAX = 300;
const ERROR_LINES = 6;
/** the calls whose answer is a terminal's output */
const OUTPUT_TOOLS = new Set(["Bash", "BashOutput"]);
const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const AGENT_TOOLS = new Set(["Agent", "Task"]);

let epochs = 0;
const BOOT = Date.now().toString(36);

export function newTermParse(fromStart: boolean): TermParse {
  return { epoch: `${BOOT}x${(++epochs).toString(36)}`, rev: 0, seq: 0, steps: [], calls: new Map(), cwd: null, briefSeen: !fromStart };
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const bytes = (s: string) => Buffer.byteLength(s, "utf8");

/**
 * Lines made safe to show: each cleaned of terminal escapes and control characters (the servers' log cleaning, with the
 * panes' redaction), then all masked together (a key's block over several lines), before anything is cut.
 */
function safeLines(lines: string[]): string[] {
  return maskSecrets(lines.map((l) => cleanLogLine(l, Number.MAX_SAFE_INTEGER)).join("\n")).split("\n");
}

/** Text made safe, line by line, each at most `max` (its start kept). */
function cleanLines(text: string, max: number): string[] {
  return safeLines(text.replace(/\r\n?/g, "\n").split("\n")).map((l) => (l.length > max ? `${l.slice(0, max - 1)}…` : l));
}

/**
 * The last lines of a command's output as a terminal leaves them: a line redrawn with carriage returns (a progress bar)
 * is its last drawing; escapes and control characters out; masked; then the last OUT_LINES, at most OUT_BYTES (a line
 * longer keeps its end). Only the output's last OUT_WINDOW is read, from its first whole word, so no value is masked
 * in part. `cut`: the lines left out above.
 */
export function outputTail(raw: string): { text: string; cut: number } {
  let head = 0;
  let s = stripReminders(raw);
  if (s.length > OUT_WINDOW) {
    const dropped = s.slice(0, s.length - OUT_WINDOW);
    s = s.slice(s.length - OUT_WINDOW);
    head = dropped.match(/\n/g)?.length ?? 0;
    // (the window's first line is cut: it goes, or, on a single line, its first word)
    const nl = s.indexOf("\n");
    if (nl !== -1) {
      s = s.slice(nl + 1);
      head++;
    } else s = s.replace(/^\S*\s*/, "");
  }
  const drawn = s
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.split("\r").findLast((x) => x.length > 0) ?? "");
  let lines = safeLines(drawn).map((l) => (l.length > OUT_LINE_MAX ? `…${l.slice(-(OUT_LINE_MAX - 1))}` : l));
  while (lines.length && !lines[0].trim()) {
    lines.shift();
    head++;
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  let cut = head + Math.max(0, lines.length - OUT_LINES);
  lines = lines.slice(-OUT_LINES);
  while (lines.length > 1 && bytes(lines.join("\n")) > OUT_BYTES) {
    lines.shift();
    cut++;
  }
  let text = lines.join("\n");
  if (bytes(text) > OUT_BYTES) text = `…${text.slice(-(OUT_BYTES - 8))}`;
  return { text, cut };
}

/** A command as shown: its first CMD_LINES lines, masked, each at most CMD_LINE_MAX; how many more there were. */
export function commandText(command: string): string {
  const lines = cleanLines(command.slice(0, 16 * 1024), CMD_LINE_MAX).filter((l) => l.trim());
  const shown = lines.slice(0, CMD_LINES);
  const more = lines.length - shown.length;
  return `${shown.join("\n")}${more > 0 ? `\n… ${more} more line${more === 1 ? "" : "s"}` : ""}`;
}

/** Its own words between calls: their first SAY_LINES lines with words, masked. Empty for none. */
export function sayText(text: string): string {
  const lines = cleanLines(stripReminders(text).slice(0, 16 * 1024), SAY_LINE_MAX).filter((l) => l.trim());
  return `${lines.slice(0, SAY_LINES).join("\n")}${lines.length > SAY_LINES ? " …" : ""}`;
}

/** The text of a tool result: a string, or its text blocks. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => str(rec(b)?.text) ?? "").join("\n");
}

const lineCount = (v: unknown) => (typeof v === "string" && v.length ? v.split("\n").length : 0);

function push(p: TermParse, step: Omit<TermStep, "n" | "v">): TermStep {
  const s: TermStep = { ...step, n: ++p.seq, v: ++p.rev };
  p.steps.push(s);
  while (p.steps.length > TERM_STEPS) {
    const gone = p.steps.shift()!;
    for (const [id, c] of p.calls) if (c.n === gone.n) p.calls.delete(id);
  }
  return s;
}

/** A tool call as a step: what kind, in a line. */
function callStep(name: string, input: Record<string, unknown>, cwd: string | null, at: string | null): Omit<TermStep, "n" | "v"> {
  if (name === "Bash") {
    const desc = str(input.description)?.trim();
    return {
      at,
      kind: "cmd",
      text: commandText(str(input.command) ?? ""),
      ...(desc ? { desc: cleanLines(desc.slice(0, 2000), 160)[0] } : {}),
      state: "run",
      ...(input.run_in_background === true ? { bg: true as const } : {}),
    };
  }
  const text = maskSecrets(stepText(name, input, cwd));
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
    return { at, kind: "edit", text, state: "run", ...(plus || minus ? { plus, minus } : {}) };
  }
  if (AGENT_TOOLS.has(name)) return { at, kind: "agent", text, state: "run" };
  return { at, kind: OUTPUT_TOOLS.has(name) ? "cmd" : "look", text, state: "run" };
}

/** A call's answer onto its step: answered or failed, and the output (a command's) or the error's first lines. */
function answer(p: TermParse, id: string | null, content: unknown, failed: boolean): void {
  const call = id ? p.calls.get(id) : undefined;
  const step = call ? p.steps.find((s) => s.n === call.n) : undefined;
  if (!step || !id) return;
  p.calls.delete(id);
  step.state = failed ? "fail" : "ok";
  const raw = resultText(content);
  if (step.kind === "cmd" && OUTPUT_TOOLS.has(call!.tool)) {
    const { text, cut } = outputTail(raw);
    if (text) step.out = text;
    if (cut) step.cut = cut;
  } else if (failed) {
    const lines = cleanLines(stripReminders(raw).slice(0, 4096), CMD_LINE_MAX).filter((l) => l.trim());
    if (lines.length) step.out = lines.slice(0, ERROR_LINES).join("\n");
  }
  step.v = ++p.rev;
}

/** One transcript line into the parse. Lines that aren't JSON objects, or that carry nothing shown, are skipped. */
export function ingestTermLine(p: TermParse, line: string): void {
  let obj: Record<string, unknown> | null;
  try {
    obj = rec(JSON.parse(line));
  } catch {
    return;
  }
  if (!obj) return;
  const at = str(obj.timestamp);
  if (!p.cwd && str(obj.cwd)) p.cwd = obj.cwd as string;
  const msg = rec(obj.message);
  if (!msg) return;

  if (obj.type === "assistant") {
    p.briefSeen = true;
    const synthetic = msg.model === "<synthetic>" || obj.isApiErrorMessage === true;
    const blocks = Array.isArray(msg.content) ? msg.content : typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : [];
    for (const raw of blocks) {
      const b = rec(raw);
      if (!b) continue;
      if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
        if (synthetic) {
          push(p, { at, kind: "mark", text: `API error: ${sayText(b.text).split("\n")[0] ?? ""}`.trim(), state: "fail" });
          continue;
        }
        const words = sayText(b.text);
        if (words) push(p, { at, kind: "say", text: words });
      } else if (b.type === "tool_use") {
        const name = str(b.name) ?? "tool";
        const input = rec(b.input) ?? {};
        const id = str(b.id);
        if (name === HANDBACK_TOOL) {
          const report = sayText(str(input.message) ?? "").split("\n")[0] ?? "";
          push(p, { at, kind: "mark", text: report ? `Handed back its report: ${report}` : "Handed back its report", state: "ok" });
          continue;
        }
        const s = push(p, callStep(name, input, p.cwd, at));
        if (id) p.calls.set(id, { n: s.n, tool: name });
      }
    }
    return;
  }

  if (obj.type === "user") {
    if (obj.isMeta === true) return;
    const content = msg.content;
    let results = 0;
    const texts: string[] = [];
    if (typeof content === "string") texts.push(content);
    else if (Array.isArray(content))
      for (const raw of content) {
        const b = rec(raw);
        if (!b) continue;
        if (b.type === "tool_result") {
          results++;
          answer(p, str(b.tool_use_id), b.content, b.is_error === true);
        } else if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
      }
    const words = stripReminders(texts.join("\n\n"));
    if (/^\[Request interrupted by user/.test(words)) {
      push(p, { at, kind: "mark", text: "Interrupted", state: "fail" });
      return;
    }
    if (!words || results) return;
    // its brief is never shown, nor a later message's words: only that one came
    if (!p.briefSeen) p.briefSeen = true;
    else push(p, { at, kind: "mark", text: "A new message from the chief" });
  }
}

/**
 * What changed since a cursor (`<epoch>.<rev>`, as the last answer gave it): the steps new or changed since, and the
 * first still kept (a reader drops those before it). No cursor, another parse's or one from its future: everything
 * kept, `reset`.
 */
export function termSince(p: TermParse, cursor: string | null | undefined): TermDelta {
  const m = cursor ? /^([0-9a-z]{1,40})\.(\d{1,12})$/.exec(cursor) : null;
  const same = !!m && m[1] === p.epoch && Number(m[2]) <= p.rev;
  const since = same ? Number(m![2]) : -1;
  return { cursor: `${p.epoch}.${p.rev}`, reset: !same, first: p.steps[0]?.n ?? p.seq + 1, steps: p.steps.filter((s) => s.v > since) };
}
