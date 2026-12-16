import { cleanLine, firstLine } from "@/lib/agent-steps";
import { redact } from "@/lib/claude-comms-parse";
import { SECRET_PATTERNS } from "@/lib/repo-file-guard";

/**
 * A Claude Code session's team, read from its agents' transcripts (the Agents overlay, agent-team-overlay.tsx). A
 * session that uses the Agent tool writes each agent's transcript as JSONL, one entry per line, and links it as
 * /tmp/claude-<uid>/<project-slug>/<session-id>/tasks/<agentId>.output. Pure: lines go in one by one (`ingestLine`,
 * fed incrementally by lib/agent-team.ts), a summary or a detail comes out (`agentSummary`, `agentDetail`), every
 * text in it redacted and capped. Who started whom is read from the agents' own Agent calls and their answers
 * (`resolveParents`); what the transcripts don't hold (the session's own calls, its model) is left out.
 *
 * What a line can be: `type` user (the brief first, then tool results, or a later message to the agent), assistant
 * (`message.model`, `message.usage`, `message.content` with text / thinking / tool_use blocks; one block a line, the
 * lines of one message sharing `message.id` and repeating its usage), and others (attachments, progress) that only
 * move the clock. `isApiErrorMessage` (model "<synthetic>") is an API error the agent ended on. A background agent
 * ends by calling SubagentHandback with `{ message: <its report> }`, its last entry: that call is its end and that
 * message its report, until a later message to it (it was resumed) sets it going again.
 */

/** the tool a background agent ends its run with, its report as the input's `message` */
export const HANDBACK_TOOL = "SubagentHandback";

export type ModelFamily = "fable" | "opus" | "sonnet" | "haiku" | "other";
export type AgentRole = "advisor" | "worker";
/** running: mid-task, writing lately; quiet: mid-task with nothing written for QUIET_MS (a long command, or gone);
 *  done: handed back its report (SubagentHandback), or ended its turn with words; failed: ended on an API error;
 *  stopped: interrupted, or its session
 *  is gone while it was mid-task */
export type AgentState = "running" | "quiet" | "done" | "failed" | "stopped";

export type TokenCounts = { input: number; output: number; cacheRead: number; cacheWrite: number };
export type AgentStep = { at: string | null; text: string };

/**
 * One thing an agent did or said, kept for the story of its work (agent-story-core.ts): its own words between tool
 * calls (`say`), its thinking when the transcript has any (`think`: often empty or only a signature, then left out), a
 * tool call (with the `description` a command or a helper agent was given, what it worked on, and whether it failed),
 * a message sent to it after its brief, its hand-back, an interruption, an API error. `n` counts them from the
 * transcript's start: the story's place in it.
 */
export type StoryEvent = {
  n: number;
  at: string | null;
  kind: "say" | "think" | "tool" | "prompt" | "handback" | "interrupt" | "error";
  text: string;
  tool?: string;
  /** the description a command (Bash) or a helper agent was given, as its author wrote it */
  desc?: string;
  id?: string;
  failed?: boolean;
  /** a failed call's first line of error */
  error?: string;
};

/**
 * A helper agent this agent started (an Agent tool call): when, its prompt as a key (`promptKey`), and the helper's
 * id once the call's answer names it (`spawnedId`). `by`: the `agentId` the entry carried, the agent that wrote it.
 */
export type AgentSpawn = { call: string; at: string | null; key: string; child: string | null; by: string | null };

/** What a transcript's lines add up to, kept per file and fed line by line. */
export type AgentParse = {
  firstAt: string | null;
  lastAt: string | null;
  cwd: string | null;
  brief: string | null;
  briefTruncated: boolean;
  /** the brief was found, or the agent already spoke: later user text is a message to it, not its brief */
  briefDone: boolean;
  model: string | null;
  toolCalls: number;
  toolErrors: number;
  /** the usage of every message before the latest */
  committed: TokenCounts;
  msgId: string | null;
  msgUsage: TokenCounts | null;
  /** the latest message's words (its text blocks, joined), its report once it ends on them */
  msgText: string;
  msgTextTruncated: boolean;
  msgHasTool: boolean;
  stopReason: string | null;
  /** the latest message's input, cached and not: how full its context is */
  context: number;
  /** the id of its SubagentHandback call, while that is its last word: the result that answers it doesn't resume it */
  handbackId: string | null;
  last: "none" | "prompt" | "text" | "thinking" | "tool" | "result" | "handback" | "interrupt" | "error";
  error: string | null;
  steps: AgentStep[];
  /** the latest STORY_EVENTS_KEPT of what it did and said, for its story */
  events: StoryEvent[];
  /** how many events there have been in all: the last one's `n` */
  eventSeq: number;
  /** the helpers it started (the latest SPAWNS_KEPT), for who started whom (`resolveParents`) */
  spawns: AgentSpawn[];
};

export type AgentTokens = TokenCounts & { context: number };

export type AgentSummary = {
  id: string;
  /** the brief's first line */
  title: string;
  model: string | null;
  family: ModelFamily;
  role: AgentRole;
  state: AgentState;
  startedAt: string | null;
  lastAt: string | null;
  /** start to its last line; to now while it runs */
  durationMs: number | null;
  /** since it last wrote anything */
  quietMs: number;
  toolCalls: number;
  toolErrors: number;
  tokens: AgentTokens;
  /** one line: what it's doing (running), its report's first line (done), the error (failed) */
  doing: string | null;
  /** counted from the file's tail only (it was too big to read whole) */
  partial: boolean;
};

export type AgentDetail = AgentSummary & {
  brief: string | null;
  briefTruncated: boolean;
  /** its last words: the report once done, else what it said last */
  words: string | null;
  wordsTruncated: boolean;
  steps: AgentStep[];
  error: string | null;
  cwd: string | null;
  size: number;
};

export const BRIEF_MAX = 24 * 1024;
export const WORDS_MAX = 48 * 1024;
export const STEPS_KEPT = 12;
export const STORY_EVENTS_KEPT = 240;
export const SPAWNS_KEPT = 200;
/** the tools that start a helper agent ("Task", its older name) */
const AGENT_TOOLS = new Set(["Agent", "Task"]);
/** an event's text is cut at this (its own words a bit longer: they carry the story) */
const EVENT_TEXT_MAX = 240;
const SAY_TEXT_MAX = 480;
/** ended on words with no stop reason recorded: done once it has been this quiet */
export const DONE_QUIET_MS = 45_000;
/** mid-task and silent this long: "quiet" */
export const QUIET_MS = 5 * 60_000;
/** mid-task, its session gone, silent this long: "stopped" */
export const GONE_MS = 60_000;

export function newParse(): AgentParse {
  return {
    firstAt: null,
    lastAt: null,
    cwd: null,
    brief: null,
    briefTruncated: false,
    briefDone: false,
    model: null,
    toolCalls: 0,
    toolErrors: 0,
    committed: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    msgId: null,
    msgUsage: null,
    msgText: "",
    msgTextTruncated: false,
    msgHasTool: false,
    stopReason: null,
    context: 0,
    handbackId: null,
    last: "none",
    error: null,
    steps: [],
    events: [],
    eventSeq: 0,
    spawns: [],
  };
}

/** text on one line, cut at max */
function oneLine(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function pushEvent(p: AgentParse, e: Omit<StoryEvent, "n">): StoryEvent {
  const ev = { ...e, n: ++p.eventSeq };
  p.events.push(ev);
  if (p.events.length > STORY_EVENTS_KEPT) p.events.splice(0, p.events.length - STORY_EVENTS_KEPT);
  return ev;
}

/** what a tool call worked on, in a few words: a file, a pattern, a command's first line, an address */
function toolTarget(input: Record<string, unknown>): string {
  // (a search's pattern before the folder it searched)
  for (const k of ["file_path", "notebook_path", "pattern", "path", "url", "query", "command", "skill"]) {
    const v = input[k];
    if (typeof v === "string" && v.trim()) return oneLine(v.split("\n").find((l) => l.trim()) ?? v, EVENT_TEXT_MAX);
  }
  return "";
}

/** the first line of a tool result's text (a string, or its text blocks) */
function resultText(content: unknown): string {
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : "")).join("\n")
        : "";
  return oneLine(stripReminders(text).split("\n").find((l) => l.trim()) ?? "", EVENT_TEXT_MAX);
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** The harness's own notes in a prompt (<system-reminder>…), which are not the brief. */
export function stripReminders(text: string): string {
  return text.replace(/<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g, "").trim();
}

/**
 * What a brief or a report needs on top of the Comms redaction (prose, like the messages between sessions): the
 * terminal rules (claude-comms-parse.ts), but a header only where a header is written (a line's start, after -H), not
 * "the session cookie: …" in a sentence, which the panes' rule would blank to the line's end.
 */
const PROSE_REDACTIONS: [RegExp, string][] = [
  [/^([\s>*<-]*|.*?-H\s*['"]?)(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key)(\s*:\s*)\S.*$/gim, "$1$2$3***"],
  [/^(\s*(?:export\s+)?[A-Z][A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASS|PASSWORD|PWD|AUTH|CREDENTIAL|COOKIE|SESSION|PRIVATE|DSN|URL)[A-Z0-9_]*\s*=\s*).+$/gm, "$1***"],
  [/\b(?=[A-Za-z0-9+/_-]{40,}={0,2})(?=[^\s]*[a-z])(?=[^\s]*[A-Z])(?=[^\s]*\d)[A-Za-z0-9+/_-]{40,}={0,2}/g, "[redacted token]"],
  [/\b[0-9a-f]{48,}\b/gi, "[redacted hex]"],
];

/** A text made safe to show, newlines kept: the Comms redaction, the rules above and the secrets hook's patterns. */
export function redactText(text: string): string {
  let out = redact(text);
  for (const [re, rep] of PROSE_REDACTIONS) out = out.replace(re, rep);
  for (const [rx] of SECRET_PATTERNS) out = out.replace(new RegExp(rx.source, rx.flags.includes("g") ? rx.flags : `${rx.flags}g`), "***");
  return out;
}

function cap(text: string, max: number): { text: string; truncated: boolean } {
  return text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };
}

function usageOf(u: Record<string, unknown>): TokenCounts {
  return {
    input: num(u.input_tokens),
    output: num(u.output_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    cacheWrite: num(u.cache_creation_input_tokens),
  };
}

function addTokens(into: TokenCounts, u: TokenCounts): void {
  into.input += u.input;
  into.output += u.output;
  into.cacheRead += u.cacheRead;
  into.cacheWrite += u.cacheWrite;
}

/** A path as short as it reads well: under the agent's folder, relative to it; else its last three parts. */
function shortPath(p: string, cwd: string | null): string {
  if (cwd && p.startsWith(`${cwd}/`)) return p.slice(cwd.length + 1);
  const parts = p.split("/").filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : p;
}

/** A tool call in words, one line, redacted: "Read src/lib/x.ts", "$ npm test", "Grep "foo" in src". */
export function stepText(tool: string, input: Record<string, unknown>, cwd: string | null = null): string {
  const s = (k: string) => str(input[k]) ?? "";
  const file = s("file_path") || s("notebook_path") || s("path");
  const firstOf = (t: string) => t.split("\n").find((l) => l.trim())?.trim() ?? "";
  let out: string;
  switch (tool) {
    case "Read":
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
      out = `${tool === "MultiEdit" ? "Edit" : tool === "NotebookEdit" ? "Edit notebook" : tool} ${file ? shortPath(file, cwd) : ""}`;
      break;
    case "Bash":
      out = `$ ${firstOf(s("command"))}`;
      break;
    case "Grep":
      out = `Grep "${s("pattern")}"${file ? ` in ${shortPath(file, cwd)}` : ""}`;
      break;
    case "Glob":
      out = `Glob ${s("pattern")}`;
      break;
    case "WebFetch":
      out = `Fetch ${s("url").replace(/^https?:\/\//, "")}`;
      break;
    case "WebSearch":
      out = `Search "${s("query")}"`;
      break;
    case "Agent":
    case "Task":
      out = `Agent: ${s("description") || firstOf(s("prompt"))}`;
      break;
    case "SendMessage":
      out = `Message ${s("to") || s("recipient")}`;
      break;
    case "TodoWrite":
      out = "Update its to-do list";
      break;
    case "Skill":
      out = `Skill ${s("skill")}`;
      break;
    case HANDBACK_TOOL:
      out = "Handed back its report";
      break;
    default: {
      const mcp = tool.match(/^mcp__(.+?)__(.+)$/);
      out = mcp ? `${mcp[1]} › ${mcp[2]}` : tool;
    }
  }
  return cleanLine(out.trim() || tool);
}

/** The text of a user entry's content: a string, or its text blocks joined; the tool results it carried (the calls
 *  they answer). */
function userContent(content: unknown): { text: string; results: number; errors: number; answers: (string | null)[] } {
  if (typeof content === "string") return { text: content, results: 0, errors: 0, answers: [] };
  let results = 0, errors = 0;
  const texts: string[] = [], answers: (string | null)[] = [];
  if (Array.isArray(content))
    for (const raw of content) {
      const b = rec(raw);
      if (!b) continue;
      if (b.type === "tool_result") {
        results++;
        answers.push(str(b.tool_use_id));
        if (b.is_error === true) errors++;
      } else if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
    }
  return { text: texts.join("\n\n"), results, errors, answers };
}

/** how much of a prompt identifies it: a helper's brief against the prompt of a call that started one */
const PROMPT_KEY_MAX = 600;

/** A prompt or a brief as a key: the harness's notes out, the spaces folded, its start. Empty for none. */
export function promptKey(text: string | null): string {
  return stripReminders(text ?? "").replace(/\s+/g, " ").trim().slice(0, PROMPT_KEY_MAX);
}

/** all of a tool result's text (a string, or its text blocks), its first 16 KB */
function allText(content: unknown): string {
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((b) => str(rec(b)?.text) ?? "").join("\n")
        : "";
  return text.slice(0, 16 * 1024);
}

/**
 * The id of the agent an Agent call started, from its answer. Claude Code records the tool's own result beside the
 * answer (`toolUseResult`, sdk-tools.d.ts' AgentOutput): `agentId` for a helper run to its end ("completed") and for
 * one sent to the background ("async_launched", with its `outputFile`, …/tasks/<id>.output). Without one, the answer's
 * text, which names it "agentId: <id>" (the last such mention: a report quoting another agent's comes before it).
 */
export function spawnedId(result: Record<string, unknown> | null, content: unknown): string | null {
  const ok = (v: unknown) => (typeof v === "string" && AGENT_ID_RE.test(v) ? v : null);
  if (result) {
    const id = ok(result.agentId) ?? ok(str(result.outputFile)?.match(/(?:^|\/)([^/]+)\.output$/)?.[1]);
    if (id) return id;
  }
  const named = [...allText(content).matchAll(/\bagentId:\s*([0-9A-Za-z][0-9A-Za-z_-]{3,80})/g)];
  return ok(named.at(-1)?.[1]);
}

/** The answers to its Agent calls in a user entry: each names the helper it started. */
function spawnAnswers(p: AgentParse, obj: Record<string, unknown>, content: unknown): void {
  if (!Array.isArray(content)) return;
  const answers = content.map(rec).filter((b): b is Record<string, unknown> => b?.type === "tool_result");
  // (the entry's toolUseResult is its one answer's: with several in it, only their texts say)
  const result = answers.length === 1 ? rec(obj.toolUseResult) : null;
  for (const b of answers) {
    const s = p.spawns.findLast((x) => x.call !== "" && x.call === b.tool_use_id);
    if (s && !s.child) s.child = spawnedId(result, b.content);
  }
}

/** One transcript line into the parse. Lines that aren't JSON objects are skipped. */
export function ingestLine(p: AgentParse, line: string): void {
  let obj: Record<string, unknown> | null;
  try {
    obj = rec(JSON.parse(line));
  } catch {
    return;
  }
  if (!obj) return;
  const ts = str(obj.timestamp);
  if (ts) {
    if (!p.firstAt) p.firstAt = ts;
    if (!p.lastAt || ts > p.lastAt) p.lastAt = ts;
  }
  if (!p.cwd && str(obj.cwd)) p.cwd = obj.cwd as string;
  const msg = rec(obj.message);
  if (!msg) return;

  if (obj.type === "assistant") {
    p.briefDone = true;
    const synthetic = msg.model === "<synthetic>" || obj.isApiErrorMessage === true;
    if (!synthetic && str(msg.model)) p.model = msg.model as string;
    const id = str(msg.id) ?? str(obj.requestId) ?? str(obj.uuid);
    if (id === null || id !== p.msgId) {
      if (p.msgUsage) addTokens(p.committed, p.msgUsage);
      p.msgId = id;
      p.msgUsage = null;
      p.msgText = "";
      p.msgTextTruncated = false;
      p.msgHasTool = false;
      p.stopReason = null;
    }
    const usage = rec(msg.usage);
    if (usage && !synthetic) {
      p.msgUsage = usageOf(usage);
      p.context = p.msgUsage.input + p.msgUsage.cacheRead + p.msgUsage.cacheWrite;
    }
    if (str(msg.stop_reason)) p.stopReason = msg.stop_reason as string;
    const blocks = Array.isArray(msg.content) ? msg.content : typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : [];
    for (const raw of blocks) {
      const b = rec(raw);
      if (!b) continue;
      if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
        const joined = cap(p.msgText ? `${p.msgText}\n\n${b.text}` : b.text, WORDS_MAX);
        p.msgText = joined.text;
        p.msgTextTruncated ||= joined.truncated;
        p.last = "text";
        if (!synthetic) pushEvent(p, { at: ts, kind: "say", text: oneLine(stripReminders(b.text), SAY_TEXT_MAX) });
      } else if (b.type === "thinking" || b.type === "redacted_thinking") {
        p.last = "thinking";
        // (often empty, or only its signature: then there is nothing to keep)
        const thought = typeof b.thinking === "string" ? b.thinking.trim() : "";
        if (thought) pushEvent(p, { at: ts, kind: "think", text: oneLine(thought, EVENT_TEXT_MAX) });
      } else if (b.type === "tool_use") {
        const name = str(b.name) ?? "tool", input = rec(b.input) ?? {};
        p.toolCalls++;
        p.msgHasTool = true;
        p.steps.push({ at: ts, text: stepText(name, input, p.cwd) });
        if (p.steps.length > STEPS_KEPT) p.steps.splice(0, p.steps.length - STEPS_KEPT);
        if (name === HANDBACK_TOOL) {
          // its end: the message it hands back is its report (what it wrote before in this message, its aside)
          const report = cap(str(input.message) ?? "", WORDS_MAX);
          p.msgText = report.text;
          p.msgTextTruncated = report.truncated;
          p.handbackId = str(b.id) ?? "";
          p.last = "handback";
          pushEvent(p, { at: ts, kind: "handback", text: oneLine(firstLine(report.text) ?? "", SAY_TEXT_MAX) });
        } else {
          p.last = "tool";
          if (AGENT_TOOLS.has(name)) {
            // (a helper started: known by the id its answer names, or, until then, by its brief)
            p.spawns.push({ call: str(b.id) ?? "", at: ts, key: promptKey(str(input.prompt)), child: null, by: str(obj.agentId) });
            if (p.spawns.length > SPAWNS_KEPT) p.spawns.splice(0, p.spawns.length - SPAWNS_KEPT);
          }
          const desc = str(input.description)?.trim();
          pushEvent(p, {
            at: ts,
            kind: "tool",
            tool: name,
            text: toolTarget(input),
            ...(desc ? { desc: oneLine(desc, EVENT_TEXT_MAX) } : {}),
            ...(str(b.id) ? { id: b.id as string } : {}),
          });
        }
      }
    }
    if (obj.isApiErrorMessage === true || (synthetic && /^\s*API Error/i.test(p.msgText))) {
      p.error = p.msgText || "API error";
      p.last = "error";
      pushEvent(p, { at: ts, kind: "error", text: oneLine(p.error, EVENT_TEXT_MAX) });
    }
    return;
  }

  if (obj.type === "user") {
    // (the harness's own notes don't move it: they come before a turn, and a late one after its report isn't news)
    if (obj.isMeta === true) return;
    const { text, results, errors, answers } = userContent(msg.content);
    if (results && p.spawns.length) spawnAnswers(p, obj, msg.content);
    if (errors && Array.isArray(msg.content)) {
      // a failed call: marked on its event, with its error's first line
      for (const raw of msg.content) {
        const b = rec(raw);
        if (b?.type !== "tool_result" || b.is_error !== true) continue;
        const ev = p.events.findLast((e) => e.kind === "tool" && e.id === b.tool_use_id);
        if (ev) {
          ev.failed = true;
          ev.error = resultText(b.content);
        }
      }
    }
    if (results) {
      p.toolErrors += errors;
      // (the hand-back's own result, if one is written, is not more work: it stays handed back)
      const handbackAnswered = p.last === "handback" && answers.every((a) => a === p.handbackId || a === null);
      if (!handbackAnswered) p.last = "result";
    }
    const words = stripReminders(text);
    if (/^\[Request interrupted by user/.test(words)) {
      p.last = "interrupt";
      pushEvent(p, { at: ts, kind: "interrupt", text: "Interrupted" });
      return;
    }
    if (!words) return;
    if (!p.briefDone) {
      const b = cap(words, BRIEF_MAX);
      p.brief = b.text;
      p.briefTruncated = b.truncated;
      p.briefDone = true;
      p.last = "prompt";
    } else if (!results) {
      // a later message to it (it was sent more work): it's going again
      p.last = "prompt";
      pushEvent(p, { at: ts, kind: "prompt", text: oneLine(firstLine(words) ?? words, SAY_TEXT_MAX) });
    }
  }
}

/** Fable, Opus, Sonnet, Haiku, from a model id as the transcripts give it ("claude-opus-4-1-…"). */
export function modelFamily(model: string | null): ModelFamily {
  const m = (model ?? "").toLowerCase();
  if (m.includes("fable")) return "fable";
  if (m.includes("opus")) return "opus";
  if (m.includes("sonnet")) return "sonnet";
  if (m.includes("haiku")) return "haiku";
  return "other";
}

/** "You are advising …", "You are the advisor …", "You're the senior technical adviser …", "Act as an advisor …" */
const ADVISOR_OPENING =
  /^(?:you\s+are|you're|you\s+will\s+be|act\s+as)\s+(?:advising\b|(?:(?:the|an?|my|our|this\s+session's)\s+)?(?:[\w-]+\s+){0,2}advis(?:or|er)s?\b)/i;

/** A brief's opening sentence: its first line with words (a heading passed over), up to the first full stop, question
 *  or exclamation mark. */
export function openingSentence(brief: string | null): string {
  const lines = stripReminders(brief ?? "").split("\n").filter((l) => !/^\s*#/.test(l));
  const line = lines.map((l) => l.replace(/^[\s>*\-•`]+/, "").trim()).find(Boolean) ?? "";
  return line.split(/(?<=[.!?])\s/)[0] ?? "";
}

/**
 * Advisor or worker. The transcripts don't say: an advisor is a Fable agent (the chief of staff's convention: Fable
 * advises, Opus and Sonnet build), or one whose brief's opening sentence addresses it as an advisor ("You are advising
 * …", "You are the advisor …"). The word anywhere else (a brief about advisors, "the advisor will review") is no sign.
 */
export function roleOf(family: ModelFamily, brief: string | null): AgentRole {
  if (family === "fable") return "advisor";
  return ADVISOR_OPENING.test(openingSentence(brief)) ? "advisor" : "worker";
}

/** Its state now. `sessionLive`: whether its session still runs (null when that isn't known). */
export function stateOf(p: AgentParse, now: number, mtimeMs: number, sessionLive: boolean | null): AgentState {
  const quiet = now - lastMs(p, mtimeMs);
  if (p.last === "error") return "failed";
  if (p.last === "interrupt") return "stopped";
  if (p.last === "handback") return "done";
  if (p.last === "text" && !p.msgHasTool) {
    if (p.stopReason && p.stopReason !== "tool_use") return "done";
    return quiet >= DONE_QUIET_MS ? "done" : "running";
  }
  if (sessionLive === false && quiet >= GONE_MS) return "stopped";
  return quiet >= QUIET_MS ? "quiet" : "running";
}

function lastMs(p: AgentParse, mtimeMs: number): number {
  return Math.max(mtimeMs || 0, Date.parse(p.lastAt ?? "") || 0);
}

/** A text's first sentence, cut at max. */
export function firstSentence(text: string, max = 160): string {
  // (a colon goes on: "The tests agree: an enemy in range is never shot." is one sentence)
  const t = (text.replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s/)[0] ?? "").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * What a running agent is doing, in its own words where it has some: the description its current command was given,
 * else the sentence it wrote just before its latest steps (within the last few, and since its last brief or
 * hand-back). Null when it has none: then its latest step says it.
 */
export function ownNow(p: AgentParse): string | null {
  const last = p.events[p.events.length - 1];
  if (!last) return null;
  if (last.kind === "tool" && last.desc) return firstSentence(last.desc);
  for (let i = p.events.length - 1, seen = 0; i >= 0 && seen < 6; i--, seen++) {
    const e = p.events[i];
    if (e.kind === "say") return firstSentence(e.text) || null;
    if (e.kind === "prompt" || e.kind === "handback") break;
  }
  return null;
}

function doingOf(p: AgentParse, state: AgentState): string | null {
  const lastStep = p.steps[p.steps.length - 1]?.text ?? null;
  switch (state) {
    case "done":
      return p.msgText ? firstLine(redactText(p.msgText)) : null;
    case "failed":
      return p.error ? firstLine(redactText(p.error)) : "API error";
    case "stopped":
      return p.last === "interrupt" ? "Interrupted" : "Its session ended mid-task";
    default: {
      if (p.last === "prompt" || p.last === "none") return "Reading its brief";
      // (its own words over the command line: "Checking why the howitzers never fire" says more than "$ grep -n …")
      const own = ownNow(p);
      if (own) return firstLine(redactText(own));
      if (p.last === "text") return p.msgText ? firstLine(redactText(p.msgText)) : null;
      if (p.last === "thinking") return "Thinking";
      return lastStep;
    }
  }
}

export function agentSummary(
  id: string,
  p: AgentParse,
  opts: { now: number; mtimeMs: number; sessionLive: boolean | null; partial?: boolean },
): AgentSummary {
  const family = modelFamily(p.model);
  const state = stateOf(p, opts.now, opts.mtimeMs, opts.sessionLive);
  const start = Date.parse(p.firstAt ?? "");
  const end = state === "running" || state === "quiet" ? opts.now : lastMs(p, opts.mtimeMs);
  const tokens: AgentTokens = { ...p.committed, context: p.context };
  if (p.msgUsage) addTokens(tokens, p.msgUsage);
  return {
    id,
    title: (p.brief && firstLine(redactText(p.brief))) || `Agent ${id.slice(0, 8)}`,
    model: p.model,
    family,
    role: roleOf(family, p.brief),
    state,
    startedAt: p.firstAt,
    lastAt: p.lastAt,
    durationMs: Number.isFinite(start) ? Math.max(0, end - start) : null,
    quietMs: Math.max(0, opts.now - lastMs(p, opts.mtimeMs)),
    toolCalls: p.toolCalls,
    toolErrors: p.toolErrors,
    tokens,
    doing: doingOf(p, state),
    partial: !!opts.partial,
  };
}

export function agentDetail(
  id: string,
  p: AgentParse,
  opts: { now: number; mtimeMs: number; sessionLive: boolean | null; partial?: boolean; size: number },
): AgentDetail {
  const summary = agentSummary(id, p, opts);
  return {
    ...summary,
    brief: p.brief ? redactText(p.brief) : null,
    briefTruncated: p.briefTruncated,
    words: p.msgText ? redactText(p.msgText) : null,
    wordsTruncated: p.msgTextTruncated,
    steps: p.steps.slice(),
    error: p.error ? redactText(p.error).slice(0, 4000) : null,
    cwd: p.cwd,
    size: opts.size,
  };
}

/** a helper's first line may be stamped this much before the call that started it is (the two clocks are one) */
const SPAWN_SLACK_MS = 5_000;

export type ParentInput = { id: string; startedAt: string | null; brief: string | null; spawns: AgentSpawn[] };

/**
 * Who started whom, from the agents' own transcripts: an agent is another's helper when that one's Agent call was
 * answered with its id (`spawnedId`), or, for a call not answered yet (a helper run to its end is answered only then),
 * when its brief is that call's prompt and it started after the call. The session's own calls are in its transcript,
 * which isn't read here: an agent no other agent started has null (the session's, or not known). Never a guess: a
 * call claimed by two agents at the same moment, a brief matching two parents' calls alike, a helper that started
 * before the call, a call written under another agent's id (`by`) are no link; a loop is cut at its earliest agent.
 */
export function resolveParents(agents: ParentInput[]): Map<string, string | null> {
  const ids = new Set(agents.map((a) => a.id));
  const startOf = new Map(agents.map((a) => [a.id, Date.parse(a.startedAt ?? "")]));
  const after = (child: string, at: string | null) => {
    const c = startOf.get(child) ?? NaN, t = Date.parse(at ?? "");
    return !Number.isFinite(c) || !Number.isFinite(t) || c >= t - SPAWN_SLACK_MS;
  };
  const own = (a: ParentInput, s: AgentSpawn) => s.by === null || s.by === a.id;
  /** the latest call wins; two different parents at the same latest moment: none */
  const pick = (claims: { parent: string; at: number }[]): string | null => {
    const top = Math.max(...claims.map((c) => c.at));
    const parents = new Set(claims.filter((c) => c.at === top).map((c) => c.parent));
    return parents.size === 1 ? [...parents][0] : null;
  };
  const time = (at: string | null) => Date.parse(at ?? "") || 0;

  const named = new Map<string, { parent: string; at: number }[]>();
  const pending = new Map<string, { parent: string; at: number; raw: string | null }[]>();
  for (const a of agents)
    for (const s of a.spawns) {
      if (!own(a, s)) continue;
      if (s.child) {
        if (s.child === a.id || !ids.has(s.child) || !after(s.child, s.at)) continue;
        named.set(s.child, [...(named.get(s.child) ?? []), { parent: a.id, at: time(s.at) }]);
      } else if (s.key) pending.set(s.key, [...(pending.get(s.key) ?? []), { parent: a.id, at: time(s.at), raw: s.at }]);
    }

  const parent = new Map<string, string | null>();
  for (const a of agents) {
    const claims = named.get(a.id);
    if (claims) {
      parent.set(a.id, pick(claims));
      continue;
    }
    const key = promptKey(a.brief);
    const calls = key ? (pending.get(key) ?? []).filter((c) => c.parent !== a.id && after(a.id, c.raw)) : [];
    parent.set(a.id, calls.length ? pick(calls) : null);
  }

  // A loop (data that contradicts itself): cut it at its earliest agent, which then hangs under the session.
  const startKey = (id: string) => {
    const t = startOf.get(id) ?? NaN;
    return Number.isFinite(t) ? t : Infinity;
  };
  for (const id of parent.keys()) {
    const seen = new Map<string, number>();
    const path: string[] = [];
    for (let cur: string | null = id; cur; cur = parent.get(cur) ?? null) {
      const at = seen.get(cur);
      if (at !== undefined) {
        const loop = path.slice(at).sort((x, y) => startKey(x) - startKey(y) || x.localeCompare(y));
        parent.set(loop[0], null);
        break;
      }
      seen.set(cur, path.length);
      path.push(cur);
    }
  }
  return parent;
}

/** Sessions and agents ids as the tasks folder names them; anything else is refused before it touches a path. */
export const SESSION_ID_RE = /^[0-9A-Za-z][0-9A-Za-z_-]{3,80}$/;
export const AGENT_ID_RE = /^[0-9A-Za-z][0-9A-Za-z_-]{3,80}$/;
/** An agent's output in the tasks folder ("a" and hex); a background shell's is "b…" and plain text. */
export const AGENT_OUTPUT_RE = /^a[0-9a-f]{6,40}\.output$/;
/** where an agent's output links to: …/subagents/agent-<id>.jsonl */
export const AGENT_LINK_RE = /(?:^|\/)agent-[^/]+\.jsonl$/;

/** A terminal's name from its tmux session's ("admin-<name>"; others aren't the admin's). */
export function terminalOf(tmuxSession: string | null): string | null {
  return tmuxSession?.startsWith("admin-") ? tmuxSession.slice("admin-".length) || null : null;
}
