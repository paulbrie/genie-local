// The Chief of Staff page's chat and threads, pure (chat-core.test.ts), and safe in the browser: no Node imports. The
// main chat is the stream with no thread; a thread is a piece of work with "where it stands", its decisions, the
// workers the chief reports and its own chat. People write on the page; the chief is told by one fixed line in its
// terminal (chatLine, never their words), reads them with the CLI (scripts/cos.mts chat unread, chat-print.ts) and
// answers with it. See AGENTS.md "Chief of Staff page, step 2".

import { answerLine, COS_CLI, lineName, type Told } from "./core";
import { cleanChatText } from "./light-text";

// ─── Limits ─────────────────────────────────────────────────────────────────

export const CHAT_LIMITS = {
  /** a person's message, in characters */
  body: 4000,
  /** the chief's (it explains, lists, quotes code) */
  chiefBody: 8000,
  titleMin: 3,
  titleMax: 120,
  summary: 2000,
  workerName: 60,
  workerNote: 300,
  /** a staffer's model as the chief reports it ("Opus", "Codex (GPT-5.5)") */
  workerModel: 40,
  /** a note on a split ("why this is a thread") */
  splitNote: 1000,
  /** messages in a page of a stream */
  page: 50,
  /** a person's messages in the window, counted in the database */
  perWindow: 30,
  windowMs: 10 * 60_000,
  /** a request's body, in bytes */
  requestBytes: 32 * 1024,
} as const;

/** Text as kept: no NUL, CRLF as LF, trimmed (core's `kept`, for chat text). */
export const keptText = (s: string) => s.replace(/\u0000/g, "").replace(/\r\n?/g, "\n").trim();

/** A project the server knows: its folder name and its display name (null when it has none). */
export type ProjectChoice = { slug: string; name: string | null };

/**
 * A thread's project as the page tags it: the display name when the slug is a known project (its name, else its
 * slug), else the stored text as written, neutralised (controls, hidden and bidi characters dropped, whitespace
 * folded, 60 characters). `known` is whether the page may link to it. Null: no project.
 */
export function projectTag(project: string | null | undefined, known: ReadonlyMap<string, string | null>): { label: string; known: boolean } | null {
  if (!project) return null;
  if (known.has(project)) return { label: neutralTag(known.get(project) || project), known: true };
  return { label: neutralTag(project), known: false };
}

function neutralTag(s: string): string {
  const t = s
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > 60 ? `${t.slice(0, 59)}…` : t;
}

/** A client's key for a message (a retried POST is one message): letters, digits, - and _, 8 to 64. */
export const CLIENT_KEY_RE = /^[\w-]{8,64}$/;

// ─── Threads ────────────────────────────────────────────────────────────────

export const THREAD_STATES = ["working", "waiting", "needs_you", "done"] as const;
export type ThreadState = (typeof THREAD_STATES)[number];
export const isThreadState = (s: string): s is ThreadState => (THREAD_STATES as readonly string[]).includes(s);
/** As shown: what the chief set, needs_you while a decision waits, or closed. */
export type ThreadView = ThreadState | "closed";

export const THREAD_LABEL: Record<ThreadView, string> = { working: "working", waiting: "waiting", needs_you: "needs you", done: "done", closed: "closed" };

/** Who opened a thread. ticket, mail and peer are kept for later (a ticket, a mail, a peer opening one by itself). */
export const THREAD_ORIGINS = ["chief", "user", "ticket", "mail", "peer"] as const;
export type ThreadOrigin = (typeof THREAD_ORIGINS)[number];

export const WORKER_STATES = ["running", "waiting", "finished", "failed"] as const;
export type WorkerState = (typeof WORKER_STATES)[number];
export const isWorkerState = (s: string): s is WorkerState => (WORKER_STATES as readonly string[]).includes(s);
export const liveWorker = (s: WorkerState) => s === "running" || s === "waiting";

/**
 * Why a staffer's model as the chief reports it (`thread staff --model`) isn't taken, or null: a short label of what it
 * runs on ("Opus", "Sonnet 4.5", "claude-haiku-4-5", "Codex (GPT-5.5)", "Muse"), one line of letters, digits, spaces
 * and . _ - + / ( ) :, CHAT_LIMITS.workerModel characters at most.
 */
export function staffModelRefusal(model: string): string | null {
  if (model.length > CHAT_LIMITS.workerModel) return `is ${CHAT_LIMITS.workerModel} characters at most`;
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._+/():-]*$/u.test(model)) return "is a model's name: letters, digits, spaces and . _ - + / ( ) :";
  return null;
}

/** `--model`'s value as kept: trimmed, its spaces folded; "" or "none" clears it (null). */
export const staffModelOf = (raw: string): string | null => {
  const m = keptText(raw).replace(/\s+/g, " ");
  return m === "" || m.toLowerCase() === "none" ? null : m;
};

/** `T-4`, `M-57`: how the line, the CLI and the page name a thread and a message. */
export const threadRef = (id: number) => `T-${id}`;
export const messageRef = (id: number) => `M-${id}`;

/** "T-4", "t4", "#4" or "4" as a thread's number (prefix "T") or a message's ("M"); null when it isn't one. */
export function parseRef(s: string | undefined | null, prefix: "T" | "M"): number | null {
  const m = new RegExp(`^(?:${prefix}-?|#)?(\\d{1,9})$`, "i").exec((s ?? "").trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Whether a thread answers a search (the rail's, on the page; the server's `searchThreads` asks the same of its rows, and
 * of the summary too): every word is its number ("T-13", "t13", "#13", "13") or a piece of its title, its project's
 * folder name or its display name, case aside.
 */
export function threadMatches(t: { id: number; title: string; project?: string | null; projectLabel?: string | null }, q: string): boolean {
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hay = `${t.title} ${t.projectLabel ?? ""} ${t.project ?? ""}`.toLowerCase();
  return words.every((w) => parseRef(w, "T") === t.id || hay.includes(w));
}

/**
 * A rail row's name for a screen reader, its number first as it's said aloud: "T-13, <title>, needs you, 2 decisions
 * waiting, armata, <its line>, new since you looked".
 */
export function railLabel(t: { id: number; title: string; view: ThreadView; badge: string; projectLabel?: string | null; line: string; unread: boolean }): string {
  const state = THREAD_LABEL[t.view];
  const n = /^\d+$/.test(t.badge) ? Number(t.badge) : null;
  const badge =
    n !== null && t.view === "needs_you"
      ? `${n} decision${n === 1 ? "" : "s"} waiting`
      : n !== null && t.view === "working"
        ? `${n} staff at work`
        : [state, "you", t.view].includes(t.badge)
          ? ""
          : t.badge;
  return [threadRef(t.id), t.title, state, badge, t.projectLabel ?? "", t.line, t.unread ? "new since you looked" : ""].filter(Boolean).join(", ");
}

/** Why a thread's title won't do, or null: one line, 3 to 120 characters. */
export function threadTitleRefusal(title: string): string | null {
  const t = keptText(title);
  if (/\n/.test(t)) return "a thread's title is one line";
  if (t.length < CHAT_LIMITS.titleMin) return `a thread's title is ${CHAT_LIMITS.titleMin} characters at least`;
  if (t.length > CHAT_LIMITS.titleMax) return `a thread's title is ${CHAT_LIMITS.titleMax} characters at most`;
  return null;
}

/** One line: hidden and control characters gone, whitespace folded. */
const oneLine = (s: string) => cleanChatText(s).replace(/\s+/g, " ").trim();

/** At most `max` characters, cut at a word with "…" (a single word too long is cut where it must). */
export function cutAtWord(s: string, max: number): string {
  const t = oneLine(s);
  if (t.length <= max) return t;
  const head = t.slice(0, max - 1);
  const space = head.lastIndexOf(" ");
  return `${(space >= Math.floor(max / 3) ? head.slice(0, space) : head).replace(/[\s,;:.–—-]+$/, "")}…`;
}

/**
 * A thread's title made from what someone wrote (threadTitleRefusal's rule: one line, 3 to 120 characters): the first
 * sentence of its first line (its full stop dropped), else the whole text on one line, cut at a word; null when
 * neither makes a title (fewer than 3 characters).
 */
export function titleFromText(text: string): string | null {
  const fit = (s: string) => {
    const t = cutAtWord(s, CHAT_LIMITS.titleMax);
    return threadTitleRefusal(t) ? null : t;
  };
  const firstLine = keptText(text).split("\n").find((l) => l.trim()) ?? "";
  const first = (oneLine(firstLine).split(/(?<=[.!?…])\s+/)[0] ?? "").replace(/[.…]+$/, "");
  return fit(first) ?? fit(text);
}

/** A request's thread title (the rail's New request box asks for none): titleFromText, else "A request". */
export const requestTitle = (body: string) =>
  titleFromText(body.replace(/\n\n\[Worker model for this request: (?:Claude (?:Sonnet|Opus)|Codex(?: [a-zA-Z0-9._-]+)?)\]$/, "")) ?? "A request";

/**
 * The main chat as the page names it since the owner's D-73 ("General thread + request box"): a row of the rail and a
 * view as a thread is. Stored as before (thread_id null, `main` for the CLI and the connector); only its name changed.
 */
export const GENERAL = {
  name: "General",
  /** its rail row's second line and its header's */
  line: "Quick questions and anything about no project",
  /** how the CLI says it, the chief knowing it as the main chat */
  cli: "General (the main chat)",
} as const;

/**
 * A thread's state as shown: closed once closed; needs you while one of its decisions waits for an answer (open and
 * not put off). An unrefreshed working flag alone cannot establish activity.
 */
export function threadView(t: {
  state: ThreadState; closedAt: Date | string | null; waitingDecisions: number;
  runningWorkers?: number; liveWorkers?: number; chiefActiveAt?: Date | null;
}, now = Date.now()): ThreadView {
  if (t.closedAt) return "closed";
  if (t.waitingDecisions > 0) return "needs_you";
  if (t.state === "working" && (t.runningWorkers ?? t.liveWorkers) === 0) {
    // A worker waiting on an external process is not running. Chief-only work
    // needs a recent read or an explicit working update on this very thread.
    if (!t.chiefActiveAt || now - t.chiefActiveAt.getTime() >= 5 * 60_000) return "waiting";
  }
  return t.state;
}

/** How long a thread waits after its last outcome before it closes itself (the mock-up's rule, the owner's). */
export const AUTO_CLOSE_MS = 30 * 60_000;

/** What auto-closing looks at. */
export type CloseFacts = {
  closedAt: Date | null;
  state: ThreadState;
  /** its decisions open (put off too) */
  openDecisions: number;
  /** answered and not done, failed or withdrawn yet: the chief is carrying them out */
  answeredDecisions: number;
  /** workers running or waiting */
  liveWorkers: number;
  /** people's messages in it not answered by the chief */
  unanswered: number;
  /** its last outcome: the latest outcome of its decisions, or when the chief marked it done */
  lastOutcomeAt: Date | null;
  /** its last message or change of "where it stands" */
  lastActivityAt: Date | null;
};

/**
 * When a thread closes itself as things stand, or null when it won't: 30 minutes after its last outcome (or anything
 * said after it), and only while nothing is open: no decision open or being carried out, no worker running or
 * waiting, no message of a person unanswered, and the chief has not marked it waiting or needing you. A thread with no outcome yet
 * never closes itself; one can always be closed by hand.
 */
export function autoCloseAt(f: CloseFacts): Date | null {
  if (f.closedAt || !f.lastOutcomeAt || f.state === "needs_you" || f.state === "waiting") return null;
  if (f.openDecisions > 0 || f.answeredDecisions > 0 || f.liveWorkers > 0 || f.unanswered > 0) return null;
  const from = Math.max(f.lastOutcomeAt.getTime(), f.lastActivityAt?.getTime() ?? 0);
  return new Date(from + AUTO_CLOSE_MS);
}

export function autoCloseDue(f: CloseFacts, now: Date): boolean {
  const at = autoCloseAt(f);
  return !!at && at.getTime() <= now.getTime();
}

/**
 * Changed since this person last looked: the rail's dot. Never for a closed thread (it's done with), and for a thread
 * never looked at, only a change in the last day (a new user isn't greeted by a dot on every old one).
 */
export function changedSinceSeen(changedAt: Date, seenAt: Date | null, closedAt: Date | null, now: Date): boolean {
  if (closedAt) return false;
  if (!seenAt) return now.getTime() - changedAt.getTime() < 24 * 3_600_000;
  return changedAt.getTime() > seenAt.getTime();
}

/**
 * Whether the page draws a thread as at work (the spinner in its pill): working, with staff running or waiting on it.
 * Never needs you, done or closed; nor a thread set working with no staffer reported live in it (nothing says anyone
 * is on it; its pill says "working" without the spinner). `liveWorkers` absent (an older server's answer): no.
 */
export function workingNow(t: { view: ThreadView; liveWorkers?: number }): boolean {
  return t.view === "working" && (t.liveWorkers ?? 0) > 0;
}

/** The rail's groups: needs you, working, waiting, done (closed ones too, the latest first). */
export function railGroup(v: ThreadView): Exclude<ThreadView, "closed"> {
  return v === "closed" ? "done" : v;
}

// ─── A thread's own lines ───────────────────────────────────────────────────

/** A state as a thread's line says it. */
export const STATE_WORDS: Record<ThreadState, string> = { working: "working", waiting: "waiting", needs_you: "needing you", done: "done" };

/**
 * The lines the server writes into a thread for what happened in it (its "event" messages, chat-store.ts), in one
 * place: the timeline reads them back (timeline-core.ts parseEventLine), so a change here is a change there.
 */
export const EVENT_LINE = {
  /** a person wrote in a closed thread */
  reopenedOnWrite: (by: string) => `Opened again: ${by} wrote in it.`,
  /** the chief set a closed thread's state */
  reopenedByChief: (state: ThreadState) => `Opened again by the chief, as ${STATE_WORDS[state]}.`,
  marked: (state: ThreadState) => `The chief marked it ${STATE_WORDS[state]}.`,
  closedAuto: () => "Closed by itself: 30 minutes after its last outcome, with nothing open.",
  closedByChief: (why: string | null) => `Closed by the chief${why ? `: ${why}` : "."}`,
  closedBy: (by: string | null) => `Closed by ${by ?? "an admin"}.`,
  reopenedBy: (by: string) => `Opened again by ${by}.`,
  staff: (name: string, state: WorkerState, note: string | null) => `Staff ${name}: ${state}${note ? ` · ${note}` : ""}.`,
  decisionAsked: (n: number, title: string) => `Decision D-${n} asked: ${title}`,
  /** a thread's project changed (a project's folder name, or "no project"): the person on the page, or "the chief" (`thread project`) */
  projectMoved: (by: string, from: string | null, to: string | null) => `${by} moved this thread from ${from ?? "no project"} to ${to ?? "no project"}.`,
} as const;

// ─── Messages ───────────────────────────────────────────────────────────────

export const MESSAGE_AUTHORS = ["user", "chief", "system"] as const;
export type MessageAuthor = (typeof MESSAGE_AUTHORS)[number];
/** text: said; pointer: the chief's card pointing into a thread; split: a person made a thread of a main-chat message; event: a line of what happened. */
export const MESSAGE_KINDS = ["text", "pointer", "split", "event"] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

/**
 * Where a person's message came from: the page (null), the Claude connector (`claude_connector`: dictated or typed in
 * the Claude app, posted as its owner; migration 0052's `chief_messages.via`), or a voice call in the admin
 * (`voice_call`: spoken by the owner in a call on the Chief of Staff page, read back and confirmed; migration 0053).
 * The page marks each its own way; `chat read` says it after the standing (chat-print.ts VIA_NOTE, VOICE_CALL_NOTE).
 */
export const MESSAGE_VIAS = ["claude_connector", "voice_call"] as const;
export type MessageVia = (typeof MESSAGE_VIAS)[number];
export const viaOf = (v: unknown): MessageVia | null => ((MESSAGE_VIAS as readonly unknown[]).includes(v) ? (v as MessageVia) : null);

/** Where a person's message is: kept, the chief told (the line typed), read by it (the CLI printed it), answered. */
export type MessageDelivery = "sent" | "told" | "read" | "answered";

export function messageDelivery(m: { toldAt: Date | string | null; readAt: Date | string | null; answeredAt: Date | string | null }): MessageDelivery {
  return m.answeredAt ? "answered" : m.readAt ? "read" : m.toldAt ? "told" : "sent";
}

export const DELIVERY_LABEL: Record<MessageDelivery, string> = { sent: "sent", told: "the chief told", read: "read", answered: "answered" };

/** A person's standing on this server as the chief reads it. */
export type Standing = "admin" | "member";

/**
 * An author's standing: an admin when they wrote AND now (the shared password login always is one); a member
 * otherwise, with why when it changed. What the CLI prints in capitals beside each message.
 */
export function standingOf(
  m: { subject: string | null; byAdmin: boolean | null; userId: number | null },
  now: { role: Standing | null; enabled: boolean | null } | null,
): { standing: Standing; note: string | null } {
  if (m.subject === "admin" && m.userId === null) return { standing: "admin", note: null };
  if (!m.byAdmin) return { standing: "member", note: null };
  if (m.userId !== null && (!now || now.enabled === false)) return { standing: "member", note: "an admin when they wrote; no longer a user of this server" };
  if (m.userId !== null && now?.role === "member") return { standing: "member", note: "an admin when they wrote; a member now" };
  return { standing: "admin", note: null };
}

// ─── What the chief is told ─────────────────────────────────────────────────

/** A person's message the chief wasn't told of: its id, its stream (null: the main chat), who wrote it. */
export type ChatPending = { id: number; threadId: number | null; by: string };

/**
 * The one sentence typed into the chief's terminal for messages it wasn't told of: how many, who (names cleaned as
 * step 1's), where (the main chat, threads by number) and the command that reads them. Never a word of a message and
 * never a thread's title: people write both.
 */
export function chatLine(pending: readonly ChatPending[], cli = COS_CLI): string {
  if (!pending.length) throw new Error("nothing to tell");
  const n = new Set(pending.map((p) => p.id)).size;
  const names = [...new Set(pending.map((p) => lineName(p.by)))];
  const who = names.length <= 3 ? names.map((x) => `"${x}"`).join(" and ") : `${names.slice(0, 3).map((x) => `"${x}"`).join(", ")} and others`;
  const main = pending.some((p) => p.threadId === null);
  const threads = [...new Set(pending.filter((p) => p.threadId !== null).map((p) => p.threadId as number))].sort((a, b) => a - b);
  const listed = threads.length <= 6 ? threads.map(threadRef).join(", ") : `${threads.slice(0, 5).map(threadRef).join(", ")} and ${threads.length - 5} more`;
  const where = [main ? "main chat" : "", threads.length ? `${threads.length === 1 ? "thread" : "threads"} ${listed}` : ""].filter(Boolean).join(", ");
  return `Chat: ${n} new ${n === 1 ? "message" : "messages"} from ${who} on the Chief of Staff page (${where}). Read ${n === 1 ? "it" : "them"} with: ${cli} chat unread`;
}

/** The line for one sweep: answered decisions (step 1's sentence), then the chat's; one of them may be empty. */
export function deliveryLine(told: readonly Told[], chat: readonly ChatPending[], cli = COS_CLI): string {
  const parts = [told.length ? answerLine(told, cli) : "", chat.length ? chatLine(chat, cli) : ""].filter(Boolean);
  if (!parts.length) throw new Error("nothing to tell");
  return parts.join(" ");
}

// ─── What the page draws ────────────────────────────────────────────────────

/** "14 min", "1 h 40", "3 days": how long since, short. */
export function elapsed(fromIso: string | Date, now: Date | number = Date.now()): string {
  const m = Math.max(0, Math.round(((typeof now === "number" ? now : now.getTime()) - new Date(fromIso).getTime()) / 60_000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h} h ${m % 60}` : `${h} h`;
  return `${Math.floor(h / 24)} days`;
}

/** A thread's short badge on the rail: its decisions waiting, its workers at work, or how it ended. */
export function threadBadge(t: { view: ThreadView; waitingDecisions: number; liveWorkers: number; lastOutcome: string | null; startedLive: string | null }, now: Date | number = Date.now()): string {
  if (t.view === "waiting") return "waiting";
  if (t.view === "needs_you") return t.waitingDecisions ? String(t.waitingDecisions) : "you";
  if (t.view === "working") return t.liveWorkers ? (t.startedLive ? elapsed(t.startedLive, now) : `${t.liveWorkers}`) : "working";
  return t.lastOutcome ?? t.view;
}

/**
 * A thread card's staff in words: "2 staff running", "1 running · 1 waiting", "1 staff waiting", "no staff at work".
 * `running` absent (an older server's answer): "2 staff at work".
 */
export function staffWords(live: number, running?: number): string {
  if (!live) return "no staff at work";
  if (running === undefined) return `${live} staff at work`;
  if (running >= live) return `${live} staff running`;
  if (running <= 0) return `${live} staff waiting`;
  return `${running} running · ${live - running} waiting`;
}

/** "1 decision waiting", "2 decisions waiting"; "" for none. */
export const waitingWords = (n: number) => (n > 0 ? `${n} ${n === 1 ? "decision" : "decisions"} waiting` : "");

/**
 * The same objects again where nothing in them changed (by their JSON), and the same list when none did: the page's
 * read every 5 s then re-renders only the messages that changed (a pointer card whose thread moved), never the whole
 * chat, and the stream's scroll is left alone.
 */
export function steadyList<T extends { id: number }>(prev: readonly T[] | null | undefined, next: T[]): T[] {
  if (!prev?.length) return next;
  const before = new Map(prev.map((x) => [x.id, x]));
  let same = prev.length === next.length;
  const out = next.map((x, i) => {
    const p = before.get(x.id);
    const keep = p !== undefined && (p === x || JSON.stringify(p) === JSON.stringify(x));
    if (!keep || prev[i] !== p) same = false;
    return keep ? p : x;
  });
  return same ? (prev as T[]) : out;
}
