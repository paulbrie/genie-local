// The Claude connector's tools, their answers (tools-core.test.ts): each returns `{spoken, details?, needs_input?}`, the
// same object as structured content and as a JSON text block (MCP's tools page: a tool returning structured content
// SHOULD also return it serialised). `spoken` comes from spoken-core's templates and passes `spokenRefusal`; `details`
// are fixed fields for a screen. Pure. Step 1: three read-only tools; step 2: read_thread, reply_thread and create_task
// (threads.ts does their reading and writing); then show_thread (the owner's page follows: the voice focus). See AGENTS.md "The
// Claude connector".

import type { MessageVia } from "../chief/chat-core";
import {
  closedThreadSpoken,
  confirmSpoken,
  factorySpoken,
  projectChoiceSpoken,
  projectsSpoken,
  recentTasksSpoken,
  replySpoken,
  showSpoken,
  speakableName,
  SPOKEN_ERRORS,
  spokenRefusal,
  taskLine,
  taskSpoken,
  tasksSpoken,
  threadSpoken,
  type ChiefState,
  type FactoryFacts,
  type ThreadSpokenFacts,
} from "./spoken-core";
import { AWAITING_RULE, type ClosedProjects, type TaskState } from "./threads-core";

export type NeedsInput = { question: string; choices: string[] };
export type ToolOutput = { spoken: string; details?: Record<string, unknown>; needs_input?: NeedsInput };

export type ToolName = "list_projects" | "get_factory_status" | "list_recent_tasks" | "read_thread" | "reply_thread" | "create_task" | "show_thread";

/** What each tool says of itself in tools/list. Read-only, closed world: Claude may allow them once and for all. */
export const TOOL_META: Record<ToolName, { title: string; description: string }> = {
  list_projects: {
    title: "Projets de l'usine",
    description:
      "List the projects this software factory knows, each with a short name. Returns `spoken`, one or two French sentences to read aloud as they are, and `details` (every project's slug and name) for a screen.",
  },
  get_factory_status: {
    title: "État de l'usine",
    description:
      "The software factory's state now: whether its Chief of Staff (the agent that runs the work) is running, its open threads and those waiting for the owner, decisions waiting, tickets in progress, staff at work. `details.openThreads` lists each open thread with its id (T-12), a short title, its state, its project and `awaitingOwner`, those waiting for the owner first: use these ids with read_thread and reply_thread. Returns `spoken` (French, to read aloud as it is) and `details`.",
  },
  list_recent_tasks: {
    title: "Tâches récentes",
    description:
      "The last 5 tasks opened through this connector (create_task), newest first, each a thread with the Chief of Staff with its state, or (waiting_only) those waiting for the owner's answer. Returns `spoken` (French, to read aloud as it is) and `details`.",
  },
  read_thread: {
    title: "Lire un fil",
    description:
      "Read a thread with the factory's Chief of Staff, or the main chat: its latest messages (10 by default, `limit` up to 30) with who wrote each (the chief, the owner, or another person, members marked), what the thread is, where it stands, the decisions waiting in it (number and title only) and `awaitingOwner`, whether it waits for the owner's answer (the rule is in `details.awaitingRule`). Use it when the owner asks what a thread says or whether something waits for them; get_factory_status gives the threads' ids. It also shows the thread on the owner's Chief of Staff page (as show_thread does: don't call both; `details.shownOnPage`). `thread`: T-12, 12, t12, or main. Decisions can't be answered through this connector: they are answered on the Chief of Staff page. Returns `spoken` (French, to read aloud as it is) and `details`.",
  },
  reply_thread: {
    title: "Répondre dans un fil",
    description:
      "Post the owner's reply in a thread with the Chief of Staff (or the main chat), as the owner: it is kept as their message, marked as sent through Claude, and the chief is told a message waits; nothing else runs. Use it when the owner dictates an answer to a thread; when it isn't clear which thread or what to say, confirm aloud with the owner before calling. It never answers a decision (push, deploy, mail, key, deletion, setting, spending): those are answered on the Chief of Staff page only. `text`: the owner's words, up to 4,000 characters. Returns `spoken` (French, to read aloud as it is) and `details`.",
  },
  show_thread: {
    title: "Afficher un fil",
    description:
      "Show a thread with the Chief of Staff (or the main chat) on the owner's Chief of Staff page, so they see it on their screen while you talk: the page opens it within a few seconds if it is open and they aren't typing there (else it offers a Show button). It changes nothing kept, only what the owner's own page shows, for 10 minutes. Use it when the owner asks to see, open, select or show a thread (\"Montre-moi le fil 12\", \"Ouvre le fil sur l'Armata\": find its id with get_factory_status first). read_thread, reply_thread and create_task already show the thread they act on: don't call show_thread as well. `thread`: T-12, 12, t12, or main. Returns `spoken` (French, to read aloud as it is) and `details` (`pageOpen`: whether a page of the owner's is open, as far as the server can tell).",
  },
  create_task: {
    title: "Créer une tâche",
    description:
      "Open a task in the software factory, as the owner: a new thread with the Chief of Staff for one project, the description as the owner's first message. It starts nothing by itself (no agent, no ticket, no command): the Chief of Staff decides how to carry it out, and anything needing the owner's approval comes back as a decision on the Chief of Staff page. When the project or the request is ambiguous, confirm aloud with the owner before calling. `project`: a project's name or folder name (list_projects); when it matches several projects or none, nothing is opened and `needs_input` or `details.candidates` say which there are. `title` is optional (else the description's first sentence). Returns `spoken` (French, to read aloud as it is) and `details`.",
  },
};

/** The answer a tool sends: the object as structured content and as a JSON text block. */
export function toolResult(out: ToolOutput, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(out) }],
    structuredContent: out,
    ...(isError ? { isError: true as const } : {}),
  };
}

/** A sentence that can't be read aloud never leaves: the error's own sentence instead (a bug in a template), or `fallback`. */
function checked(spoken: string, fallback: string = SPOKEN_ERRORS.failed): string {
  return spokenRefusal(spoken) === null ? spoken : fallback;
}

/** What `details.closedNote` says where a closed project was left out or named by number only. */
export const CLOSED_NOTE =
  "Projects closed to voice (the owner's choice: their threads never leave this server by voice or through this connector) are left out of the lists; their threads are given by number and state only, read on the Chief of Staff page.";

/** list_projects: the projects not archived, those closed to voice left out (counted only). */
export function projectsOutput(all: readonly { slug: string; name: string | null }[], closed?: ClosedProjects): ToolOutput {
  const list = closed ? all.filter((p) => !closed.has(p.slug, p.name)) : all;
  const left = all.length - list.length;
  const names = list.map((p) => p.name?.trim() || p.slug);
  return {
    spoken: checked(projectsSpoken(names)),
    details: {
      count: list.length,
      projects: list.map((p) => ({ slug: p.slug, name: p.name?.trim() || p.slug, spoken: speakableName(p.name?.trim() || p.slug) })),
      ...(left ? { closedCount: left, closedNote: CLOSED_NOTE } : {}),
    },
  };
}

/**
 * get_factory_status. A thread of a closed project is listed by number and state only: no title (said or shown), no
 * project.
 */
export function factoryOutput(facts: FactoryFacts, chiefPage: string | null, closed?: ClosedProjects): ToolOutput {
  const f: FactoryFacts =
    closed && facts.threads ? { ...facts, threads: facts.threads.map((t) => (closed.has(t.project) ? { ...t, shortTitle: "", project: null, closedProject: true } : t)) } : facts;
  return {
    spoken: checked(factorySpoken(f)),
    details: {
      chief: f.chief,
      threads: { working: f.threadsWorking, needsYou: f.threadsNeedYou },
      decisionsWaiting: f.decisionsWaiting,
      ticketsInProgress: f.ticketsInProgress,
      staffActive: f.staffActive,
      ...(chiefPage ? { link: chiefPage } : {}),
      // (step 2, additive: the open threads by id, those waiting for the owner first)
      ...(f.threads ? { openThreads: f.threads.slice(0, OPEN_THREADS_LISTED), awaitingRule: AWAITING_RULE } : {}),
    },
  };
}

/** Open threads get_factory_status lists, at most. */
export const OPEN_THREADS_LISTED = 30;

/**
 * A task as list_recent_tasks shows it: a thread with the Chief of Staff opened through this connector (create_task).
 * `title`, `shortTitle`, `awaitingOwner` and `createdAt` are step 2's (additive).
 */
export type VoiceTask = { ref: string; project: string | null; state: string; spoken: string; title?: string; shortTitle?: string; awaitingOwner?: boolean; createdAt?: string; closedProject?: boolean };

export function recentTasksOutput(all: readonly VoiceTask[], waitingOnly: boolean, closed?: ClosedProjects): ToolOutput {
  // (a task of a closed project: its number and state only)
  const tasks = closed
    ? all.map((t): VoiceTask => {
        if (!closed.has(t.project)) return t;
        const awaiting = !!t.awaitingOwner;
        return { ref: t.ref, project: null, state: t.state, spoken: voiceTaskLine({ ref: t.ref, title: "", state: t.state as TaskState, awaitingOwner: awaiting }), awaitingOwner: awaiting, ...(t.createdAt ? { createdAt: t.createdAt } : {}), closedProject: true };
      })
    : all;
  const facts = tasks.map((t) => ({ ref: t.ref, title: t.shortTitle ?? t.title ?? "", view: t.state as TaskState, awaiting: !!t.awaitingOwner }));
  return {
    spoken: checked(tasks.length ? tasksSpoken(facts, waitingOnly) : recentTasksSpoken(0, waitingOnly)),
    details: { waitingOnly, tasks: tasks.slice(0, 5) },
  };
}

/** A task's line for `details.tasks[].spoken`. */
export const voiceTaskLine = (t: { ref: string; title: string; state: TaskState; awaitingOwner: boolean }) => taskLine({ ref: t.ref, title: t.title, view: t.state, awaiting: t.awaitingOwner });

// ─── Step 2: the threads ────────────────────────────────────────────────────

/** What `details` says of decisions, wherever they show. */
export const DECISIONS_NOTE = "Decisions are answered on the Chief of Staff page only, never through this connector.";

/** A message as read_thread lists it (`details.messages`). */
export type ThreadMessageOut = {
  id: string;
  kind: "text" | "split" | "pointer";
  /** the chief, the connector's owner, or another person of the server */
  from: "chief" | "owner" | "person";
  name: string;
  /** a person who wasn't an admin when they wrote */
  member: boolean;
  /** sent through this connector, or in a voice call in the admin */
  via: MessageVia | null;
  at: string;
  /** plain text as the page shows it (threads-core messageText) */
  text: string;
  /** its attachments: label and kind only (never where they are kept, never a link) */
  attachments: { label: string; kind: string }[];
  /** a pointer card's thread */
  thread?: string;
};

/** What read_thread found. */
export type ThreadRead = {
  /** "T-6"; null: the main chat */
  ref: string | null;
  title: string | null;
  shortTitle: string | null;
  project: { slug: string; name: string } | null;
  view: TaskState | null;
  whereItStands: string | null;
  awaitingOwner: boolean;
  decisions: { number: number; title: string }[];
  messages: ThreadMessageOut[];
  /** older messages are there */
  more: boolean;
  /** the last message said, for the spoken gist */
  last: ThreadSpokenFacts["last"];
  link: string | null;
  now: Date;
  /** (the voice focus) the thread was shown on the owner's page, as far as the server can tell (a page of theirs is open) */
  shownOnPage?: boolean;
};

export function readThreadOutput(r: ThreadRead): WriteOutput {
  const facts = { ref: r.ref, title: r.title, view: r.view, awaiting: r.awaitingOwner, decisions: r.decisions.map((d) => d.number), last: r.last, now: r.now };
  return {
    spoken: checked(threadSpoken(facts), SPOKEN_ERRORS.threadFailed),
    // (the audit keeps who spoke last and when, never the words)
    auditSpoken: checked(threadSpoken({ ...facts, withWords: false }), SPOKEN_ERRORS.threadFailed),
    details: {
      thread: r.ref ?? "main",
      title: r.title,
      shortTitle: r.shortTitle,
      project: r.project,
      state: r.view,
      whereItStands: r.whereItStands,
      awaitingOwner: r.awaitingOwner,
      awaitingRule: AWAITING_RULE,
      decisionsWaiting: r.decisions.map((d) => ({ id: `D-${d.number}`, title: d.title })),
      decisionsNote: DECISIONS_NOTE,
      messages: r.messages,
      more: r.more,
      ...(r.link ? { link: r.link } : {}),
      // (the voice focus, additive)
      shownOnPage: r.shownOnPage === true,
    },
  };
}

/** What the chief is told of a message or a task, in `details`. */
export const TOLD_NOTE = "Kept as the owner's message, marked as sent through the Claude connector. The chief is told by one fixed line that a message waits (never its words) and reads it with its CLI; nothing is typed anywhere.";
/** The same for a voice call in the admin. */
export const VOICE_TOLD_NOTE =
  "Kept as the owner's message, marked as spoken in a voice call in the admin (read back and confirmed). The chief is told by one fixed line that a message waits (never its words) and reads it with its CLI; nothing is typed anywhere.";
const toldOf = (via: MessageVia) => (via === "voice_call" ? VOICE_TOLD_NOTE : TOLD_NOTE);

/** A write tool's answer: the tool's output, and the spoken answer the audit keeps (without the words posted). */
export type WriteOutput = ToolOutput & { auditSpoken?: string };

export function replyOutput(r: { ref: string | null; message: { id: number; at: Date }; repeated: boolean; reopened: boolean; text: string; chief: ChiefState; link: string | null; shownOnPage?: boolean; via?: MessageVia }): WriteOutput {
  const via = r.via ?? "claude_connector";
  const said = replySpoken({ ref: r.ref, text: r.text, reopened: r.reopened, chief: r.chief });
  const plain = `C'est posté${r.ref ? ` dans le fil ${r.ref}` : " dans le chat principal"}.`;
  return {
    spoken: checked(said.spoken, plain),
    auditSpoken: checked(said.audit, plain),
    details: {
      thread: r.ref ?? "main",
      message: `M-${r.message.id}`,
      at: r.message.at.toISOString(),
      repeated: r.repeated,
      reopened: r.reopened,
      via,
      told: toldOf(via),
      decisionsNote: DECISIONS_NOTE,
      ...(r.link ? { link: r.link } : {}),
      ...(r.shownOnPage !== undefined ? { shownOnPage: r.shownOnPage } : {}),
    },
  };
}

/** What create_task's thread is, in `details`. */
export const TASK_NOTE =
  "A task is a thread with the Chief of Staff: it starts nothing by itself (no agent, no ticket, no command). The Chief of Staff decides how to carry it out; anything needing the owner's approval comes back as a decision on the Chief of Staff page.";

export function createTaskOutput(t: { ref: string; title: string; project: { slug: string; name: string }; repeated: boolean; chief: ChiefState; link: string | null; shownOnPage?: boolean; via?: MessageVia }): WriteOutput {
  const via = t.via ?? "claude_connector";
  const spoken = checked(taskSpoken({ ref: t.ref, project: t.project.name, chief: t.chief }), `C'est noté : j'ai ouvert le fil ${t.ref}.`);
  return {
    spoken,
    auditSpoken: spoken,
    details: {
      thread: t.ref,
      title: t.title,
      project: t.project,
      repeated: t.repeated,
      via,
      note: TASK_NOTE,
      told: toldOf(via),
      ...(t.link ? { link: t.link } : {}),
      ...(t.shownOnPage !== undefined ? { shownOnPage: t.shownOnPage } : {}),
    },
  };
}

/** create_task when the project isn't one of the server's: nothing opened, the candidates (and which, by voice, when 2 or 3). */
export function projectChoiceOutput(kind: "many" | "none", asked: string, candidates: readonly { slug: string; name: string | null }[]): WriteOutput {
  const names = candidates.map((p) => p.name?.trim() || p.slug);
  const spoken = checked(projectChoiceSpoken(kind, names), "Je n'ai rien ouvert : je ne sais pas de quel projet il s'agit.");
  const choices = names.map((x) => speakableName(x) ?? x).slice(0, 3);
  return {
    spoken,
    auditSpoken: spoken,
    details: { opened: false, project: asked, matches: kind === "many" ? "several" : "none", candidates: candidates.slice(0, 50).map((p) => ({ slug: p.slug, name: p.name?.trim() || p.slug })) },
    ...(kind === "many" && candidates.length <= 3 ? { needs_input: { question: "Pour quel projet ?", choices } } : {}),
  };
}

// ─── The voice focus: the owner's page follows ───────────────────────────────

/** What `details.note` says of show_thread and the focus the other thread tools set. */
export const SHOW_NOTE =
  "The owner's Chief of Staff page (when open, seen, and the owner isn't typing there) opens this thread within a few seconds, as a click would, with a small note saying Claude showed it; otherwise it offers a Show button for 30 s. The focus holds 10 minutes; the page acts on it only in its first minute. Nothing is kept or changed but what the owner's own page shows; the owner can turn the following off on the page.";

/** show_thread: what is shown, where, and whether a page of the owner's is open. */
export function showOutput(s: {
  ref: string | null;
  title: string | null;
  shortTitle: string | null;
  view: TaskState | null;
  pageOpen: boolean;
  pageSeenAt: Date | null;
  focus: { id: string; at: Date; expiresAt: Date };
  link: string | null;
  /** a thread of a closed project: shown on the page, its title never said */
  closedProject?: boolean;
}): WriteOutput {
  const spoken = checked(showSpoken({ ref: s.ref, title: s.closedProject ? null : s.title, pageOpen: s.pageOpen }), s.ref ? `Le fil ${s.ref} est affiché.` : "Le chat principal est affiché.");
  return {
    spoken,
    auditSpoken: spoken,
    details: {
      thread: s.ref ?? "main",
      title: s.closedProject ? null : s.title,
      shortTitle: s.closedProject ? null : s.shortTitle,
      state: s.view,
      pageOpen: s.pageOpen,
      pageSeenAt: s.pageSeenAt ? s.pageSeenAt.toISOString() : null,
      focus: { id: s.focus.id, at: s.focus.at.toISOString(), expiresAt: s.focus.expiresAt.toISOString() },
      note: SHOW_NOTE,
      ...(s.link ? { link: s.link } : {}),
      ...(s.closedProject ? { closedProject: true, closedNote: CLOSED_NOTE } : {}),
    },
  };
}

/** A tool that couldn't answer: its sentence, as an error result. */
export const errorOutput = (spoken: string): ToolOutput => ({ spoken: checked(spoken) });

// ─── Projects closed to voice ───────────────────────────────────────────────

/**
 * read_thread on a thread of a closed project: its number, state and whether it waits for the owner, nothing else (no
 * title, no message, no "where it stands", no decision's title); `details` keep read_thread's fields, empty.
 */
export function closedThreadOutput(r: { ref: string; view: TaskState | null; awaitingOwner: boolean; link: string | null; shownOnPage: boolean }): WriteOutput {
  const spoken = checked(closedThreadSpoken({ ref: r.ref, awaiting: r.awaitingOwner, pageOpen: r.shownOnPage }), SPOKEN_ERRORS.threadFailed);
  return {
    spoken,
    auditSpoken: spoken,
    details: {
      thread: r.ref,
      title: null,
      shortTitle: null,
      project: null,
      state: r.view,
      whereItStands: null,
      awaitingOwner: r.awaitingOwner,
      awaitingRule: AWAITING_RULE,
      decisionsWaiting: [],
      decisionsNote: DECISIONS_NOTE,
      messages: [],
      more: false,
      ...(r.link ? { link: r.link } : {}),
      shownOnPage: r.shownOnPage,
      closedProject: true,
      closedNote: CLOSED_NOTE,
    },
  };
}

// ─── A voice call's two steps for a write ───────────────────────────────────

/** What `details.note` says of a write held for the owner's yes. */
export const CONFIRM_NOTE =
  "Nothing is posted yet. Read `spoken` to the owner and wait for a clear yes; then call the same tool again with the same arguments and `confirm` set to the id given (2 minutes, once). A no, or anything else: nothing is posted.";

/**
 * A write held in a voice call: what would be posted, where (the exact text and its target, for the panel) and the
 * read-back sentence; nothing posted.
 */
export function confirmOutput(w: { kind: "reply"; ref: string | null; text: string; title: string | null } | { kind: "task"; project: { slug: string; name: string }; title: string; text: string }): WriteOutput {
  const said = w.kind === "reply" ? confirmSpoken({ kind: "reply", ref: w.ref, text: w.text }) : confirmSpoken({ kind: "task", project: w.project.name, text: w.text });
  return {
    spoken: checked(said.spoken, "Je confirme ?"),
    auditSpoken: checked(said.audit, "Je confirme ?"),
    details: {
      pending:
        w.kind === "reply"
          ? { tool: "reply_thread", thread: w.ref ?? "main", threadTitle: w.title, text: w.text }
          : { tool: "create_task", project: w.project, title: w.title, text: w.text },
      note: CONFIRM_NOTE,
    },
  };
}
