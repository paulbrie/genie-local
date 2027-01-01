// The Chief of Staff page's chat and threads, the API (chat-api.test.ts): what the chat tab shows, people's messages,
// new threads, closing them. Every signed-in user reads and writes the chat (members too: each message keeps its
// author's name and standing, and the chief reads that standing); only the server's admins close or reopen a thread,
// checked here on every request. Nothing here types anything anywhere: a message is stored, and the sweep (delivery.ts)
// tells the chief by one fixed line. The routes in src/app/api/chief/{chat,threads} give it the app's database,
// session and terminals (./index.ts); the tests their own.

import { NextResponse } from "next/server";

import { cappedText } from "../peers/api";
import { ATTACH_LIMITS, ATTACHMENT_ID_RE, type AttachmentView } from "./attach-core";
import { chiefProblem, decisionView, eventView, type ChiefNow, type ChiefView, type DecisionView, type Viewer } from "./api";
import {
  autoCloseAt,
  CHAT_LIMITS,
  changedSinceSeen,
  CLIENT_KEY_RE,
  keptText,
  messageDelivery,
  projectTag,
  requestTitle,
  threadBadge,
  threadTitleRefusal,
  threadView,
  type MessageAuthor,
  type ProjectChoice,
  type MessageDelivery,
  type MessageKind,
  type MessageVia,
  type ThreadOrigin,
  type ThreadState,
  type ThreadView,
  type WorkerState,
} from "./chat-core";
import { PROJECT_RE } from "./core";
import { ChatError, closeFactsOf, type ChatMessage, type OpenThreadInput, type ThreadFacts, type Worker, type Writer } from "./chat-store";
import { plainLine } from "./light-text";
import { ChiefNotReady, type Decision, type DecisionEvent, type DeliveryState } from "./store";
import { teamView, type TeamSource, type TeamView, type ThreadWorkerIn } from "./team-core";
import { groupTickets, STALE_DAYS, starredActivity, type StarredProject, type TicketProject } from "./tickets-core";
import type { StarredLive, StarredTickets } from "./tickets";
import type { DoingView } from "./doing-core";
import { buildTimeline, type TimelineItem } from "./timeline-core";
import type { VoiceFocusView } from "./voice-follow-core";

export type ChatApiStore = {
  listThreads(): Promise<ThreadFacts[]>;
  threadsByIds(ids: number[]): Promise<ThreadFacts[]>;
  searchThreads(q: string): Promise<ThreadFacts[]>;
  closedSince(days: number): Promise<number>;
  stream(threadId: number | null, opts: { before?: number | null; limit?: number }): Promise<{ messages: ChatMessage[]; hasMore: boolean }>;
  messagesByIds(ids: number[]): Promise<ChatMessage[]>;
  threadsFrom(messageIds: number[]): Promise<{ messageId: number; threadId: number }[]>;
  workersOf(threadId: number): Promise<Worker[]>;
  decisionsOfThread(threadId: number): Promise<number[]>;
  decisions(numbers: number[]): Promise<Decision[]>;
  eventsOf(numbers: number[]): Promise<DecisionEvent[]>;
  seenBy(subject: string): Promise<Map<number, Date>>;
  markSeen(subject: string, threadId: number): Promise<void>;
  mainChangedAt(): Promise<Date | null>;
  sentRecently(subject: string): Promise<number>;
  postUserMessage(input: { threadId: number | null; body: string; clientKey?: string | null; attachments?: readonly string[] }, w: Writer): Promise<{ message: ChatMessage; repeated: boolean; reopened: boolean }>;
  /** the messages' attachments (none before migration 0048) */
  attachmentsOf?(messageIds: number[]): Promise<Map<number, AttachmentView[]>>;
  /** `repeated`: the same first message's client key again, the thread opened the first time */
  openThread(input: OpenThreadInput): Promise<{ thread: ThreadFacts; messages: ChatMessage[]; repeated?: boolean }>;
  closeThread(id: number, how: "admin", byName: string): Promise<boolean>;
  reopenThread(id: number, byName: string): Promise<boolean>;
  untoldCount(): Promise<number>;
  deliveryState(): Promise<DeliveryState>;
  /** close the threads due to close themselves (the page's read does it at most once a minute) */
  closeDue?(): Promise<number[]>;
  /** the threads' workers live or ended lately, for the team */
  teamWorkers(): Promise<ThreadWorkerIn[]>;
  /** this subject's starred projects and their tickets not done */
  starredTickets(subject: string): Promise<StarredTickets>;
  /** the server's projects, to name a thread's project and to choose one (none where unknown) */
  projects?(): Promise<ProjectChoice[]>;
  /** a thread's own lines (what happened in it), oldest first, for its timeline (none where unknown) */
  threadLines?(threadId: number): Promise<{ id: number; at: Date; body: string }[]>;
  /** this subject's starred projects and their tickets in progress, for the rail's list (none where unknown) */
  starredLive?(subject: string): Promise<StarredLive>;
  /** a thread's project set (a folder name) or cleared, as the CLI's `thread project` (chat-store setThreadProject) */
  setProject?(id: number, project: string | null, by?: string): Promise<ThreadFacts>;
  /** the project (folder name) a ticket belongs to, null when none has it */
  ticketProject?(ticket: number): Promise<string | null>;
};

export type ChatApiDeps = {
  store: ChatApiStore;
  who(req: Request): Promise<Viewer | null>;
  chief(): Promise<ChiefNow>;
  /** a message or a thread was written: tell the chief soon (the sweeper, where it runs) */
  posted?: () => void;
  /** the chief's sub-agents (lib/agent-team.ts for its terminal's session), or why they can't be known */
  team(): Promise<TeamSource>;
  /**
   * The admin's terminals open now, by name, and which is the Chief of Staff's (one tmux list of its sessions, never a
   * screen); null when they can't be read: a holder's claim is then "unknown", never stale for it.
   */
  terminals?(): Promise<{ names: string[]; chief: string | null } | null>;
  /**
   * The Claude connector's voice focus (src/lib/mcp/voice.ts): `poll` notes this session's read (in memory, no database
   * write); `focus` is the owner's focus for the owner's own session (null: none now), undefined for anyone else.
   */
  voice?: { poll(subject: string): void; focus(subject: string): Promise<VoiceFocusView | null | undefined> };
  /**
   * What the working threads are doing now, one line each (doing-run.ts `views`: read only, Muse's line kept by the
   * background refresher, else the latest staff line); an admin's read also says the page is open, so the refresher
   * may ask Muse. Absent: no line.
   */
  doing?: (threads: readonly ThreadSummary[], me: Viewer) => Promise<Map<number, DoingView>>;
  now?: () => Date;
};

/** GET /api/chief/team */
export type TeamData = { team: TeamView; now: string };
/**
 * GET /api/chief/tickets. `terminals`: whether the holders' terminals could be read (false: no claim is "lapsed", none
 * stale for it); `staleDays`: the stale rule's days (tickets-core.ts isStale).
 */
export type TicketsData = { starred: number; projects: TicketProject[]; now: string; terminals?: boolean; staleDays?: number };

// ─── What the page gets ─────────────────────────────────────────────────────

/** A thread named elsewhere (a pointer card, a message's threads); `liveWorkers` for the working spinner (workingNow). */
export type ThreadLink = { id: number; title: string; view: ThreadView; liveWorkers: number };

/**
 * A pointer card's thread, a live summary at each read: its state, title and tag, `line` (the rail's), "where it stands"
 * whole as plain text (`stands`; the card shows one line of it), its decisions waiting, its staff running (of
 * `liveWorkers`), and its last change of any kind (`activeAt`). `stands`, `waiting`, `running` and `activeAt` are
 * additive: an older page reads the rest.
 */
export type ThreadCard = ThreadLink & { line: string; badge: string; projectTag: ProjectTagView | null; stands: string | null; waiting: number; running: number; activeAt: string };

/** A thread's project as the page tags it (see projectTag), or null. */
export type ProjectTagView = { slug: string; label: string; known: boolean };

export type MessageView = {
  id: number;
  threadId: number | null;
  author: MessageAuthor;
  kind: MessageKind;
  body: string;
  /** the author's name (people), null for the chief's and the page's own */
  by: string | null;
  /** a person who wasn't an admin when they wrote */
  member: boolean;
  /** posted through the Claude connector (dictated or typed in the Claude app) rather than on this page; additive */
  via?: MessageVia | null;
  mine: boolean;
  at: string;
  /** where a person's message is with the chief */
  delivery: MessageDelivery | null;
  /** a pointer card's thread */
  refThread: ThreadCard | null;
  /** a split's main-chat message */
  ref: { id: number; by: string | null; text: string } | null;
  /** the threads made from it */
  threads: ThreadLink[];
  /** its pictures and videos, in order */
  attachments: AttachmentView[];
};

export type ThreadSummary = {
  id: number;
  title: string;
  view: ThreadView;
  state: ThreadState;
  origin: ThreadOrigin;
  project: string | null;
  /** its tag: the project's name when known, else the stored text neutralised; null without a project */
  projectTag: ProjectTagView | null;
  ticket: number | null;
  /** one line under the title: where it stands, else its project and ticket, else who opened it */
  line: string;
  openerLine?: "google" | "person";
  badge: string;
  waitingDecisions: number;
  openDecisions: number;
  liveWorkers: number;
  activeWorkers?: ThreadFacts["activeWorkers"];
  unanswered: number;
  /** changed since this person looked */
  unread: boolean;
  changedAt: string;
  closedAt: string | null;
  /** a working thread's line, what it is doing now (doing-core.ts DoingView: Muse's, or the latest staff line); additive */
  doing?: DoingView | null;
};

export type WorkerView = { name: string; state: WorkerState; note: string | null; startedAt: string; updatedAt: string; /** the chief's agent it reported (`--agent`), the model it reported (`--model`) */ agentId?: string | null; model?: string | null };

export type ThreadOutcome = { number: number; title: string; outcome: string; text: string; ref: string | null; at: string };

export type ThreadDetail = ThreadSummary & {
  /** the project its ticket belongs to (a ticket keeps its own project when the thread moves); null: none, or not known */
  ticketProject: string | null;
  summary: string | null;
  summaryAt: string | null;
  createdAt: string;
  createdBy: string | null;
  closedHow: "auto" | "admin" | "chief" | null;
  closedBy: string | null;
  /** when it closes itself if nothing changes, or null */
  autoCloseAt: string | null;
  workers: WorkerView[];
  decisions: DecisionView[];
  outcomes: ThreadOutcome[];
  from: MessageView | null;
  /** what happened in it, oldest first (timeline-core.ts): the page shows it in place of the staff ended, the outcomes and where it came from */
  timeline: TimelineItem[];
  messages: MessageView[];
  hasMore: boolean;
};

export type ChatData =
  | {
      ready: true;
      now: string;
      me: { name: string; admin: boolean };
      threads: ThreadSummary[];
      /** the server's projects, for New thread's choice */
      projects: ProjectChoice[];
      /** this person's starred projects with what is live on them, for the rail's filter (absent: not known here) */
      starred?: StarredProject[];
      /**
       * The thread the Claude connector last showed its owner (voice-follow-core.ts): only in the owner's own session's
       * answer (null: none now); absent for anyone else and the shared login. Additive.
       */
      voiceFocus?: VoiceFocusView | null;
      closedThisWeek: number;
      main: { messages: MessageView[]; hasMore: boolean; unread: boolean };
      thread: ThreadDetail | null;
      chief: ChiefView;
      /** people's messages not told to the chief yet, and why not */
      delivery: { waiting: number; error: string | null };
    }
  | { ready: false; now: string; me: { name: string; admin: boolean }; message: string };

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function threadSummary(f: ThreadFacts, seen: Map<number, Date> | null, now: Date, projects: ReadonlyMap<string, string | null> = new Map()): ThreadSummary {
  const view = threadView(f, now.getTime());
  const line = f.summary
    ? plainLine(f.summary.split("\n").find((l) => l.trim()) ?? "", 120)
    : f.ticket
      ? `#${f.ticket}`
      : f.origin === "user" && f.createdByName
        ? `opened by ${f.createdByName}`
        : f.origin === "chief"
          ? "opened by the chief"
          : "";
  return {
    id: f.id,
    title: f.title,
    view,
    state: f.state,
    origin: f.origin,
    project: f.project,
    projectTag: tagOf(f.project, projects),
    ticket: f.ticket,
    line,
    ...(!f.summary && !f.ticket && f.origin === "user" && f.createdByName ? { openerLine: f.createdBySubject?.startsWith("user:") ? "google" : "person" } : {}),
    badge: threadBadge({ view, waitingDecisions: f.waitingDecisions, liveWorkers: f.liveWorkers, lastOutcome: f.lastOutcome, startedLive: iso(f.startedLive) }, now),
    waitingDecisions: f.waitingDecisions,
    openDecisions: f.openDecisions,
    liveWorkers: f.liveWorkers,
    ...(view === "working" && f.liveWorkers && f.activeWorkers ? { activeWorkers: f.activeWorkers } : {}),
    unanswered: f.unanswered,
    unread: seen ? changedSinceSeen(f.lastChangeAt, seen.get(f.id) ?? null, f.closedAt, now) : false,
    changedAt: f.lastChangeAt.toISOString(),
    closedAt: iso(f.closedAt),
  };
}

const tagOf = (project: string | null, known: ReadonlyMap<string, string | null>): ProjectTagView | null => {
  const t = projectTag(project, known);
  return t && project ? { slug: project, ...t } : null;
};

const link = (f: ThreadFacts): ThreadLink => ({
  id: f.id,
  title: f.title,
  view: threadView(f),
  liveWorkers: f.liveWorkers,
});

/** A pointer card's thread as it stands now (ThreadCard). */
export function threadCard(f: ThreadFacts, now: Date, names: ReadonlyMap<string, string | null> = new Map()): ThreadCard {
  const s = threadSummary(f, null, now, names);
  return {
    ...link(f),
    line: s.line,
    badge: s.badge,
    projectTag: s.projectTag,
    stands: f.summary ? plainLine(f.summary, CHAT_LIMITS.summary) || null : null,
    waiting: f.waitingDecisions,
    running: f.runningWorkers ?? f.liveWorkers,
    activeAt: f.lastChangeAt.toISOString(),
  };
}

/** Messages as the page shows them, with the threads they point to or were made into, and the messages splits name. */
async function messageViews(store: ChatApiStore, list: ChatMessage[], me: Viewer, now: Date): Promise<MessageView[]> {
  const names = await projectNames(store);
  const from = await store.threadsFrom(list.filter((m) => m.threadId === null).map((m) => m.id));
  const refMessages = await store.messagesByIds([...new Set(list.filter((m) => m.kind === "split" && m.refMessageId).map((m) => m.refMessageId!))]);
  const threadIds = [...new Set([...from.map((f) => f.threadId), ...list.filter((m) => m.refThreadId).map((m) => m.refThreadId!)])];
  const threads = new Map((await store.threadsByIds(threadIds)).map((t) => [t.id, t]));
  const refs = new Map(refMessages.map((m) => [m.id, m]));
  const attachments = (await store.attachmentsOf?.(list.filter((m) => m.kind === "text").map((m) => m.id))) ?? new Map<number, AttachmentView[]>();
  return list.map((m) => {
    const rt = m.kind === "pointer" && m.refThreadId ? threads.get(m.refThreadId) : undefined;
    const ref = m.kind === "split" && m.refMessageId ? refs.get(m.refMessageId) : undefined;
    return {
      id: m.id,
      threadId: m.threadId,
      author: m.author,
      kind: m.kind,
      body: m.body,
      by: m.author === "user" ? m.byName : null,
      member: m.author === "user" && m.byAdmin === false,
      via: m.author === "user" ? (m.via ?? null) : null,
      mine: m.author === "user" && m.bySubject === me.subject,
      at: m.createdAt.toISOString(),
      delivery: m.author === "user" && (m.kind === "text" || m.kind === "split") ? messageDelivery(m) : null,
      refThread: rt ? threadCard(rt, now, names) : null,
      ref: ref ? { id: ref.id, by: ref.author === "user" ? ref.byName : ref.author === "chief" ? "the chief" : null, text: plainLine(ref.body, 400) } : null,
      threads: from.filter((f) => f.messageId === m.id && threads.has(f.threadId)).map((f) => link(threads.get(f.threadId)!)),
      attachments: attachments.get(m.id) ?? [],
    };
  });
}

/** The server's projects by folder name (empty where the store doesn't know them). */
async function projectNames(store: ChatApiStore): Promise<Map<string, string | null>> {
  const list = (await store.projects?.().catch(() => [])) ?? [];
  return new Map(list.map((p) => [p.slug, p.name]));
}

// ─── Requests' JSON ─────────────────────────────────────────────────────────

async function jsonOf(req: Request): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; res: NextResponse }> {
  const text = await cappedText(req, CHAT_LIMITS.requestBytes);
  if (text === null) return { ok: false, res: fail(413, "Too much at once.") };
  try {
    const body = JSON.parse(text) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, res: fail(400, "Send a JSON object.") };
    return { ok: true, body: body as Record<string, unknown> };
  } catch {
    return { ok: false, res: fail(400, "Send JSON.") };
  }
}

/** A thread's number as the page sends it: null (the main chat), or a positive integer; undefined when it's neither. */
const threadParam = (v: unknown): number | null | undefined => (v === null || v === undefined || v === 0 || v === "main" || v === "" ? null : typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : typeof v === "string" && /^\d{1,9}$/.test(v) && Number(v) > 0 ? Number(v) : undefined);

/** A person's message as posted, checked: its text, its stream, its attachments (their uploads' ids, 10 at most). */
export function parsePost(b: Record<string, unknown>): { ok: true; threadId: number | null; body: string; clientKey: string | null; attachments: string[] } | { ok: false; message: string } {
  const threadId = threadParam(b.thread);
  if (threadId === undefined) return { ok: false, message: '"thread" is a thread\'s number, or null for the main chat.' };
  if (typeof b.body !== "string") return { ok: false, message: '"body" is the message.' };
  const raw = b.attachments ?? [];
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string" || !ATTACHMENT_ID_RE.test(x))) return { ok: false, message: '"attachments" are the ids of your uploads.' };
  const attachments = [...new Set(raw as string[])];
  if (attachments.length > ATTACH_LIMITS.perMessage) return { ok: false, message: `A message has ${ATTACH_LIMITS.perMessage} attachments at most.` };
  const body = keptText(b.body);
  if (!body && !attachments.length) return { ok: false, message: "The message is empty." };
  if (body.length > CHAT_LIMITS.body) return { ok: false, message: `A message is ${CHAT_LIMITS.body} characters at most (this is ${body.length}).` };
  const clientKey = b.clientKey === undefined || b.clientKey === null ? null : typeof b.clientKey === "string" && CLIENT_KEY_RE.test(b.clientKey) ? b.clientKey : undefined;
  if (clientKey === undefined) return { ok: false, message: '"clientKey": 8 to 64 letters, digits, - or _.' };
  return { ok: true, threadId, body, clientKey, attachments };
}

/** A new thread as asked for on the page, checked (parseNewThread). */
export type NewThreadAsked = {
  title: string;
  body: string | null;
  fromMessage: number | null;
  note: string | null;
  project: string | null;
  /** the first message's uploads (their ids), the rail's New request box's */
  attachments: string[];
  clientKey: string | null;
};

/**
 * A new thread as asked for on the page: a first message (the rail's New request box: its title made from it,
 * requestTitle, when none is given; its attachments; a client key, so a retry is the thread opened the first time) or
 * a main-chat message to make it from (Split into a thread: a title given).
 */
export function parseNewThread(b: Record<string, unknown>): ({ ok: true } & NewThreadAsked) | { ok: false; message: string } {
  if (b.title !== undefined && b.title !== null && typeof b.title !== "string") return { ok: false, message: '"title" is the thread\'s title.' };
  const body = typeof b.body === "string" ? keptText(b.body) || null : null;
  if (body && body.length > CHAT_LIMITS.body) return { ok: false, message: `A message is ${CHAT_LIMITS.body} characters at most.` };
  const given = typeof b.title === "string" ? keptText(b.title).replace(/\s+/g, " ") : "";
  if (!given && !body) return { ok: false, message: b.fromMessage ? '"title" is the thread\'s title.' : "Say what the thread is about: its first message." };
  const title = given || requestTitle(body ?? "");
  const refused = threadTitleRefusal(title);
  if (refused) return { ok: false, message: `${refused[0].toUpperCase()}${refused.slice(1)}.` };
  const fromMessage = b.fromMessage === undefined || b.fromMessage === null ? null : typeof b.fromMessage === "number" && Number.isSafeInteger(b.fromMessage) && b.fromMessage > 0 ? b.fromMessage : -1;
  if (fromMessage === -1) return { ok: false, message: '"fromMessage" is a main-chat message\'s number.' };
  const note = typeof b.note === "string" ? keptText(b.note) || null : null;
  if (note && note.length > CHAT_LIMITS.splitNote) return { ok: false, message: `A note is ${CHAT_LIMITS.splitNote} characters at most.` };
  if (!body && !fromMessage) return { ok: false, message: "Say what the thread is about: its first message." };
  const project = b.project === undefined || b.project === null || b.project === "" ? null : typeof b.project === "string" && PROJECT_RE.test(b.project) ? b.project : undefined;
  if (project === undefined) return { ok: false, message: '"project" is a project\'s folder name.' };
  const raw = b.attachments ?? [];
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string" || !ATTACHMENT_ID_RE.test(x))) return { ok: false, message: '"attachments" are the ids of your uploads.' };
  const attachments = [...new Set(raw as string[])];
  if (attachments.length > ATTACH_LIMITS.perMessage) return { ok: false, message: `A message has ${ATTACH_LIMITS.perMessage} attachments at most.` };
  if (attachments.length && !body) return { ok: false, message: "Attachments go with the thread's first message: say what it is about." };
  const clientKey = b.clientKey === undefined || b.clientKey === null ? null : typeof b.clientKey === "string" && CLIENT_KEY_RE.test(b.clientKey) ? b.clientKey : undefined;
  if (clientKey === undefined) return { ok: false, message: '"clientKey": 8 to 64 letters, digits, - or _.' };
  return { ok: true, title, body, fromMessage, note, project, attachments, clientKey };
}

// ─── The handlers ───────────────────────────────────────────────────────────

const NO_STORE = { "cache-control": "no-store" };
const json = (status: number, body: unknown) => NextResponse.json(body, { status, headers: NO_STORE });
const fail = (status: number, message: string) => json(status, { error: message });

export const NOT_ADMIN_CLOSE = "Only this server's admins close or reopen a thread. You can write in it; the chief closes it when the work is done.";
export const NOT_ADMIN_PROJECT = "Only this server's admins set a thread's project. You can say which in the thread; the chief sets it.";

/** A store's refusal or "not ready" in words; anything else is thrown on. */
function refusal(e: unknown): NextResponse {
  if (e instanceof ChatError) return fail(e.status, e.message);
  if (e instanceof ChiefNotReady) return fail(503, e.message);
  throw e;
}

export function chatApi(d: ChatApiDeps) {
  const now = () => d.now?.() ?? new Date();
  let closedAt = 0;

  /** Close what's due at most once a minute, on a read (the sweep does it too, where it runs). */
  const closeDue = async () => {
    if (!d.store.closeDue || Date.now() - closedAt < 60_000) return;
    closedAt = Date.now();
    await d.store.closeDue().catch(() => []);
  };

  const detail = async (id: number, me: Viewer, seen: Map<number, Date>, t: Date, names: Map<string, string | null>): Promise<ThreadDetail | null> => {
    const [f] = await d.store.threadsByIds([id]);
    if (!f) return null;
    const [stream, workers, numbers, lines] = await Promise.all([
      d.store.stream(id, {}),
      d.store.workersOf(id),
      d.store.decisionsOfThread(id),
      d.store.threadLines ? d.store.threadLines(id).catch(() => []) : Promise.resolve([]),
    ]);
    const [decisions, events, fromList] = await Promise.all([d.store.decisions(numbers), d.store.eventsOf(numbers), f.fromMessageId ? d.store.messagesByIds([f.fromMessageId]) : Promise.resolve([])]);
    const views = await messageViews(d.store, [...fromList, ...stream.messages], me, t);
    const from = f.fromMessageId ? (views.find((v) => v.id === f.fromMessageId) ?? null) : null;
    const titles = new Map(decisions.map((x) => [x.number, x.title]));
    const auto = autoCloseAt(closeFactsOf(f));
    const decisionViews = decisions.map((x) => decisionView(x, events, t));
    const workerViews = workers.map((w) => ({ name: w.name, state: w.state, note: w.note, agentId: w.agentId, model: w.model, startedAt: w.startedAt.toISOString(), updatedAt: w.updatedAt.toISOString() }));
    const timeline = buildTimeline({
      thread: { createdAt: f.createdAt.toISOString(), origin: f.origin, createdBy: f.createdByName, summaryAt: iso(f.summaryAt), closedAt: iso(f.closedAt), closedHow: f.closedHow, closedBy: f.closedByName },
      from: from ? { id: from.id, by: from.by, author: from.author, text: from.body } : null,
      lines: lines.map((l) => ({ id: l.id, at: l.at.toISOString(), body: l.body })),
      workers: workerViews,
      decisions: decisionViews.map((x) => ({ number: x.number, title: x.title, askedAt: x.askedAt, answer: x.answer ? { option: x.answer.option, by: x.answer.by, at: x.answer.at, comment: x.answer.comment } : null })),
      events: events.map((e) => ({ ...eventView(e), number: e.number })),
    });
    const ticketProject = f.ticket && d.store.ticketProject ? await d.store.ticketProject(f.ticket).catch(() => null) : null;
    return {
      ...threadSummary(f, seen, t, names),
      ticketProject,
      summary: f.summary,
      summaryAt: iso(f.summaryAt),
      createdAt: f.createdAt.toISOString(),
      createdBy: f.origin === "chief" ? "the chief" : f.createdByName,
      closedHow: f.closedHow,
      closedBy: f.closedByName,
      autoCloseAt: iso(auto),
      workers: workerViews,
      decisions: decisionViews,
      outcomes: events
        .filter((e) => e.type === "outcome")
        .map((e) => ({ number: e.number, title: titles.get(e.number) ?? "", outcome: e.outcome ?? "note", text: e.body ?? "", ref: e.ref, at: e.createdAt.toISOString() })),
      from,
      timeline,
      messages: views.filter((v) => !(f.fromMessageId && v.id === f.fromMessageId && v.threadId === null)),
      hasMore: stream.hasMore,
    };
  };

  /**
   * This person's starred projects with what is live on them (tickets-core.ts starredActivity), or undefined where the
   * store can't say. The terminals are asked (one tmux list, kept 10 s) only when a ticket in progress is held without a
   * lease running.
   */
  const starredOf = async (subject: string, threads: readonly ThreadSummary[], t: Date): Promise<StarredProject[] | undefined> => {
    if (!d.store.starredLive) return undefined;
    const s = await d.store.starredLive(subject).catch(() => null);
    if (!s) return undefined;
    const held = s.inProgress.some((r) => r.assignee && !(r.claimedUntil && r.claimedUntil.getTime() > t.getTime()));
    const terms = held && d.terminals ? await d.terminals().catch(() => null) : null;
    const stars = s.projects.map((p) => ({ slug: p.slug, label: projectTag(p.slug, new Map([[p.slug, p.name]]))?.label || p.slug }));
    return starredActivity(stars, threads, s.inProgress, terms ? new Set(terms.names) : null, t);
  };

  return {
    /** GET ?thread=<n>: the rail, the main chat's latest, the thread open (if any), the chief's state. */
    async page(req: Request): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      const t = now();
      const meView = { name: me.name, admin: me.admin };
      const threadId = threadParam(new URL(req.url).searchParams.get("thread"));
      d.voice?.poll(me.subject);
      try {
        await closeDue();
        const projects = (await d.store.projects?.().catch(() => [])) ?? [];
        const names = new Map(projects.map((p) => [p.slug, p.name] as const));
        const [threads, seen, main, mainAt, closedThisWeek, waiting, delivery, chief] = await Promise.all([
          d.store.listThreads(),
          d.store.seenBy(me.subject),
          d.store.stream(null, {}),
          d.store.mainChangedAt(),
          d.store.closedSince(7),
          d.store.untoldCount(),
          d.store.deliveryState(),
          d.chief().catch(() => ({ name: null, status: null })),
        ]);
        const plain = threads.map((f) => threadSummary(f, seen, t, names));
        // (the working threads' lines: read, never asked for here; a failure leaves them out)
        const doing = d.doing ? await d.doing(plain, me).catch(() => null) : null;
        const withDoing = <T extends ThreadSummary>(s: T): T => (doing?.has(s.id) ? { ...s, doing: doing.get(s.id) } : s);
        const summaries = plain.map(withDoing);
        const starred = await starredOf(me.subject, summaries, t);
        const voiceFocus = d.voice ? await d.voice.focus(me.subject).catch(() => undefined) : undefined;
        const body: ChatData = {
          ready: true,
          now: t.toISOString(),
          me: meView,
          threads: summaries,
          projects,
          ...(starred ? { starred } : {}),
          ...(voiceFocus !== undefined ? { voiceFocus } : {}),
          closedThisWeek,
          main: {
            messages: await messageViews(d.store, main.messages, me, t),
            hasMore: main.hasMore,
            unread: !!mainAt && changedSinceSeen(mainAt, seen.get(0) ?? null, null, t),
          },
          thread: threadId ? await detail(threadId, me, seen, t, names).then((x) => (x ? withDoing(x) : null)) : null,
          chief: { ...chief, problem: chiefProblem(chief, delivery) },
          delivery: { waiting, error: delivery.error },
        };
        return json(200, body);
      } catch (e) {
        if (e instanceof ChiefNotReady) return json(200, { ready: false, now: t.toISOString(), me: meView, message: e.message } satisfies ChatData);
        throw e;
      }
    },

    /** GET ?thread=<n>|main&before=<id>: an earlier page of a stream. */
    async older(req: Request): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      const q = new URL(req.url).searchParams;
      const threadId = threadParam(q.get("thread"));
      const before = Number(q.get("before"));
      if (threadId === undefined || !Number.isSafeInteger(before) || before <= 0) return fail(400, "?thread=<n>|main&before=<message id>");
      try {
        const s = await d.store.stream(threadId, { before });
        return json(200, { messages: await messageViews(d.store, s.messages, me, now()), hasMore: s.hasMore });
      } catch (e) {
        return refusal(e);
      }
    },

    /** POST {thread, body, clientKey}: a person's message, kept; the chief is told by the sweep's line. */
    async post(req: Request): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      const j = await jsonOf(req);
      if (!j.ok) return j.res;
      const p = parsePost(j.body);
      if (!p.ok) return fail(400, p.message);
      try {
        if ((await d.store.sentRecently(me.subject)) >= CHAT_LIMITS.perWindow) return fail(429, `${CHAT_LIMITS.perWindow} messages in ${CHAT_LIMITS.windowMs / 60_000} minutes is the most: wait a little.`);
        const r = await d.store.postUserMessage({ threadId: p.threadId, body: p.body, clientKey: p.clientKey, attachments: p.attachments }, me);
        if (!r.repeated) d.posted?.();
        const [view] = await messageViews(d.store, [r.message], me, now());
        return json(r.repeated ? 200 : 201, { message: view, reopened: r.reopened });
      } catch (e) {
        return refusal(e);
      }
    },

    /** POST {thread}: this person looked at it now (0 or null: the main chat). */
    async seen(req: Request): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      const j = await jsonOf(req);
      if (!j.ok) return j.res;
      const threadId = threadParam(j.body.thread);
      if (threadId === undefined) return fail(400, '"thread": a thread\'s number, or null for the main chat.');
      try {
        await d.store.markSeen(me.subject, threadId ?? 0);
        return json(200, { ok: true });
      } catch (e) {
        return refusal(e);
      }
    },

    /** GET ?q=: threads by their titles' words (and "where it stands"), closed ones too. */
    async search(req: Request): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      const q = (new URL(req.url).searchParams.get("q") ?? "").slice(0, 200);
      try {
        const [found, seen] = await Promise.all([d.store.searchThreads(q), d.store.seenBy(me.subject)]);
        const t = now();
        const names = await projectNames(d.store);
        return json(200, { threads: found.map((f) => threadSummary(f, seen, t, names)) });
      } catch (e) {
        return refusal(e);
      }
    },

    /**
     * POST {title?, body?, fromMessage?, note?, project?, attachments?, clientKey?}: a thread opened on the page (anyone:
     * the rail's New request box, its title made from the request; Split into a thread), told to the chief by the line
     * as any person's message is. The same client key again is the thread opened the first time (200, nothing new).
     */
    async create(req: Request): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      const j = await jsonOf(req);
      if (!j.ok) return j.res;
      const p = parseNewThread(j.body);
      if (!p.ok) return fail(400, p.message);
      try {
        if ((await d.store.sentRecently(me.subject)) >= CHAT_LIMITS.perWindow) return fail(429, `${CHAT_LIMITS.perWindow} messages in ${CHAT_LIMITS.windowMs / 60_000} minutes is the most: wait a little.`);
        const r = await d.store.openThread({
          title: p.title,
          origin: "user",
          fromMessageId: p.fromMessage,
          firstBody: p.body,
          note: p.note,
          project: p.project,
          by: me,
          ...(p.attachments.length ? { firstAttachments: p.attachments } : {}),
          ...(p.clientKey ? { firstClientKey: p.clientKey } : {}),
        });
        if (r.repeated) return json(200, { thread: threadSummary(r.thread, null, now(), await projectNames(d.store)), repeated: true });
        d.posted?.();
        return json(201, { thread: threadSummary(r.thread, null, now(), await projectNames(d.store)) });
      } catch (e) {
        return refusal(e);
      }
    },

    /**
     * GET: "N staff · M advisors active" and who they are: the chief's sub-agents (never its screen) and the workers
     * its threads report, one entry each. The chief's agents unknown (no chief, its session not found): counts null.
     */
    async team(req: Request): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      const t = now();
      const [source, workers] = await Promise.all([
        d.team().catch((): TeamSource => ({ known: false, why: "The chief's agents couldn't be read." })),
        d.store.teamWorkers().catch((e) => {
          if (e instanceof ChiefNotReady) return [];
          throw e;
        }),
      ]);
      return json(200, { team: teamView(source, workers, t), now: t.toISOString() } satisfies TeamData);
    },

    /**
     * GET: the tickets not done of the projects this person starred (theirs only), grouped, with which are stale; a
     * starred project with nothing open still listed (at the end). Read only. The holders' terminals are read only when
     * something is in progress or held.
     */
    async tickets(req: Request): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      const t = now();
      const s = await d.store.starredTickets(me.subject);
      const held = s.rows.some((r) => r.assignee || r.status === "in_progress");
      const terms = held && d.terminals ? await d.terminals().catch(() => null) : null;
      const projects = groupTickets(s.rows, s.links, t, { live: terms ? new Set(terms.names) : null, chief: terms?.chief ?? null, starred: s.projects });
      return json(200, { starred: s.projects.length, projects, now: t.toISOString(), terminals: !!terms, staleDays: STALE_DAYS } satisfies TicketsData);
    },

    /**
     * PATCH {action: close|reopen} or {action: "project", project: <folder name>|null} (the project panel's Set project,
     * what the CLI's `thread project` does): an admin's only (403 otherwise, nothing changed).
     */
    async patch(req: Request, idText: string): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      const j0 = me.admin ? null : await jsonOf(req);
      if (!me.admin) return fail(403, j0?.ok && (j0.body.action === "project" || j0.body.action === "project-check") ? NOT_ADMIN_PROJECT : NOT_ADMIN_CLOSE);
      const id = threadParam(idText);
      if (!id) return fail(404, "No such thread.");
      const j = await jsonOf(req);
      if (!j.ok) return j.res;
      const action = j.body.action;
      if (action === "project" || action === "project-check") {
        const project = j.body.project ?? null;
        if (project !== null && (typeof project !== "string" || !PROJECT_RE.test(project))) return fail(400, '"project": a project\'s folder name, or null for none.');
        if (!d.store.setProject) return fail(503, "Setting a thread's project isn't ready on this server.");
        try {
          const [before] = await d.store.threadsByIds([id]);
          if (!before) return fail(404, `There's no thread T-${id}.`);
          const names = await projectNames(d.store);
          // (a project of this server, not archived; one the thread has already may stay, as a tag the chief set may be cleared)
          if (project !== null && !names.has(project) && project !== before.project) return fail(400, `"${project}" isn't a project on this server.`);
          // the ticket stays with its own project: said before the move is confirmed (project-check changes nothing)
          const own = before.ticket && d.store.ticketProject ? await d.store.ticketProject(before.ticket).catch(() => null) : null;
          if (action === "project-check") return json(200, { changed: false, from: before.project, ticket: before.ticket ? { number: before.ticket, project: own ?? before.project, stays: !!(own ?? before.project) && (own ?? before.project) !== project } : null });
          const was = before.project ?? null;
          const f = await d.store.setProject(id, project, me.name);
          return json(200, { changed: was !== project, from: was, thread: threadSummary(f, null, now(), names) });
        } catch (e) {
          return refusal(e);
        }
      }
      if (action !== "close" && action !== "reopen") return fail(400, '"action": close, reopen or project.');
      try {
        const changed = action === "close" ? await d.store.closeThread(id, "admin", me.name) : await d.store.reopenThread(id, me.name);
        const [f] = await d.store.threadsByIds([id]);
        return json(200, { changed, thread: f ? threadSummary(f, null, now()) : null });
      } catch (e) {
        return refusal(e);
      }
    },
  };
}

export type ChatApi = ReturnType<typeof chatApi>;
