// The progress note on a request that came from the portal: while an agent is on it, the admin reads the agent's
// screen every half minute (progress.ts) and keeps one comment on the ticket up to date, a line per step in plain
// words. Pure: what a screen says, and how the lines accumulate. Tested in progress-core.test.ts.

import type { TermStatus } from "@/lib/terminals";

import { redactLogLine } from "./core";

/** The comment author of the progress note (task_comments.author). */
export const PROGRESS_AUTHOR = "progress";
export const isProgressNote = (c: { author: string }) => c.author === PROGRESS_AUTHOR;

/** How often the screen is read and the note brought up to date. */
export const PROGRESS_EVERY_MS = 30_000;
/** Lines kept on the note; older ones go, the first (when it started) stays. */
export const PROGRESS_LINES_MAX = 80;

export const PROGRESS_HEADER = "Progress, brought up to date every half minute while it's being built:";
export const PROGRESS_DONE = "Done: the work is finished.";
export const PROGRESS_GONE = "Nobody is on it at the moment.";

/** The Claude CLI's marker before a tool call or its own words ("●", older versions "⏺"). */
const STEP_RE = /^\s*[●⏺]\s+(.*)$/;
/** A tool call as the CLI prints it: Name(args), the args often cut with "…". MCP tools: "server - tool (MCP)(args)". */
const TOOL_RE = /^([A-Za-z][\w-]*)(?:\s+-\s+([\w-]+)\s+\(MCP\))?\((.*)$/;
/** The CLI's spinner: "✻ Cogitating… (2m 12s · ↓ 1.2k tokens · esc to interrupt)". */
const SPINNER_RE = /^\s*[✻✶✳✢✽·*]\s+\S+…\s*\((\d+h(?: \d+m)?(?: \d+s)?|\d+m(?: \d+s)?|\d+s)\b/;

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** What a shell command is for, in a word or two. */
export function describeCommand(cmd: string): string {
  const c = cmd.toLowerCase();
  if (/\b(vitest|jest|mocha|playwright|cypress|pytest|node --test|npm test|npm run test|pnpm test|yarn test|tsx --test|cargo test|go test)\b/.test(c)) return "Running the tests";
  if (/\b(tsc|eslint|lint|prettier --check|biome|ruff|mypy)\b/.test(c)) return "Checking the code";
  if (/\b(next build|npm run build|pnpm build|yarn build|vite build|cargo build|go build|docker build)\b/.test(c)) return "Building it";
  if (/\bgit (commit|push|add|merge|rebase|stash|checkout|switch)\b/.test(c)) return "Saving the work";
  if (/\bgit (status|diff|log|show|branch|blame)\b/.test(c)) return "Looking over the changes";
  if (/\b(npm|pnpm|yarn|bun) (install|ci|add|i)\b|\bpip install\b/.test(c)) return "Installing what it needs";
  if (/\b(npm run dev|next dev|npm (run )?start|pnpm dev|yarn dev|vite)\b|\bsystemd-run\b/.test(c)) return "Starting the test version";
  if (/\b(curl|wget|fetch)\b|https?:\/\//.test(c)) return "Trying it out";
  if (/\b(agent-browser|playwright|screenshot)\b/.test(c)) return "Trying it in a browser";
  if (/\b(cat|head|tail|sed -n|grep|rg|find|ls|wc|tree)\b/.test(c)) return "Reading the code";
  return "Running a command";
}

/** A tool call in plain words; null when it's not one. */
export function describeTool(step: string): string | null {
  const m = TOOL_RE.exec(step);
  if (!m) return null;
  const [, name, mcpTool, args] = m;
  if (mcpTool) {
    if (/task|ticket|comment|note/i.test(mcpTool)) return "Updating the request";
    if (/board/i.test(mcpTool)) return "Working on the board";
    if (/browser|screenshot|click|snapshot/i.test(mcpTool)) return "Trying it in a browser";
    return "Working with a tool";
  }
  switch (name) {
    case "Read":
    case "Glob":
    case "Grep":
    case "LS":
    case "Search":
    case "NotebookRead":
    case "LSP":
      return "Reading the code";
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "Update":
    case "Create":
    case "NotebookEdit":
      return "Changing the code";
    case "Bash":
    case "Shell":
    case "PowerShell":
      return describeCommand(args);
    case "Task":
    case "Agent":
    case "Workflow":
      return "Working with a helper";
    case "WebSearch":
    case "WebFetch":
      return "Looking something up";
    case "TodoWrite":
    case "Skill":
    case "ToolSearch":
    case "AskUserQuestion":
      return "Planning the next step";
    default:
      return "Working with a tool";
  }
}

/**
 * Where a Claude pane is in its turn, from a capture of it: the last tool call, in plain words, or the first
 * sentence of its last words; with how long the turn has been going when the spinner says. `status` tells the
 * states apart that the screen alone doesn't (waiting on a choice, idle at its prompt). Null for an empty screen.
 */
export function describeScreen(content: string, status: TermStatus | null): string | null {
  if (status === "claude-input") return "Waiting for the owner's go-ahead on something.";
  if (status === "claude-idle" || status === "claude-background" || status === "idle") return "Paused: waiting for the next word.";
  if (status === "busy") return "Running a command.";
  const lines = content.split("\n").map((l) => l.replace(/\s+$/, ""));
  // Only above the input box: the prompt line and its footer aren't steps.
  const prompt = lines.findLastIndex((l) => l.trimStart().startsWith("❯"));
  const body = prompt > 0 ? lines.slice(0, prompt) : lines;
  let elapsed: string | null = null;
  for (let i = body.length - 1; i >= 0; i--) {
    const m = SPINNER_RE.exec(body[i]);
    if (m) {
      elapsed = m[1];
      break;
    }
  }
  const at = body.findLastIndex((l) => STEP_RE.test(l));
  let what: string | null = null;
  if (at >= 0) {
    const step = STEP_RE.exec(body[at])![1];
    what = describeTool(step);
    if (!what) {
      // Its own words: this line and the indented ones under it, until a blank line; the first sentence of them.
      const words = [step];
      for (let i = at + 1; i < body.length && /^\s{2,}\S/.test(body[i]) && !STEP_RE.test(body[i]); i++) words.push(body[i]);
      const text = oneLine(words.join(" "));
      const sentence = /^(.*?[.!?])(\s|$)/.exec(text)?.[1] ?? text;
      what = redactLogLine(sentence.length > 180 ? `${sentence.slice(0, 177).trimEnd()}…` : sentence);
    }
  }
  if (!what && !elapsed) return null;
  const line = what ?? "Working on it";
  return elapsed ? `${line.replace(/\.$/, "")} (${elapsed} into this step)` : line;
}

export type ProgressLine = { from: string; to: string | null; text: string };

const LINE_RE = /^- (\d{4}-\d{2}-\d{2}T[\d:.]+Z)(?: → (\d{4}-\d{2}-\d{2}T[\d:.]+Z))? (.*)$/;

/** The note's lines: when each step started, until when it was still going (when it went on), and what it was. */
export function progressLines(body: string): ProgressLine[] {
  const out: ProgressLine[] = [];
  for (const l of body.split("\n")) {
    const m = LINE_RE.exec(l);
    if (m) out.push({ from: m[1], to: m[2] ?? null, text: m[3] });
  }
  return out;
}

const formatLine = (l: ProgressLine) => `- ${l.from}${l.to ? ` → ${l.to}` : ""} ${l.text}`;

/**
 * The note with `text` as its latest: the same as the last line, that line's "until" moves to `now` (one step that
 * goes on is one line); anything else is a new line. Lines without the time-range notation (the first step) go on
 * as they are. The first line always stays; of the rest, the oldest go once there are more than PROGRESS_LINES_MAX.
 */
export function appendProgress(body: string | null, text: string, now: Date): string {
  const at = now.toISOString();
  const lines = body ? progressLines(body) : [];
  const last = lines[lines.length - 1];
  if (last && last.text === text) last.to = at;
  else lines.push({ from: at, to: null, text });
  const kept = lines.length > PROGRESS_LINES_MAX ? [lines[0], ...lines.slice(lines.length - PROGRESS_LINES_MAX + 1)] : lines;
  return [PROGRESS_HEADER, ...kept.map(formatLine)].join("\n");
}

/** Whether the note already ends with the given line (a final line isn't repeated). */
export function progressEndsWith(body: string, text: string): boolean {
  const lines = progressLines(body);
  return lines.length > 0 && lines[lines.length - 1].text === text;
}
