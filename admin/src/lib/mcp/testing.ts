// For the tests only (api.test.ts here, ../voice/api.test.ts): the Chief of Staff's chat in memory, shaped as
// chat-store.ts keeps it, and the connector's reads over it as index.ts computes them. Not a test file itself (the
// runner takes *.test.ts), and nothing in the app imports it.

import { CHAT_LIMITS, threadView, type MessageVia } from "../chief/chat-core";
import { ChatError, type ChatMessage, type ThreadFacts, type Writer } from "../chief/chat-store";
import type { ChiefState, FactoryFacts } from "./spoken-core";
import { awaitingOwner, shortTitle } from "./threads-core";
import type { ConnectorChat } from "./threads";
import type { ToolReads } from "./tools";
import { voiceTaskLine, type VoiceTask } from "./tools-core";

export const OWNER = "paul@example.com";

export const FACTS: FactoryFacts = { chief: "running", threadsWorking: 2, threadsNeedYou: 1, decisionsWaiting: 1, staffActive: 3, ticketsInProgress: 4 };

export const PROJECTS = [
  { slug: "portal", name: "Portail" },
  { slug: "armata", name: "Armata" },
];

/** The Chief of Staff's chat in memory, as chat-store.ts keeps it (a message per row, a thread with its facts). */
export class ChatMemory implements ConnectorChat {
  isReady = true;
  chiefState: ChiefState = "running";
  users = new Map<string, { id: number; name: string; enabled: boolean; role: "admin" | "member" }>([[OWNER, { id: 3, name: "Paul", enabled: true, role: "admin" }]]);
  threads = new Map<number, ThreadFacts>();
  messages: (ChatMessage & { clientKey: string | null })[] = [];
  decisions = new Map<number, { number: number; title: string }[]>();
  files = new Map<number, { label: string; kind: string }[]>();
  tasks: { threadId: number; project: string; tokenId: number | null; family: string; at: Date }[] = [];
  projectList = [...PROJECTS, { slug: "armata-clone", name: "Armata clone" }];
  kicks = 0;
  private nextMessage = 100;
  private nextThread = 6;
  constructor(private readonly clock: () => number) {}

  addThread(t: Partial<ThreadFacts> = {}): ThreadFacts {
    const at = new Date(this.clock());
    const id = t.id ?? this.nextThread++;
    const f: ThreadFacts = {
      id,
      title: "Passerelle vocale",
      project: "portal",
      ticket: null,
      summary: "Le build est vert ; la page attend.",
      summaryAt: at,
      state: "working",
      stateAt: at,
      origin: "chief",
      fromMessageId: null,
      createdBySubject: null,
      createdByName: null,
      createdAt: at,
      changedAt: at,
      closedAt: null,
      closedHow: null,
      closedByName: null,
      openDecisions: 0,
      waitingDecisions: 0,
      answeredDecisions: 0,
      liveWorkers: 0,
      runningWorkers: 0,
      chiefActiveAt: at,
      startedLive: null,
      unanswered: 0,
      messages: 0,
      lastOutcomeAt: null,
      lastOutcome: null,
      lastActivityAt: null,
      lastChangeAt: at,
      ...t,
    };
    this.threads.set(id, f);
    return f;
  }
  say(threadId: number | null, author: "chief" | "user" | "system", body: string, by: Partial<ChatMessage & { clientKey: string | null }> = {}): ChatMessage {
    const m = {
      id: this.nextMessage++,
      threadId,
      author,
      kind: author === "system" ? ("event" as const) : ("text" as const),
      body,
      bySubject: null,
      byUserId: null,
      byName: null,
      byAdmin: null,
      refThreadId: null,
      refMessageId: null,
      toldAt: null,
      readAt: null,
      answeredAt: null,
      answeredBy: null,
      createdAt: new Date(this.clock()),
      via: null,
      clientKey: null,
      ...by,
    };
    this.messages.push(m);
    return m;
  }
  async ready() {
    return this.isReady;
  }
  async user(email: string) {
    return this.users.get(email) ?? null;
  }
  async thread(id: number) {
    const t = this.threads.get(id);
    return t ? { ...t } : null;
  }
  async stream(threadId: number | null, limit: number) {
    const all = this.messages.filter((m) => m.threadId === threadId);
    return { messages: all.slice(-limit), hasMore: all.length > limit };
  }
  async attachments(ids: number[]) {
    return new Map(ids.filter((id) => this.files.has(id)).map((id) => [id, this.files.get(id)!] as const));
  }
  async waitingDecisions(threadId: number) {
    return this.decisions.get(threadId) ?? [];
  }
  async lastWords(threadId: number | null, subject: string) {
    const s = this.messages.filter((m) => m.threadId === threadId);
    const o = s.filter((m) => m.author === "user" && m.bySubject === subject).at(-1);
    const c = s.filter((m) => m.author === "chief" && m.kind === "text").at(-1);
    return { ownerLast: o ? { id: o.id, at: o.createdAt } : null, chiefLast: c ? { id: c.id, body: c.body } : null };
  }
  async sentRecently(subject: string) {
    return this.messages.filter((m) => m.author === "user" && m.bySubject === subject && m.createdAt.getTime() > this.clock() - CHAT_LIMITS.windowMs).length;
  }
  async byClientKeys(subject: string, keys: string[]) {
    return this.messages.find((m) => m.bySubject === subject && m.clientKey !== null && keys.includes(m.clientKey)) ?? null;
  }
  async post(input: { threadId: number | null; body: string; clientKey: string | null; via: MessageVia }, w: Writer) {
    if (input.threadId !== null && !this.threads.has(input.threadId)) throw new ChatError(`There's no thread T-${input.threadId}.`, 404);
    const first = input.clientKey ? this.messages.find((m) => m.bySubject === w.subject && m.clientKey === input.clientKey) : undefined;
    if (first) return { message: first, repeated: true, reopened: false };
    const message = this.say(input.threadId, "user", input.body, { bySubject: w.subject, byUserId: w.userId, byName: w.name, byAdmin: w.admin, via: input.via, clientKey: input.clientKey });
    const t = input.threadId === null ? undefined : this.threads.get(input.threadId);
    const reopened = !!t?.closedAt;
    if (t) Object.assign(t, { closedAt: null, closedHow: null, closedByName: null, lastChangeAt: message.createdAt });
    return { message, repeated: false, reopened };
  }
  async openTask(input: { title: string; project: string; body: string; clientKey: string | null; via: MessageVia; tokenId: number | null; family: string }, w: Writer) {
    const first = input.clientKey ? this.messages.find((m) => m.bySubject === w.subject && m.clientKey === input.clientKey) : undefined;
    if (first) return { thread: (await this.thread(first.threadId!))!, repeated: true };
    const t = this.addThread({ title: input.title, project: input.project, origin: "user", createdBySubject: w.subject, createdByName: w.name, summary: null });
    this.say(t.id, "user", input.body, { bySubject: w.subject, byUserId: w.userId, byName: w.name, byAdmin: w.admin, via: input.via, clientKey: input.clientKey });
    this.tasks.unshift({ threadId: t.id, project: input.project, tokenId: input.tokenId, family: input.family, at: new Date(this.clock()) });
    return { thread: t, repeated: false };
  }
  async projects() {
    return this.projectList;
  }
  async chief() {
    return this.chiefState;
  }
  posted() {
    this.kicks++;
  }
  /** what get_factory_status and list_recent_tasks read, as index.ts computes it */
  async awaiting(f: ThreadFacts, owner: string) {
    const w = await this.lastWords(f.id, `user:${owner}`);
    return awaitingOwner({ closed: !!f.closedAt, waitingDecisions: f.waitingDecisions, state: f.state, stateAt: f.stateAt, ...w });
  }
}

/** The connector's reads over a chat in memory, as index.ts computes them; `projects` the server's list. */
export function chatReads(chat: ChatMemory, projects: () => Promise<{ slug: string; name: string }[]> = async () => PROJECTS): ToolReads {
  return {
    projects,
    factory: async (owner) => {
      if (!owner || !chat.threads.size) return FACTS;
      const open = [...chat.threads.values()].filter((t) => !t.closedAt);
      const threads = await Promise.all(
        open.map(async (t) => ({ id: `T-${t.id}`, shortTitle: shortTitle(t.title), state: threadView(t) as "working" | "waiting" | "needs_you" | "done", project: t.project, awaitingOwner: await chat.awaiting(t, owner) })),
      );
      return { ...FACTS, threads: threads.sort((a, b) => Number(b.awaitingOwner) - Number(a.awaitingOwner)) };
    },
    voiceTasks: async (waitingOnly, owner) => {
      const list: VoiceTask[] = [];
      for (const k of chat.tasks) {
        const f = chat.threads.get(k.threadId)!;
        const awaiting = owner ? await chat.awaiting(f, owner) : false;
        const state = threadView(f);
        list.push({ ref: `T-${f.id}`, project: f.project, state, spoken: voiceTaskLine({ ref: `T-${f.id}`, title: f.title, state, awaitingOwner: awaiting }), title: f.title, shortTitle: shortTitle(f.title), awaitingOwner: awaiting, createdAt: k.at.toISOString() });
      }
      return (waitingOnly ? list.filter((t) => t.awaitingOwner) : list).slice(0, 5);
    },
  };
}
