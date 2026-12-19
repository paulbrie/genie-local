// The Claude connector's thread tools (step 2): read a thread, reply in it, open a task, as the connector's owner. The
// reading and writing go through the Chief of Staff page's own store (ConnectorChat: index.ts binds chat-store.ts and
// this folder's store.ts to the app's database; api.test.ts gives one in memory): a reply is a message of the owner's
// as the page posts it (their name, user id, session subject, admin re-checked now, the same limits), marked as sent
// through the connector, and the chief is told by the page's one fixed line; nothing is typed anywhere, no decision is
// ever answered here. A task is a thread with the Chief of Staff (the design's option B) that starts nothing by
// itself. The voice focus: each of them, and show_thread, makes the thread it acts on the owner's "voice focus" (voice-focus.ts),
// which the owner's Chief of Staff page opens while they talk. The projects closed to voice (threads-core.ts
// closedProjects): a thread of one is given by number and state only, never written to. A voice call in the admin
// (src/lib/voice) calls these same functions with its own caller (`via` voice_call), its own bounds, and `hold` for the
// first of a write's two steps: everything checked, nothing posted, the read-back answered. See AGENTS.md "The Claude
// connector" and "The voice call in the admin".

import { CHAT_LIMITS, keptText, messageRef, projectTag, threadRef, threadView, type MessageVia } from "../chief/chat-core";
import type { ChatMessage, ThreadFacts, Writer } from "../chief/chat-store";
import { canWrite } from "./core";
import { closedReplySpoken, SPOKEN_ERRORS, type ChiefState, type Speaker } from "./spoken-core";
import { McpNotReady } from "./store";
import { awaitingOwner, callKeys, closedProjects, DEFAULT_CLOSED_PROJECTS, messageText, parseThreadArg, resolveProject, shortTitle, taskTitle, type AwaitingFacts, type ClosedProjects } from "./threads-core";
import { closedThreadOutput, confirmOutput, createTaskOutput, projectChoiceOutput, readThreadOutput, replyOutput, showOutput, type ThreadMessageOut, type WriteOutput } from "./tools-core";

/** The owner's latest message and the chief's latest text message in a stream (the awaiting rule's facts). */
export type LastWords = Pick<AwaitingFacts, "ownerLast" | "chiefLast">;

/** What the thread tools read and write (index.ts: the app's database; the tests: memory). */
export type ConnectorChat = {
  /** migration 0052 ran (chief_messages.via and mcp_tasks): the writes need it */
  ready(): Promise<boolean>;
  /** a user of Settings → Users by email, as they stand now */
  user(email: string): Promise<{ id: number; name: string; enabled: boolean; role: "admin" | "member" } | null>;
  thread(id: number): Promise<ThreadFacts | null>;
  /** a stream's latest `limit` messages, oldest first (the page's own lines among them) */
  stream(threadId: number | null, limit: number): Promise<{ messages: ChatMessage[]; hasMore: boolean }>;
  /** the messages' attachments: label and kind */
  attachments(messageIds: number[]): Promise<Map<number, { label: string; kind: string }[]>>;
  /** a thread's decisions waiting for an answer (open, not put off), by number */
  waitingDecisions(threadId: number): Promise<{ number: number; title: string }[]>;
  lastWords(threadId: number | null, subject: string): Promise<LastWords>;
  /** this person's messages in the chat's window (CHAT_LIMITS) */
  sentRecently(subject: string): Promise<number>;
  /** this person's message kept under one of these client keys */
  byClientKeys(subject: string, keys: string[]): Promise<ChatMessage | null>;
  post(input: { threadId: number | null; body: string; clientKey: string | null; via: MessageVia }, w: Writer): Promise<{ message: ChatMessage; repeated: boolean; reopened: boolean }>;
  /** a thread with its first message and its mcp_tasks row, in one transaction; the same key again is the same thread */
  openTask(input: { title: string; project: string; body: string; clientKey: string | null; via: MessageVia; tokenId: number | null; family: string }, w: Writer): Promise<{ thread: ThreadFacts; repeated: boolean }>;
  projects(): Promise<{ slug: string; name: string | null }[]>;
  /** the chief's terminal now (for "it will read it soon") */
  chief(): Promise<ChiefState>;
  /** something was posted: tell the chief soon (the sweeper, where it runs) */
  posted(): void;
};

/**
 * Who calls (tools.ts's Caller): the owner's email, the token's family and scopes, the JSON-RPC id; a voice call: no
 * token, its call as the family (`vc-<id>`), the tool call's id, `via` voice_call.
 */
export type ThreadCaller = { tokenId: number | null; email: string; family: string; scopes: readonly string[]; rpcId: string | null; via?: MessageVia };

/**
 * The owner's page following (the voice focus, voice-focus.ts): this thread (null: the main chat) becomes the owner's focus;
 * `pageOpen`: a page of theirs read the chat in the last 20 s.
 */
export type ShowPort = (thread: number | null) => { id: string; at: Date; expiresAt: Date; pageOpen: boolean; pageSeenAt: Date | null };

/**
 * A voice call's own bounds on a write (src/lib/voice), on top of the page's: fewer characters, and its own count of
 * writes in a window, each refused in its own words.
 */
export type WriteBounds = { maxText: number; tooLong: string; writesLeft(): Promise<boolean>; tooMany: string };

/**
 * `closed`: the projects closed to voice (absent: the default list); `hold`: a write stops before posting and answers
 * its read-back (`needs_confirm`); `bounds`: a voice call's.
 */
export type ThreadCtx = { chat: ConnectorChat; caller: ThreadCaller; chiefPage: string | null; now: Date; show?: ShowPort; closed?: ClosedProjects; hold?: boolean; bounds?: WriteBounds };

/** A tool's answer with its audit outcome; `isError` for what didn't happen. */
export type ToolAnswer = WriteOutput & { outcome: "ok" | "refused" | "not_found" | "needs_input" | "limited" | "needs_confirm" | "closed_project"; isError?: boolean };

const VIA: MessageVia = "claude_connector";
const viaOf = (ctx: ThreadCtx): MessageVia => ctx.caller.via ?? VIA;
const DEFAULT_CLOSED = closedProjects(DEFAULT_CLOSED_PROJECTS);
const closedOf = (ctx: ThreadCtx) => ctx.closed ?? DEFAULT_CLOSED;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 30;

const refused = (spoken: string, outcome: ToolAnswer["outcome"] = "refused"): ToolAnswer => ({ spoken, outcome, isError: true });
const notFound = (id: number): ToolAnswer => ({ spoken: `Je ne trouve pas le fil ${threadRef(id)}.`, outcome: "not_found", isError: true });
const linkTo = (page: string | null, threadId: number | null) => (page ? (threadId === null ? page : `${page}?thread=${threadId}`) : null);
const subjectOf = (email: string) => `user:${email}`;

/** A message's author as the tools say it: the chief, the owner (this connector's), or another person. */
function speakerOf(m: ChatMessage, owner: string): Speaker {
  if (m.author === "chief") return { kind: "chief" };
  if (m.bySubject === owner) return { kind: "owner" };
  return { kind: "person", name: m.byName, member: m.byAdmin === false };
}

/** read_thread: a thread (or the main chat), its latest messages, where it stands, and whether it waits for the owner. */
export async function readThread(ctx: ThreadCtx, args: { thread: unknown; limit?: number }): Promise<ToolAnswer> {
  const arg = parseThreadArg(args.thread);
  if (!arg) return refused(SPOKEN_ERRORS.badThread);
  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(args.limit ?? DEFAULT_LIMIT)));
  const owner = subjectOf(ctx.caller.email);
  const threadId = arg.kind === "thread" ? arg.id : null;
  const facts = threadId === null ? null : await ctx.chat.thread(threadId);
  if (threadId !== null && !facts) return notFound(threadId);
  if (facts && closedOf(ctx).has(facts.project)) return closedRead(ctx, facts, owner);
  const [stream, words, decisions, projects] = await Promise.all([
    // (the page's own lines are left out: more asked, so `limit` messages remain)
    ctx.chat.stream(threadId, limit + 50),
    ctx.chat.lastWords(threadId, owner),
    threadId === null ? Promise.resolve([]) : ctx.chat.waitingDecisions(threadId),
    facts?.project ? ctx.chat.projects().catch(() => []) : Promise.resolve([]),
  ]);
  const said = stream.messages.filter((m) => m.kind !== "event");
  const shown = said.slice(-limit);
  const files = await ctx.chat.attachments(shown.filter((m) => m.kind === "text").map((m) => m.id));
  const messages: ThreadMessageOut[] = shown.map((m) => {
    const sp = speakerOf(m, owner);
    const text =
      m.kind === "pointer"
        ? `Opened thread ${m.refThreadId ? threadRef(m.refThreadId) : "(gone)"}.`
        : m.kind === "split"
          ? `Made this thread from ${m.refMessageId ? messageRef(m.refMessageId) : "a message"} in the main chat${m.body ? `: ${messageText(m.body)}` : "."}`
          : messageText(m.body);
    return {
      id: messageRef(m.id),
      kind: m.kind === "pointer" || m.kind === "split" ? m.kind : "text",
      from: sp.kind,
      name: m.author === "chief" ? "Chief of Staff" : (m.byName ?? "someone"),
      member: sp.kind === "person" && sp.member,
      via: m.author === "user" ? (m.via ?? null) : null,
      at: m.createdAt.toISOString(),
      text,
      attachments: (files.get(m.id) ?? []).map((a) => ({ label: a.label.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 100), kind: a.kind })),
      ...(m.kind === "pointer" && m.refThreadId ? { thread: threadRef(m.refThreadId) } : {}),
    };
  });
  const lastSaid = [...said].reverse().find((m) => m.kind === "text" || m.kind === "split");
  const awaiting = awaitingOwner({
    closed: !!facts?.closedAt,
    waitingDecisions: facts?.waitingDecisions ?? 0,
    state: facts?.state ?? null,
    stateAt: facts?.stateAt ?? null,
    ownerLast: words.ownerLast,
    chiefLast: words.chiefLast,
  });
  const names = new Map(projects.map((p) => [p.slug, p.name] as const));
  const tag = facts?.project ? projectTag(facts.project, names) : null;
  // (the voice focus: the thread read is shown on the owner's page too)
  const focus = ctx.show?.(threadId) ?? null;
  const out = readThreadOutput({
    ref: threadId === null ? null : threadRef(threadId),
    title: facts?.title ?? null,
    shortTitle: facts ? shortTitle(facts.title) : null,
    project: facts?.project && tag ? { slug: facts.project, name: tag.label } : null,
    view: facts ? threadView(facts) : null,
    whereItStands: facts?.summary ? messageText(facts.summary) : null,
    awaitingOwner: awaiting,
    decisions,
    messages,
    more: stream.hasMore || said.length > limit,
    last: lastSaid ? { speaker: speakerOf(lastSaid, owner), at: lastSaid.createdAt, text: lastSaid.body, attachments: files.get(lastSaid.id)?.length ?? 0 } : null,
    link: linkTo(ctx.chiefPage, threadId),
    now: ctx.now,
    shownOnPage: !!focus?.pageOpen,
  });
  return { ...out, outcome: "ok" };
}

/**
 * read_thread on a thread of a closed project: its number, its state and whether it waits for the owner; shown on the
 * owner's page (where it is read), nothing of its words, title or decisions said or given.
 */
async function closedRead(ctx: ThreadCtx, facts: ThreadFacts, owner: string): Promise<ToolAnswer> {
  const words = await ctx.chat.lastWords(facts.id, owner);
  const awaiting = awaitingOwner({ closed: !!facts.closedAt, waitingDecisions: facts.waitingDecisions, state: facts.state, stateAt: facts.stateAt, ownerLast: words.ownerLast, chiefLast: words.chiefLast });
  const focus = ctx.show?.(facts.id) ?? null;
  return { ...closedThreadOutput({ ref: threadRef(facts.id), view: threadView(facts), awaitingOwner: awaiting, link: linkTo(ctx.chiefPage, facts.id), shownOnPage: !!focus?.pageOpen }), outcome: "closed_project" };
}

/** The owner as the page's writer, checked now: an enabled admin of Settings → Users, else null (nothing is posted). */
async function ownerWriter(ctx: ThreadCtx): Promise<Writer | null> {
  const u = await ctx.chat.user(ctx.caller.email);
  if (!u || !u.enabled || u.role !== "admin") return null;
  return { subject: subjectOf(ctx.caller.email), userId: u.id, name: u.name || ctx.caller.email, admin: true };
}

/**
 * What every write checks first: the token may write, the text is one (and within a call's bounds), migration 0052 ran,
 * the owner is still an admin.
 */
async function writeGate(ctx: ThreadCtx, text: string, min = 1): Promise<{ ok: true; w: Writer } | { ok: false; answer: ToolAnswer }> {
  if (!canWrite(ctx.caller.scopes)) return { ok: false, answer: refused(SPOKEN_ERRORS.readOnly) };
  if (text.length < min) return { ok: false, answer: refused(min > 1 ? SPOKEN_ERRORS.shortTask : SPOKEN_ERRORS.empty) };
  if (text.length > CHAT_LIMITS.body) return { ok: false, answer: refused(SPOKEN_ERRORS.tooLong) };
  if (ctx.bounds && text.length > ctx.bounds.maxText) return { ok: false, answer: refused(ctx.bounds.tooLong) };
  if (!(await ctx.chat.ready())) throw new McpNotReady("0052");
  const w = await ownerWriter(ctx);
  if (!w) return { ok: false, answer: refused(SPOKEN_ERRORS.notAdmin) };
  return { ok: true, w };
}

const chiefNow = (ctx: ThreadCtx) => ctx.chat.chief().catch((): ChiefState => "unknown");

/** The page's limit for this person, then a call's own: null when a write may go on, else its refusal. */
async function overLimits(ctx: ThreadCtx, subject: string): Promise<ToolAnswer | null> {
  if ((await ctx.chat.sentRecently(subject)) >= CHAT_LIMITS.perWindow) return refused(SPOKEN_ERRORS.tooMany, "limited");
  if (ctx.bounds && !(await ctx.bounds.writesLeft())) return refused(ctx.bounds.tooMany, "limited");
  return null;
}

/**
 * reply_thread: the owner's words as their message in that thread (or the main chat), through the page's own path;
 * a call made again (the same JSON-RPC id, family, thread and words, within 10 to 20 minutes) is the first message.
 */
export async function replyThread(ctx: ThreadCtx, args: { thread: unknown; text: string }): Promise<ToolAnswer> {
  const arg = parseThreadArg(args.thread);
  if (!arg) return refused(SPOKEN_ERRORS.badThread);
  const text = keptText(typeof args.text === "string" ? args.text : "");
  const gate = await writeGate(ctx, text);
  if (!gate.ok) return gate.answer;
  const w = gate.w;
  const threadId = arg.kind === "thread" ? arg.id : null;
  const facts = threadId === null ? null : await ctx.chat.thread(threadId);
  if (threadId !== null && !facts) return notFound(threadId);
  const ref = threadId === null ? null : threadRef(threadId);
  // (a thread of a closed project is answered on the page only)
  if (facts && closedOf(ctx).has(facts.project)) return refused(closedReplySpoken(ref));
  const via = viaOf(ctx);
  const keys = callKeys({ family: ctx.caller.family, rpcId: ctx.caller.rpcId, tool: "reply_thread", parts: [threadId ?? "main", text] }, ctx.now.getTime());
  const earlier = keys ? await ctx.chat.byClientKeys(w.subject, keys.keys) : null;
  if (earlier) {
    const shownOnPage = shownNow(ctx, threadId);
    return { ...replyOutput({ ref, message: { id: earlier.id, at: earlier.createdAt }, repeated: true, reopened: false, text, chief: await chiefNow(ctx), link: linkTo(ctx.chiefPage, threadId), shownOnPage, via }), outcome: "ok" };
  }
  const over = await overLimits(ctx, w.subject);
  if (over) return over;
  // (a voice call's first step: all checked, nothing posted, the read-back)
  if (ctx.hold) return { ...confirmOutput({ kind: "reply", ref, text, title: facts?.title ?? null }), outcome: "needs_confirm" };
  const r = await ctx.chat.post({ threadId, body: text, clientKey: keys?.key ?? null, via }, w);
  if (!r.repeated) ctx.chat.posted();
  const shownOnPage = shownNow(ctx, threadId);
  return { ...replyOutput({ ref, message: { id: r.message.id, at: r.message.createdAt }, repeated: r.repeated, reopened: r.reopened, text, chief: await chiefNow(ctx), link: linkTo(ctx.chiefPage, threadId), shownOnPage, via }), outcome: "ok" };
}

/**
 * create_task: a thread with the Chief of Staff for one project (resolved by name or folder name, exactly or by a
 * unique start; else nothing is opened and the candidates are said), the description as the owner's first message.
 */
export async function createTask(ctx: ThreadCtx, args: { project: string; description: string; title?: string }): Promise<ToolAnswer> {
  const description = keptText(typeof args.description === "string" ? args.description : "");
  const gate = await writeGate(ctx, description, 3);
  if (!gate.ok) return gate.answer;
  const w = gate.w;
  const match = resolveProject(args.project ?? "", await ctx.chat.projects());
  const closed = closedOf(ctx);
  if (match.kind === "one" && closed.has(match.project.slug, match.project.name)) return refused(SPOKEN_ERRORS.closedProject);
  if (match.kind !== "one") {
    // (a closed project is never named back: left out of the candidates)
    const open = match.candidates.filter((c) => !closed.has(c.slug, c.name));
    if (match.kind === "many" && !open.length) return refused(SPOKEN_ERRORS.closedProject);
    return { ...projectChoiceOutput(match.kind, args.project ?? "", open), outcome: "needs_input", isError: true };
  }
  const p = match.project;
  const project = { slug: p.slug, name: p.name?.trim() || p.slug };
  const title = taskTitle(args.title, description);
  const keys = callKeys({ family: ctx.caller.family, rpcId: ctx.caller.rpcId, tool: "create_task", parts: [p.slug, args.title ?? "", description] }, ctx.now.getTime());
  const earlier = keys ? await ctx.chat.byClientKeys(w.subject, keys.keys) : null;
  const via = viaOf(ctx);
  const again = earlier?.threadId ? await ctx.chat.thread(earlier.threadId) : null;
  if (again) {
    const shownOnPage = shownNow(ctx, again.id);
    return { ...createTaskOutput({ ref: threadRef(again.id), title: again.title, project, repeated: true, chief: await chiefNow(ctx), link: linkTo(ctx.chiefPage, again.id), shownOnPage, via }), outcome: "ok" };
  }
  const over = await overLimits(ctx, w.subject);
  if (over) return over;
  // (a voice call's first step: all checked, nothing opened, the read-back)
  if (ctx.hold) return { ...confirmOutput({ kind: "task", project, title, text: description }), outcome: "needs_confirm" };
  const r = await ctx.chat.openTask({ title, project: p.slug, body: description, clientKey: keys?.key ?? null, via, tokenId: ctx.caller.tokenId, family: ctx.caller.family }, w);
  if (!r.repeated) ctx.chat.posted();
  const shownOnPage = shownNow(ctx, r.thread.id);
  return { ...createTaskOutput({ ref: threadRef(r.thread.id), title: r.thread.title, project, repeated: r.repeated, chief: await chiefNow(ctx), link: linkTo(ctx.chiefPage, r.thread.id), shownOnPage, via }), outcome: "ok" };
}

// ─── The voice focus: the owner's page follows ───────────────────────────────

/** The thread a tool acted on becomes the owner's voice focus; whether a page of theirs is open to show it. */
const shownNow = (ctx: ThreadCtx, threadId: number | null): boolean => !!ctx.show?.(threadId).pageOpen;

/**
 * show_thread: a thread (or the main chat) shown on the owner's Chief of Staff page while they talk: it becomes their
 * voice focus (10 minutes), which their page opens as a click would, or offers to. Nothing kept or changed but that.
 * Reading only: a connection that can't write may use it.
 */
export async function showThread(ctx: ThreadCtx, args: { thread: unknown }): Promise<ToolAnswer> {
  const arg = parseThreadArg(args.thread);
  if (!arg) return refused(SPOKEN_ERRORS.badThread);
  if (!ctx.show) throw new Error("the voice focus isn't wired in this process");
  const threadId = arg.kind === "thread" ? arg.id : null;
  const facts = threadId === null ? null : await ctx.chat.thread(threadId);
  if (threadId !== null && !facts) return notFound(threadId);
  const s = ctx.show(threadId);
  const out = showOutput({
    ref: threadId === null ? null : threadRef(threadId),
    title: facts?.title ?? null,
    shortTitle: facts ? shortTitle(facts.title) : null,
    view: facts ? threadView(facts) : null,
    pageOpen: s.pageOpen,
    pageSeenAt: s.pageSeenAt,
    focus: { id: s.id, at: s.at, expiresAt: s.expiresAt },
    link: linkTo(ctx.chiefPage, threadId),
    closedProject: !!facts && closedOf(ctx).has(facts.project),
  });
  return { ...out, outcome: "ok" };
}
