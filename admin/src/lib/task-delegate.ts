import "server-only";

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { CHIEF_OPTION, chiefOf, chiefPlan } from "@/lib/chief-of-staff";
import { delegatedTickets, renameAssignee } from "@/lib/data";
import { alongsideLine, type Effort, type Model, restoreDefaults, type TicketRef } from "@/lib/delegate-options";
import {
  chiefSessions,
  createTerminalRunning,
  listTerminals,
  paneStatus,
  renameTerminal,
  sendKey,
  sendText,
  setChiefOption,
  toTarget,
  type Terminal,
  type TermStatus,
} from "@/lib/terminals";

export type { TicketRef };

/** A Claude terminal a task can be delegated to, as the picker shows it. */
export type DelegateTarget = {
  name: string;
  status: TermStatus;
  tokens: number | null;
  cwd: string;
  /** In this project: its directory is inside it, or its name says so. */
  inProject: boolean;
  /** Typing into it now is safe (idle, or working: the brief waits its turn). */
  canSend: boolean;
  /**
   * The in-progress tickets it's assigned (any project), newest first: one on another ticket isn't offered for this
   * one, but the Chief of Staff is (delegateRule, delegate-options.ts).
   */
  holding: TicketRef[];
  /** The ticket it was assigned most recently (any status, any project). */
  last: TicketRef | null;
  /** The Chief of Staff (chief-of-staff.ts): offered first. */
  chief: boolean;
};

const PROJECTS_ROOT = path.resolve(process.env.PROJECTS_ROOT ?? "/opt/project/projects");

/** A delegated ticket (delegatedTickets' row) as the pickers mention it. */
const ticketRef = (t: { id: number; title: string; status: string; project: string }): TicketRef => ({
  id: t.id,
  title: t.title,
  status: t.status,
  project: t.project,
});

/**
 * Live Claude terminals: the Chief of Staff first, then free ones (this
 * project's first), then those already on an in-progress ticket; each with
 * those tickets and its last one.
 */
export async function delegateTargets(slug: string): Promise<DelegateTarget[]> {
  const projectDir = path.join(PROJECTS_ROOT, slug);
  const [terminals, tickets] = await Promise.all([listTerminals(), delegatedTickets()]);
  return terminals
    .filter((t) => t.status.startsWith("claude-") && !t.dead)
    .map((t) => {
      // newest delegation first (delegatedTickets' order)
      const mine = tickets.filter((x) => x.assignee === t.name);
      return {
        name: t.name,
        status: t.status,
        tokens: t.tokens?.total ?? null,
        cwd: t.cwd,
        // tmux only knows the shell's directory, which can sit elsewhere (e.g.
        // "Alex- aCCCess" in /opt/project/admin), so a name naming the project counts too.
        inProject:
          t.cwd === projectDir ||
          t.cwd.startsWith(projectDir + path.sep) ||
          t.name.toLowerCase().includes(slug.toLowerCase()),
        // At a permission / choice prompt, typed text could pick an option.
        canSend: t.status !== "claude-input",
        holding: mine.filter((x) => x.status === "in_progress").map(ticketRef),
        last: mine[0] ? ticketRef(mine[0]) : null,
        chief: t.chief,
      };
    })
    .sort(
      (a, b) =>
        Number(b.chief) - Number(a.chief) ||
        Number(a.holding.length > 0) - Number(b.holding.length > 0) ||
        Number(b.inProject) - Number(a.inProject) ||
        a.name.localeCompare(b.name),
    );
}

/** A live terminal as delegateRule judges it, with its tickets in progress; null when it's gone. */
export async function delegateTarget(name: string): Promise<{ terminal: Terminal; holding: TicketRef[] } | null> {
  const [terminals, tickets] = await Promise.all([listTerminals(), delegatedTickets()]);
  const terminal = terminals.find((t) => t.name === name && !t.dead);
  if (!terminal) return null;
  return { terminal, holding: tickets.filter((x) => x.assignee === name && x.status === "in_progress").map(ticketRef) };
}

/**
 * The one-line brief typed into the terminal. One line on purpose: tmux
 * send-keys submits at every newline, so a multi-line prompt would arrive in
 * pieces. The ticket itself (description, files, comments) is read through the
 * local-genie MCP. `others`: what it's on already (the Chief of Staff), which this
 * comes on top of (alongsideLine).
 */
export function delegateBrief(
  slug: string,
  task: { id: number; title: string },
  note: string | null,
  others: readonly TicketRef[] = [],
): string {
  const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
  const parts = [
    `Ticket #${task.id} of project "${slug}" is assigned to you: "${oneLine(task.title)}".`,
    `Read it with the local-genie MCP: list_tasks (project "${slug}"), list_task_comments and list_task_attachments (id ${task.id}).`,
    `Move it to in_progress when you start (set_task_status), comment on the ticket with questions and progress (add_task_comment), and when it's finished set it to done with the commit sha.`,
  ];
  const along = alongsideLine(others);
  if (along) parts.push(along);
  if (note) parts.push(`Note: ${oneLine(note)}`);
  return parts.join(" ");
}

// A comment beyond this is cut in the brief: the agent reads it whole on the ticket.
const COMMENT_IN_BRIEF = 1500;

/**
 * The one-line note typed into the assignee's terminal when the user comments
 * on its ticket: the comment itself, and how to reply on the ticket.
 */
export function commentBrief(
  slug: string,
  task: { id: number; title: string },
  body: string,
  reopened = false,
  /** files that came with the comment (images, logs…) */
  files = 0,
): string {
  const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
  const text = oneLine(body);
  const quoted =
    text.length > COMMENT_IN_BRIEF ? `${text.slice(0, COMMENT_IN_BRIEF)}… (cut: read it whole on the ticket)` : text;
  return [
    `New comment from the user on ticket #${task.id} of project "${slug}" ("${oneLine(task.title)}"), which is assigned to you: "${quoted}".`,
    ...(files
      ? [`It comes with ${files} file${files === 1 ? "" : "s"} (e.g. screenshots): list_task_comments lists them with their paths; look at them.`]
      : []),
    `Read the thread with the local-genie MCP (list_task_comments, project "${slug}", id ${task.id}) and reply on the ticket with add_task_comment.`,
    ...(reopened
      ? [`The ticket was done: it's back in progress now. When you've handled this, set it to done again with the commit sha (set_task_status).`]
      : []),
  ].join(" ");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Enter after typed text, unless a prompt came up while it was typed (a permission, a choice): typed text never answers
 * one. Then it stays in the input, not sent, and the error says so.
 */
async function submitTyped(terminal: string, what: string): Promise<void> {
  if ((await paneStatus(terminal))?.status === "claude-input") {
    throw new Error(`A prompt came up in "${terminal}" as ${what} was typed: it's in its input, not sent. Answer the prompt, then send or clear it there`);
  }
  await sendKey(terminal, "Enter");
}

/**
 * Start the terminal's Claude on a clean slate: type /clear, then wait until
 * it's back at an idle prompt. Only from idle: a /clear typed while Claude
 * works would land mid-task.
 */
export async function clearContext(terminal: string): Promise<void> {
  const target = (await listTerminals()).find((t) => t.name === terminal);
  if (!target || target.dead) throw new Error(`Terminal "${terminal}" is gone`);
  if (target.status !== "claude-idle") {
    throw new Error(
      target.status === "claude-working"
        ? `"${terminal}" is working: its context can only be cleared when it's idle`
        : target.status === "claude-input"
          ? `"${terminal}" is waiting on a prompt; answer it first`
          : target.status === "claude-background"
            ? `"${terminal}" has work running in the background: /clear could cut it off`
            : `"${terminal}" isn't running Claude`,
    );
  }
  await sendText(terminal, "/clear");
  await submitTyped(terminal, "/clear");
  // /clear is quick; then make sure Claude is back at its prompt.
  await sleep(1200);
  const deadline = Date.now() + 8000;
  for (;;) {
    const now = (await listTerminals()).find((t) => t.name === terminal);
    if (now?.status === "claude-idle") return;
    if (Date.now() > deadline) throw new Error(`"${terminal}" didn't come back to its prompt after /clear`);
    await sleep(400);
  }
}

// Claude's user settings: /model and /effort save their choice there as the default for new sessions (restoreDefaults).
const CLAUDE_SETTINGS = path.join(os.homedir(), ".claude", "settings.json");
let tuneQueue: Promise<unknown> = Promise.resolve();

/** Type a slash command into the terminal's Claude and wait for its prompt; a picker it leaves open is escaped. */
async function command(terminal: string, text: string, what: string) {
  await sendText(terminal, text);
  await submitTyped(terminal, text);
  await sleep(700);
  const deadline = Date.now() + 5000;
  for (;;) {
    const now = (await listTerminals()).find((t) => t.name === terminal);
    if (now?.status === "claude-idle") return;
    if (now?.status === "claude-input") {
      await sendKey(terminal, "Escape");
      throw new Error(`"${terminal}" didn't take ${what}`);
    }
    if (Date.now() > deadline) throw new Error(`"${terminal}" didn't come back to its prompt after ${text}`);
    await sleep(300);
  }
}

/**
 * Set the terminal's Claude to `model` (`/model`) and then `effort` (`/effort`: the levels on offer depend on the
 * model), before its brief. Only from idle, like /clear: a busy Claude might take them after its turn. Both commands
 * also save their choice as the default for every new session, and this is for the one agent: the defaults the
 * settings held before go back as soon as they're done (one agent at a time, so two don't put back each other's). A
 * choice its model doesn't have leaves Claude in a picker: that's escaped, and said.
 */
export function tuneAgent(terminal: string, { model, effort }: { model?: Model | null; effort?: Effort | null }): Promise<void> {
  const run = tuneQueue.then(async () => {
    if (!model && !effort) return;
    const target = (await listTerminals()).find((t) => t.name === terminal);
    if (!target || target.dead) throw new Error(`Terminal "${terminal}" is gone`);
    if (target.status !== "claude-idle") {
      throw new Error(
        target.status === "claude-working" || target.status === "claude-background"
          ? `"${terminal}" is working: its model and effort can only be set when it's idle`
          : target.status === "claude-input"
            ? `"${terminal}" is waiting on a prompt; answer it first`
            : `"${terminal}" isn't running Claude`,
      );
    }
    const before = await fs.readFile(CLAUDE_SETTINGS, "utf8").catch(() => null);
    try {
      if (model) await command(terminal, `/model ${model}`, `the ${model} model`);
      if (effort) await command(terminal, `/effort ${effort}`, `${effort} effort (its model may not have it)`);
    } finally {
      const put = restoreDefaults(before, await fs.readFile(CLAUDE_SETTINGS, "utf8").catch(() => null));
      if (put !== null) {
        const mode = (await fs.stat(CLAUDE_SETTINGS).catch(() => null))?.mode;
        const tmp = `${CLAUDE_SETTINGS}.${process.pid}.tmp`;
        await fs.writeFile(tmp, put, { mode: mode === undefined ? 0o644 : mode & 0o777 });
        await fs.rename(tmp, CLAUDE_SETTINGS);
      }
    }
  });
  tuneQueue = run.catch(() => {});
  return run;
}

/** How a new agent's Claude starts: as the team's agents do (Opus, high effort, auto permissions). */
export const NEW_AGENT = { model: "opus", effort: "high", permissionMode: "auto" } as const;

/** A new agent for a ticket is named after it: "<project>-<ticket id>", e.g. "acccess-52". */
export const newAgentName = (slug: string, taskId: number) => `${slug}-${taskId}`;

/**
 * Start a new Claude agent in its own terminal (named `name`, both the tmux
 * session and Claude's -n), in `cwd`, with `brief` as its first prompt: it
 * starts on the ticket at once, no waiting for a ready prompt. Its model and
 * effort: NEW_AGENT's unless given.
 */
export async function startAgent(
  name: string,
  cwd: string,
  brief: string,
  { model = NEW_AGENT.model, effort = NEW_AGENT.effort }: { model?: Model; effort?: Effort } = {},
): Promise<void> {
  // A leading "-" would be read as a claude option, not as the prompt.
  const prompt = brief.startsWith("-") ? ` ${brief}` : brief;
  await createTerminalRunning(name, (target) => [
    "new-session", "-d", "-s", target, "-x", "200", "-y", "50", "-c", cwd,
    "claude", "--model", model, "--effort", effort,
    "--permission-mode", NEW_AGENT.permissionMode, "-n", name, prompt,
    // the pane stays readable if claude exits; the wheel scrolls tmux's history
    ";", "set-option", "-w", "-t", target, "remain-on-exit", "on",
    ";", "set-option", "-t", target, "mouse", "on",
  ]);
}

// What's being typed into each terminal, so the next waits for it: two briefs sent at once (several tickets in a row,
// a comment while a delegation runs) would be typed into each other and submitted as one. In this process (globalThis:
// the routes and actions may each have a copy of this module).
const turns: Map<string, Promise<unknown>> = ((globalThis as { __terminalTurns?: Map<string, Promise<unknown>> }).__terminalTurns ??=
  new Map());

/** Run `fn` (what types into `terminal`: a /clear, /model, a brief) after whatever else is typing into it here. */
export function inTurn<T>(terminal: string, fn: () => Promise<T>): Promise<T> {
  const run = (turns.get(terminal) ?? Promise.resolve()).catch(() => {}).then(fn);
  const done = run.catch(() => {});
  turns.set(terminal, done);
  void done.then(() => {
    if (turns.get(terminal) === done) turns.delete(terminal);
  });
  return run;
}

/**
 * Type the brief into the terminal and submit it, in its turn (inTurn). Its status as it was (claude-working: the
 * brief waits in Claude's queue until the turn ends). Throws if it can't take it now.
 */
export function sendBrief(terminal: string, brief: string): Promise<TermStatus> {
  return inTurn(terminal, () => typeBrief(terminal, brief));
}

/**
 * sendBrief's typing, for use inside a turn already taken. Checked on its own pane just before: at a prompt
 * (a permission, a choice) typed text could answer it, so nothing goes in; at work, Claude queues it. Checked again
 * before the Enter: a prompt that came up meanwhile would take the Enter as its answer, so the brief is left typed,
 * not sent, and that is said.
 */
export async function typeBrief(terminal: string, brief: string): Promise<TermStatus> {
  const now = await paneStatus(terminal);
  if (!now || now.dead) throw new Error(`Terminal "${terminal}" is gone`);
  if (!now.status.startsWith("claude-")) {
    throw new Error(`"${terminal}" isn't running Claude`);
  }
  if (now.status === "claude-input") {
    throw new Error(`"${terminal}" is waiting on a prompt (permission or choice); answer it first`);
  }
  await sendText(terminal, brief);
  await submitTyped(terminal, "the brief");
  return now.status;
}

/**
 * Rename a terminal and everything kept under its name: the tmux session (renameTerminal: the token tally, the Slack
 * bot's threads), then its tickets (renameAssignee: cards, claims, "last:"). Should the tickets fail, the session takes
 * its old name back, so no ticket names a terminal that isn't there. What a browser keeps by the name follows by the
 * session's id (terminal-renames.ts), the cockpit and local-genie by asking tmux each time.
 */
export async function renameAgent(from: string, to: string, opts?: { keepChief?: boolean }): Promise<Terminal> {
  const renamed = await renameTerminal(from, to, opts);
  try {
    await renameAssignee(from, to);
  } catch (err) {
    await renameTerminal(to, from, { keepChief: false }).catch(() => {});
    throw err;
  }
  return renamed;
}

let chiefQueue: Promise<unknown> = Promise.resolve();

/**
 * Make `name` the Chief of Staff (`on`) or take it off, by chiefPlan's steps (chief-of-staff.ts): its mark, the name
 * it had before, and the renames with their tickets (renameAgent), one change at a time box-wide here. Stops at the
 * first step refused and says which (`error`); what was done before stays, and is never two marked nor a ticket on the
 * wrong terminal (chiefPlan's order). Returns the Chief of Staff after (or null) and the renames done, in order.
 */
export function setChiefOfStaff(
  name: string,
  on: boolean,
): Promise<{ chief: string | null; renamed: { from: string; to: string }[]; error: string | null }> {
  const run = chiefQueue.then(async () => {
    toTarget(name);
    const sessions = await chiefSessions();
    if (!sessions.some((s) => s.name === name)) throw new Error(`no terminal named "${name}"`);
    const renamed: { from: string; to: string }[] = [];
    let error: string | null = null;
    for (const step of chiefPlan(sessions, name, on)) {
      try {
        if ("rename" in step) {
          await renameAgent(step.rename, step.to, { keepChief: false });
          renamed.push({ from: step.rename, to: step.to });
        } else {
          await setChiefOption(step.session, step.option, step.value);
        }
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        error =
          "rename" in step
            ? `couldn't rename "${step.rename}" to "${step.to}": ${why}`
            : `couldn't ${step.value === null ? "unset" : "set"} ${step.option === CHIEF_OPTION ? "the mark" : "the name kept"} on "${step.session}": ${why}`;
        break;
      }
    }
    return { chief: chiefOf(await chiefSessions()), renamed, error };
  });
  chiefQueue = run.catch(() => {});
  return run;
}
