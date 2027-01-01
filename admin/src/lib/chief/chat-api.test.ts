// The /api/chief/chat and /api/chief/threads handlers (chat-api.ts) on a store in memory: who may do what (anyone signed
// in reads and writes, members too; only admins close or reopen a thread), the checks on what's sent, the limit, and
// what the page gets. The database's side is chat-store.test.ts's.
import { strict as assert } from "node:assert";
import { beforeEach, describe, it } from "node:test";

import type { Viewer } from "./api";
import { chatApi, NOT_ADMIN_CLOSE, NOT_ADMIN_PROJECT, parseNewThread, parsePost, type ChatApiStore, type ChatData, type TeamData, type TicketsData } from "./chat-api";
import { CHAT_LIMITS } from "./chat-core";
import { ChatError, ChatNotReady, type ChatMessage, type OpenThreadInput, type ThreadFacts, type Writer } from "./chat-store";
import type { TeamSource, ThreadWorkerIn } from "./team-core";
import type { StarredTickets } from "./tickets";
import { focusForSubject, VoiceFocusStore } from "../mcp/voice-focus";

const T0 = new Date("2026-12-18T17:00:00Z");

function facts(id: number, over: Partial<ThreadFacts> = {}): ThreadFacts {
  return {
    id,
    title: `Thread ${id}`,
    project: null,
    ticket: null,
    summary: null,
    summaryAt: null,
    state: "working",
    stateAt: T0,
    origin: "chief",
    fromMessageId: null,
    createdBySubject: null,
    createdByName: null,
    createdAt: T0,
    changedAt: T0,
    closedAt: null,
    closedHow: null,
    closedByName: null,
    openDecisions: 0,
    waitingDecisions: 0,
    answeredDecisions: 0,
    liveWorkers: 0,
    runningWorkers: over.liveWorkers ?? 0,
    startedLive: null,
    unanswered: 0,
    messages: 0,
    lastOutcomeAt: null,
    lastOutcome: null,
    lastActivityAt: null,
    lastChangeAt: T0,
    ...over,
  };
}

class FakeStore implements ChatApiStore {
  threads: ThreadFacts[] = [facts(1, { title: "Invite links expire", waitingDecisions: 1, openDecisions: 1 }), facts(2, { title: "Battles", liveWorkers: 1, startedLive: new Date(T0.getTime() - 100 * 60_000) })];
  messages: ChatMessage[] = [];
  seen = new Map<string, Map<number, Date>>();
  notReady = false;
  sent = 0;
  private check() {
    if (this.notReady) throw new ChatNotReady();
  }
  async listThreads() {
    this.check();
    return this.threads;
  }
  async threadsByIds(ids: number[]) {
    return this.threads.filter((t) => ids.includes(t.id));
  }
  async searchThreads(q: string) {
    return this.threads.filter((t) => t.title.toLowerCase().includes(q.toLowerCase()));
  }
  async closedSince() {
    return 0;
  }
  async stream(threadId: number | null) {
    return { messages: this.messages.filter((m) => m.threadId === threadId), hasMore: false };
  }
  async messagesByIds(ids: number[]) {
    return this.messages.filter((m) => ids.includes(m.id));
  }
  async threadsFrom(ids: number[]) {
    return this.threads.filter((t) => t.fromMessageId && ids.includes(t.fromMessageId)).map((t) => ({ messageId: t.fromMessageId!, threadId: t.id }));
  }
  async workersOf() {
    return [];
  }
  async decisionsOfThread() {
    return [];
  }
  async decisions() {
    return [];
  }
  async eventsOf() {
    return [];
  }
  async seenBy(subject: string) {
    this.check();
    return this.seen.get(subject) ?? new Map();
  }
  async markSeen(subject: string, threadId: number) {
    this.check();
    const m = this.seen.get(subject) ?? new Map();
    m.set(threadId, new Date());
    this.seen.set(subject, m);
  }
  async mainChangedAt() {
    return this.messages.filter((m) => m.threadId === null).at(-1)?.createdAt ?? null;
  }
  async sentRecently() {
    return this.sent;
  }
  claimed: string[][] = [];
  async postUserMessage(input: { threadId: number | null; body: string; clientKey?: string | null; attachments?: readonly string[] }, w: Writer) {
    this.check();
    this.claimed.push([...(input.attachments ?? [])]);
    const m: ChatMessage = {
      id: this.messages.length + 1,
      threadId: input.threadId,
      author: "user",
      kind: "text",
      body: input.body,
      bySubject: w.subject,
      byUserId: w.userId,
      byName: w.name,
      byAdmin: w.admin,
      refThreadId: null,
      refMessageId: null,
      toldAt: null,
      readAt: null,
      answeredAt: null,
      answeredBy: null,
      createdAt: T0,
    };
    this.messages.push(m);
    return { message: m, repeated: false, reopened: false };
  }
  opened: OpenThreadInput[] = [];
  /** the next open is a client key seen before: the thread opened the first time */
  repeatOpen = false;
  async openThread(input: OpenThreadInput) {
    this.opened.push(input);
    if (this.repeatOpen) return { thread: this.threads.at(-1)!, messages: [], repeated: true };
    const t = facts(this.threads.length + 1, { title: input.title, origin: input.origin, createdByName: input.by?.name ?? null });
    this.threads.push(t);
    return { thread: t, messages: [], repeated: false };
  }
  closed: [number, string][] = [];
  async closeThread(id: number, _how: "admin", byName: string) {
    this.closed.push([id, byName]);
    const t = this.threads.find((x) => x.id === id);
    if (!t || t.closedAt) return false;
    t.closedAt = T0;
    return true;
  }
  async reopenThread(id: number) {
    const t = this.threads.find((x) => x.id === id);
    if (!t?.closedAt) return false;
    t.closedAt = null;
    return true;
  }
  projectsSet: [number, string | null][] = [];
  projectsBy: string[] = [];
  async setProject(id: number, project: string | null, by = "the chief") {
    this.projectsSet.push([id, project]);
    this.projectsBy.push(by);
    const t = this.threads.find((x) => x.id === id);
    if (!t) throw new ChatError(`There's no thread T-${id}.`, 404);
    t.project = project;
    return t;
  }
  async untoldCount() {
    return this.messages.filter((m) => m.author === "user" && !m.toldAt).length;
  }
  async deliveryState() {
    return { nudgedAt: null, error: null, errorSince: null };
  }
  workers: ThreadWorkerIn[] = [];
  async teamWorkers() {
    return this.workers;
  }
  // the stars by subject: each person's own
  stars = new Map<string, StarredTickets>();
  askedTickets: string[] = [];
  async starredTickets(subject: string) {
    this.askedTickets.push(subject);
    return this.stars.get(subject) ?? { projects: [], rows: [], links: [] };
  }
}

const PAUL: Viewer = { subject: "user:paul@example.com", userId: 1, name: "Paul", admin: true };
const IOANA: Viewer = { subject: "user:ioana@example.com", userId: 3, name: "Ioana", admin: false };

let store: FakeStore;
let viewer: Viewer | null;
let posted = 0;
let team: TeamSource = { known: true, terminal: "Chief of Staff", agents: [] };
const api = () => chatApi({ store, who: async () => viewer, chief: async () => ({ name: "Chief of Staff", status: "claude-working" }), posted: () => posted++, team: async () => team, now: () => T0 });
const req = (path: string, method = "GET", body?: unknown) =>
  new Request(`http://localhost${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
const out = async (res: Response) => ({ status: res.status, json: (await res.json()) as Record<string, unknown> });

beforeEach(() => {
  store = new FakeStore();
  viewer = PAUL;
  posted = 0;
  team = { known: true, terminal: "Chief of Staff", agents: [] };
});

describe("chief chat api: who may do what", () => {
  it("nobody signed in: 401 everywhere", async () => {
    viewer = null;
    assert.equal((await api().page(req("/api/chief/chat"))).status, 401);
    assert.equal((await api().post(req("/api/chief/chat", "POST", { thread: null, body: "hi" }))).status, 401);
    assert.equal((await api().create(req("/api/chief/threads", "POST", { title: "x y z", body: "hi" }))).status, 401);
    assert.equal((await api().patch(req("/api/chief/threads/1", "PATCH", { action: "close" }), "1")).status, 401);
    assert.equal((await api().seen(req("/api/chief/chat/seen", "POST", { thread: null }))).status, 401);
    assert.equal((await api().search(req("/api/chief/threads?q=x"))).status, 401);
    assert.equal(store.messages.length, 0);
  });

  it("a member reads, writes in the main chat and a thread, and opens a thread; the chief is told each time", async () => {
    viewer = IOANA;
    const page = (await (await api().page(req("/api/chief/chat"))).json()) as ChatData;
    assert.equal(page.ready, true);
    assert.deepEqual(page.me, { name: "Ioana", admin: false });
    const a = await out(await api().post(req("/api/chief/chat", "POST", { thread: null, body: "  run 40 battles  " })));
    assert.equal(a.status, 201);
    const m = a.json.message as { by: string; member: boolean; mine: boolean; body: string; delivery: string };
    assert.deepEqual([m.by, m.member, m.mine, m.body, m.delivery], ["Ioana", true, true, "run 40 battles", "sent"]);
    assert.equal((await api().post(req("/api/chief/chat", "POST", { thread: 2, body: "which side wins?" }))).status, 201);
    assert.equal((await api().create(req("/api/chief/threads", "POST", { title: "Map editor undo", body: "undo loses the last stroke" }))).status, 201);
    assert.equal(store.opened[0].origin, "user");
    assert.equal(store.opened[0].by?.name, "Ioana");
    assert.equal(posted, 3);
  });

  it("a member can't close or reopen a thread: 403, nothing changed", async () => {
    viewer = IOANA;
    const r = await out(await api().patch(req("/api/chief/threads/1", "PATCH", { action: "close" }), "1"));
    assert.equal(r.status, 403);
    assert.equal(r.json.error, NOT_ADMIN_CLOSE);
    assert.equal(store.closed.length, 0);
    assert.equal(store.threads[0].closedAt, null);
    assert.equal((await api().patch(req("/api/chief/threads/1", "PATCH", { action: "reopen" }), "1")).status, 403);
  });

  it("an admin closes and reopens, by name", async () => {
    const r = await out(await api().patch(req("/api/chief/threads/1", "PATCH", { action: "close" }), "1"));
    assert.equal(r.status, 200);
    assert.equal(r.json.changed, true);
    assert.deepEqual(store.closed, [[1, "Paul"]]);
    assert.equal((await out(await api().patch(req("/api/chief/threads/1", "PATCH", { action: "close" }), "1"))).json.changed, false);
    assert.equal((await out(await api().patch(req("/api/chief/threads/1", "PATCH", { action: "reopen" }), "1"))).json.changed, true);
    assert.equal((await api().patch(req("/api/chief/threads/x", "PATCH", { action: "close" }), "x")).status, 404);
    assert.equal((await api().patch(req("/api/chief/threads/1", "PATCH", { action: "delete" }), "1")).status, 400);
  });
});

describe("chief chat api: a thread's project set from the page (the project panel's Set project)", () => {
  it("an admin sets it to a project, or clears it; the thread comes back tagged", async () => {
    (store as ChatApiStore).projects = async () => [{ slug: "armata", name: "Armata" }];
    const r = await out(await api().patch(req("/api/chief/threads/1", "PATCH", { action: "project", project: "armata" }), "1"));
    assert.equal(r.status, 200);
    assert.equal(r.json.changed, true);
    const t = r.json.thread as { project: string; projectTag: { label: string; known: boolean } };
    assert.deepEqual([t.project, t.projectTag.label, t.projectTag.known], ["armata", "Armata", true]);
    assert.equal((await api().patch(req("/api/chief/threads/1", "PATCH", { action: "project", project: null }), "1")).status, 200);
    assert.deepEqual(store.projectsSet, [
      [1, "armata"],
      [1, null],
    ]);
  });

  it("a member can't: 403 in words, nothing changed", async () => {
    viewer = IOANA;
    const r = await out(await api().patch(req("/api/chief/threads/1", "PATCH", { action: "project", project: "armata" }), "1"));
    assert.equal(r.status, 403);
    assert.equal(r.json.error, NOT_ADMIN_PROJECT);
    assert.deepEqual(store.projectsSet, []);
  });

  it("a folder name only; an unknown thread is 404", async () => {
    for (const project of ["a/b", "", 7, "x".repeat(81)])
      assert.equal((await api().patch(req("/api/chief/threads/1", "PATCH", { action: "project", project }), "1")).status, 400, String(project));
    assert.equal((await api().patch(req("/api/chief/threads/99", "PATCH", { action: "project", project: "armata" }), "99")).status, 404);
    assert.deepEqual(store.projectsSet, []);
  });

  it("a project this server doesn't have (or an archived one) is refused, nothing changed; the mover's name goes to the store", async () => {
    (store as ChatApiStore).projects = async () => [{ slug: "armata", name: "Armata" }];
    const r = await out(await api().patch(req("/api/chief/threads/1", "PATCH", { action: "project", project: "cluj-twin" }), "1"));
    assert.equal(r.status, 400);
    assert.match(String(r.json.error), /isn't a project on this server/);
    assert.deepEqual(store.projectsSet, []);
    assert.equal((await api().patch(req("/api/chief/threads/1", "PATCH", { action: "project", project: "armata" }), "1")).status, 200);
    assert.equal(store.projectsBy.at(-1), "Paul");
  });

  it("project-check says where the thread's ticket stays and changes nothing; a member can't ask", async () => {
    (store as ChatApiStore).projects = async () => [{ slug: "armata", name: "Armata" }, { slug: "cluj-twin", name: null }];
    const t = store.threads.find((x) => x.id === 1)!;
    t.project = "armata";
    t.ticket = 55;
    (store as ChatApiStore).ticketProject = async () => "armata";
    const r = await out(await api().patch(req("/api/chief/threads/1", "PATCH", { action: "project-check", project: "cluj-twin" }), "1"));
    assert.deepEqual(r.json.ticket, { number: 55, project: "armata", stays: true });
    const same = await out(await api().patch(req("/api/chief/threads/1", "PATCH", { action: "project-check", project: "armata" }), "1"));
    assert.equal((same.json.ticket as { stays: boolean }).stays, false);
    assert.deepEqual(store.projectsSet, []);
    viewer = IOANA;
    assert.equal((await api().patch(req("/api/chief/threads/1", "PATCH", { action: "project-check", project: "armata" }), "1")).status, 403);
  });
});

describe("chief chat api: what's sent", () => {
  it("checks a message: its stream, its text, its key", () => {
    assert.deepEqual(parsePost({ thread: null, body: " hi " }), { ok: true, threadId: null, body: "hi", clientKey: null, attachments: [] });
    assert.deepEqual(parsePost({ thread: 4, body: "hi", clientKey: "k-12345678" }), { ok: true, threadId: 4, body: "hi", clientKey: "k-12345678", attachments: [] });
    assert.equal(parsePost({ thread: -1, body: "hi" }).ok, false);
    assert.equal(parsePost({ thread: "4; drop", body: "hi" }).ok, false);
    assert.equal(parsePost({ thread: null, body: "   " }).ok, false);
    assert.equal(parsePost({ thread: null, body: "x".repeat(CHAT_LIMITS.body + 1) }).ok, false);
    assert.equal(parsePost({ thread: null, body: "hi", clientKey: "bad key!" }).ok, false);
  });

  it("a message's attachments: the ids of uploads, 10 at most, each once; with them the text may be empty", () => {
    const [a, b] = ["ca_aaaaaaaaaaaaaaaaaaaa", "ca_bbbbbbbbbbbbbbbbbbbb"];
    assert.deepEqual(parsePost({ thread: null, body: "", attachments: [a, b, a] }), { ok: true, threadId: null, body: "", clientKey: null, attachments: [a, b] });
    assert.equal(parsePost({ thread: null, body: "", attachments: [] }).ok, false);
    for (const bad of [["../x"], [a, 12], "ca_aaaaaaaaaaaaaaaaaaaa", [`${a}.png`]]) assert.equal(parsePost({ thread: null, body: "hi", attachments: bad }).ok, false, JSON.stringify(bad));
    const eleven = Array.from({ length: 11 }, (_, i) => `ca_${"abcdefghijk"[i].repeat(20)}`);
    assert.match((parsePost({ thread: null, body: "hi", attachments: eleven }) as { message: string }).message, /10 attachments at most/);
  });

  it("a post hands its attachments to the store, and the page gets each message's", async () => {
    const a = "ca_aaaaaaaaaaaaaaaaaaaa";
    viewer = IOANA;
    assert.equal((await api().post(req("/api/chief/chat", "POST", { thread: null, body: "", attachments: [a] }))).status, 201);
    assert.deepEqual(store.claimed, [[a]]);
    let page = (await (await api().page(req("/api/chief/chat"))).json()) as Extract<ChatData, { ready: true }>;
    assert.deepEqual(page.main.messages[0].attachments, [], "none before migration 0048 (no attachmentsOf)");
    const view = { id: a, kind: "image" as const, mime: "image/png" as const, label: "shot.png", size: 1234, width: 10, height: 20, durationMs: null, state: "ready" as const };
    Object.assign(store, { attachmentsOf: async (ids: number[]) => new Map(ids.map((id) => [id, [view]])) });
    page = (await (await api().page(req("/api/chief/chat"))).json()) as Extract<ChatData, { ready: true }>;
    assert.deepEqual(page.main.messages[0].attachments, [view]);
  });

  it("tags a thread with its project: the display name when the server knows it, else the stored text; the page carries the choices", async () => {
    store.threads[0] = facts(1, { title: "Invite links expire", project: "acccess", ticket: 964 });
    store.threads[1] = facts(2, { title: "Battles", project: "gone\u202e-project" });
    let page = (await (await api().page(req("/api/chief/chat"))).json()) as Extract<ChatData, { ready: true }>;
    assert.equal(page.threads[0].projectTag?.label, "acccess", "no names known: the slug as written");
    assert.deepEqual(page.projects, []);
    Object.assign(store, { projects: async () => [{ slug: "acccess", name: "Acccess app" }] });
    page = (await (await api().page(req("/api/chief/chat"))).json()) as Extract<ChatData, { ready: true }>;
    assert.deepEqual(page.threads[0].projectTag, { slug: "acccess", label: "Acccess app", known: true });
    assert.deepEqual(page.threads[1].projectTag, { slug: "gone\u202e-project", label: "gone -project", known: false });
    assert.equal(page.threads[0].line, "#964", "the project is in the tag, not in the line");
    assert.deepEqual(page.projects, [{ slug: "acccess", name: "Acccess app" }]);
    const found = (await (await api().search(req("/api/chief/threads?q=invite"))).json()) as { threads: { projectTag: { label: string } | null }[] };
    assert.equal(found.threads[0].projectTag?.label, "Acccess app");
    delete (store as { projects?: unknown }).projects;
  });

  it("a thread opened on the page keeps its project", async () => {
    viewer = IOANA;
    const res = await api().create(req("/api/chief/threads", "POST", { title: "Battles again", body: "x", project: "acccess" }));
    assert.equal(res.status, 201);
    assert.equal(store.opened.at(-1)?.project, "acccess");
    assert.equal((await api().create(req("/api/chief/threads", "POST", { title: "Battles again", body: "x", project: "a b" }))).status, 400);
  });

  it("checks a new thread: a title, and a first message or a main-chat message", () => {
    assert.deepEqual(parseNewThread({ title: " Map  editor undo ", body: "it loses a stroke" }), { ok: true, title: "Map editor undo", body: "it loses a stroke", fromMessage: null, note: null, project: null, attachments: [], clientKey: null });
    assert.deepEqual(parseNewThread({ title: "Battles", fromMessage: 12 }), { ok: true, title: "Battles", body: null, fromMessage: 12, note: null, project: null, attachments: [], clientKey: null });
    assert.equal((parseNewThread({ title: "Battles", body: "x", project: "acccess" }) as { project: string }).project, "acccess");
    assert.equal((parseNewThread({ title: "Battles", body: "x", project: "" }) as { project: null }).project, null);
    for (const bad of ["a b", "../x", 12, "x".repeat(81)]) assert.equal(parseNewThread({ title: "Battles", body: "x", project: bad }).ok, false, String(bad));
    assert.match((parseNewThread({ title: "Battles" }) as { message: string }).message, /first message/);
    assert.match((parseNewThread({ title: "ab", body: "x" }) as { message: string }).message, /3 characters/);
    assert.equal(parseNewThread({ title: "Battles", fromMessage: "12" }).ok, false);
    assert.match((parseNewThread({ fromMessage: 12 }) as { message: string }).message, /title/, "a split still needs its title");
    assert.equal(parseNewThread({ title: 12, body: "x" }).ok, false);
  });

  it("a new request (the rail's box): no title asked, made from its first sentence; its files and its key", () => {
    const a = "ca_aaaaaaaaaaaaaaaaaaaa";
    const b = "ca_bbbbbbbbbbbbbbbbbbbb";
    assert.deepEqual(parseNewThread({ body: "The rail is too dark. Make it lighter, please.\nSee the screenshot.", project: "admin", attachments: [a, b, a], clientKey: "k-12345678" }), {
      ok: true,
      title: "The rail is too dark",
      body: "The rail is too dark. Make it lighter, please.\nSee the screenshot.",
      fromMessage: null,
      note: null,
      project: "admin",
      attachments: [a, b],
      clientKey: "k-12345678",
    });
    assert.equal((parseNewThread({ title: "", body: "help" }) as { title: string }).title, "help", "a short request is its own title, if it makes one");
    assert.equal((parseNewThread({ title: null, body: "?!" }) as { title: string }).title, "A request", "no words that make a title");
    assert.equal((parseNewThread({ body: `${"word ".repeat(40)}end` }) as { title: string }).title.length <= CHAT_LIMITS.titleMax, true);
    assert.match((parseNewThread({ body: "", attachments: [a] }) as { message: string }).message, /first message/, "files alone open no thread");
    for (const bad of [["../x"], [a, 12], a]) assert.equal(parseNewThread({ body: "hi there", attachments: bad }).ok, false, JSON.stringify(bad));
    assert.match((parseNewThread({ body: "hi there", attachments: Array.from({ length: 11 }, (_, i) => `ca_${String.fromCharCode(97 + i).repeat(20)}`) }) as { message: string }).message, /10 attachments at most/);
    assert.equal(parseNewThread({ body: "hi there", clientKey: "no" }).ok, false);
  });

  it("a new request opens a thread as its first message (files, project, key), the chief told; the same key again is that thread", async () => {
    const a = "ca_aaaaaaaaaaaaaaaaaaaa";
    viewer = IOANA;
    const r = await out(await api().create(req("/api/chief/threads", "POST", { body: "Fix the login page. It loops.", project: "acccess", attachments: [a], clientKey: "k-12345678" })));
    assert.equal(r.status, 201);
    assert.equal((r.json.thread as { title: string }).title, "Fix the login page");
    const o = store.opened.at(-1)!;
    assert.deepEqual([o.title, o.origin, o.firstBody, o.project, o.firstAttachments, o.firstClientKey, o.by?.name, o.fromMessageId], ["Fix the login page", "user", "Fix the login page. It loops.", "acccess", [a], "k-12345678", "Ioana", null]);
    assert.equal(posted, 1);
    store.repeatOpen = true;
    const again = await out(await api().create(req("/api/chief/threads", "POST", { body: "Fix the login page. It loops.", clientKey: "k-12345678" })));
    assert.deepEqual([again.status, again.json.repeated], [200, true]);
    assert.equal(posted, 1, "nothing new to tell");
    store.repeatOpen = false;
    const plain = await out(await api().create(req("/api/chief/threads", "POST", { body: "what runs on t3?" })));
    assert.equal(plain.status, 201);
    assert.deepEqual([store.opened.at(-1)!.project, store.opened.at(-1)!.firstAttachments, store.opened.at(-1)!.firstClientKey], [null, undefined, undefined]);
  });

  it("400 on bad JSON, 413 on too much, 429 past the limit, 503 before the migration", async () => {
    assert.equal((await api().post(new Request("http://localhost/api/chief/chat", { method: "POST", body: "{nope" }))).status, 400);
    assert.equal((await api().post(req("/api/chief/chat", "POST", { thread: null, body: "x".repeat(40_000) }))).status, 413);
    store.sent = CHAT_LIMITS.perWindow;
    assert.equal((await api().post(req("/api/chief/chat", "POST", { thread: null, body: "hi" }))).status, 429);
    assert.equal((await api().create(req("/api/chief/threads", "POST", { title: "Battles", body: "x" }))).status, 429);
    store.sent = 0;
    store.notReady = true;
    assert.equal((await api().post(req("/api/chief/chat", "POST", { thread: null, body: "hi" }))).status, 503);
    const page = (await (await api().page(req("/api/chief/chat"))).json()) as ChatData;
    assert.equal(page.ready, false);
    assert.match((page as { message: string }).message, /migration 0047/);
    assert.equal(posted, 0);
  });
});

describe("chief chat api: what the page gets", () => {
  it("the rail with states, badges and dots; the main chat; the thread asked for", async () => {
    store.threads[1].lastChangeAt = new Date(T0.getTime() - 60_000);
    store.seen.set(PAUL.subject, new Map([[2, T0]]));
    await api().post(req("/api/chief/chat", "POST", { thread: null, body: "hello" }));
    const page = (await (await api().page(req("/api/chief/chat?thread=2"))).json()) as Extract<ChatData, { ready: true }>;
    assert.deepEqual(
      page.threads.map((t) => [t.id, t.view, t.badge, t.unread]),
      [
        [1, "needs_you", "1", true],
        [2, "working", "1 h 40", false],
      ],
    );
    assert.equal(page.main.messages.length, 1);
    assert.equal(page.thread?.id, 2);
    assert.equal(page.delivery.waiting, 1);
    assert.equal(page.chief.problem, null);
  });

  it("a pointer card and a message's threads carry their staff live, for the working spinner", async () => {
    await api().post(req("/api/chief/chat", "POST", { thread: null, body: "battles, please" }));
    store.threads[1].fromMessageId = 1;
    store.messages.push({ ...store.messages[0], id: 2, author: "chief", kind: "pointer", body: "", bySubject: null, byUserId: null, byName: null, byAdmin: null, refThreadId: 2 });
    const page = (await (await api().page(req("/api/chief/chat"))).json()) as Extract<ChatData, { ready: true }>;
    const [asked, card] = page.main.messages;
    assert.deepEqual(asked.threads, [{ id: 2, title: "Battles", view: "working", liveWorkers: 1 }]);
    assert.deepEqual([card.refThread?.view, card.refThread?.liveWorkers], ["working", 1]);
  });

  it("a pointer card is a live summary: where it stands whole, its decisions waiting, its staff running, its last change", async () => {
    store.threads[1] = facts(2, {
      title: "Battles",
      project: "armata",
      summary: "23 of 40 battles run.\nThe **AI** side wins 14.",
      waitingDecisions: 1,
      openDecisions: 1,
      liveWorkers: 2,
      runningWorkers: 1,
      lastChangeAt: new Date(T0.getTime() - 5 * 60_000),
    });
    store.messages.push({ id: 1, threadId: null, author: "chief", kind: "pointer", body: "", bySubject: null, byUserId: null, byName: null, byAdmin: null, refThreadId: 2, refMessageId: null, toldAt: null, readAt: null, answeredAt: null, answeredBy: null, createdAt: T0 });
    const page = (await (await api().page(req("/api/chief/chat"))).json()) as Extract<ChatData, { ready: true }>;
    const card = page.main.messages[0].refThread!;
    assert.deepEqual(
      [card.view, card.stands, card.waiting, card.liveWorkers, card.running, card.activeAt, card.line, card.projectTag?.label],
      ["needs_you", "23 of 40 battles run. The AI side wins 14.", 1, 2, 1, new Date(T0.getTime() - 5 * 60_000).toISOString(), "23 of 40 battles run.", "armata"],
    );
    // nothing said yet: no "where it stands", the rail's line stays
    store.threads[1] = facts(2, { title: "Battles", ticket: 945 });
    const again = (await (await api().page(req("/api/chief/chat"))).json()) as Extract<ChatData, { ready: true }>;
    assert.deepEqual([again.main.messages[0].refThread?.stands, again.main.messages[0].refThread?.line, again.main.messages[0].refThread?.waiting], [null, "#945", 0]);
  });

  it("the thread open carries its timeline: opened, its staff and states from its own lines, its decisions", async () => {
    store.threads[1] = facts(2, { title: "Battles", summaryAt: new Date(T0.getTime() + 60_000) });
    Object.assign(store, {
      threadLines: async (id: number) =>
        id === 2
          ? [
              { id: 10, at: new Date(T0.getTime() + 2 * 60_000), body: "Staff battles-1: running · starting." },
              { id: 11, at: new Date(T0.getTime() + 9 * 60_000), body: "Staff battles-1: finished · 40 of 40." },
              { id: 12, at: new Date(T0.getTime() + 10 * 60_000), body: "The chief marked it done." },
            ]
          : [],
    });
    const page = (await (await api().page(req("/api/chief/chat?thread=2"))).json()) as Extract<ChatData, { ready: true }>;
    assert.deepEqual(
      page.thread?.timeline.map((x) => [x.kind, x.text]),
      [
        ["opened", "Opened by the chief"],
        ["summary", "Where it stands last updated"],
        ["staff", "Staff battles-1 started"],
        ["staff", "Staff battles-1 finished after 7 min"],
        ["state", "The chief marked it done"],
      ],
    );
    delete (store as { threadLines?: unknown }).threadLines;
    const bare = (await (await api().page(req("/api/chief/chat?thread=2"))).json()) as Extract<ChatData, { ready: true }>;
    assert.deepEqual(bare.thread?.timeline.map((x) => x.kind), ["opened", "summary"], "a store without the lines: what the records say");
  });

  it("the starred projects with what is live on them, the person's own; none where the store can't say", async () => {
    let page = (await (await api().page(req("/api/chief/chat"))).json()) as Extract<ChatData, { ready: true }>;
    assert.equal(page.starred, undefined, "an older store: no list");
    store.threads[0] = facts(1, { title: "Invite links expire", project: "acccess", waitingDecisions: 1, openDecisions: 1 });
    store.threads[1] = facts(2, { title: "Battles", project: "armata" });
    store.threads.push(facts(3, { title: "Old", project: "armata", closedAt: T0 }), facts(4, { title: "No project" }));
    const asked: string[] = [];
    Object.assign(store, {
      starredLive: async (subject: string) => (
        asked.push(subject),
        subject === PAUL.subject
          ? { projects: [{ slug: "armata", name: "Armata" }, { slug: "acccess", name: null }, { slug: "quiet", name: null }], inProgress: [{ projectSlug: "quiet", assignee: "q-1", claimedUntil: null }] }
          : { projects: [], inProgress: [] }
      ),
    });
    let terms = 0;
    const withTerms = chatApi({ store, who: async () => viewer, chief: async () => ({ name: "Chief of Staff", status: "claude-working" }), team: async () => team, now: () => T0, terminals: async () => (terms++, { names: ["q-1"], chief: null }) });
    page = (await (await withTerms.page(req("/api/chief/chat"))).json()) as Extract<ChatData, { ready: true }>;
    assert.deepEqual(
      page.starred?.map((p) => [p.slug, p.label, p.openThreads, p.needsYou, p.working, p.liveTickets]),
      [
        ["acccess", "acccess", 1, 1, 0, 0],
        ["armata", "Armata", 1, 0, 0, 0],
        ["quiet", "quiet", 0, 0, 0, 1],
      ],
    );
    assert.equal(page.threads[1].view, "waiting", "no worker or recent Chief activity");
    assert.equal(terms, 1, "a ticket held without a lease: the terminals asked");
    viewer = IOANA;
    page = (await (await withTerms.page(req("/api/chief/chat"))).json()) as Extract<ChatData, { ready: true }>;
    assert.deepEqual([page.starred, terms, asked], [[], 1, [PAUL.subject, IOANA.subject]]);
    delete (store as { starredLive?: unknown }).starredLive;
  });

  it("marks a thread seen for the person who asks", async () => {
    viewer = IOANA;
    assert.equal((await api().seen(req("/api/chief/chat/seen", "POST", { thread: 1 }))).status, 200);
    assert.ok(store.seen.get(IOANA.subject)?.has(1));
    assert.equal((await api().seen(req("/api/chief/chat/seen", "POST", { thread: null }))).status, 200);
    assert.ok(store.seen.get(IOANA.subject)?.has(0));
    assert.ok(!store.seen.get(PAUL.subject));
  });

  it("finds threads by their titles", async () => {
    const r = await out(await api().search(req("/api/chief/threads?q=invite")));
    assert.deepEqual((r.json.threads as { id: number }[]).map((t) => t.id), [1]);
  });

  it("the Claude connector's voice focus, additive: the owner's own session only; each read noted, in memory", async () => {
    // the connector's store on the test's clock, its owner Paul (src/lib/mcp/voice.ts does the same with the app's)
    const focus = new VoiceFocusStore(() => T0.getTime());
    const voice = { poll: (subject: string) => focus.polled(subject), focus: async (subject: string) => focusForSubject(focus, subject, "paul@example.com") };
    const withVoice = () => chatApi({ store, who: async () => viewer, chief: async () => ({ name: "Chief of Staff", status: "claude-working" }), team: async () => team, now: () => T0, voice });
    const read = async () => (await (await withVoice().page(req("/api/chief/chat"))).json()) as Extract<ChatData, { ready: true }>;
    assert.equal((await read()).voiceFocus, null, "the owner, nothing shown now");
    assert.equal(focus.lastPoll(PAUL.subject), T0.getTime());
    const f = focus.show("paul@example.com", 2).focus;
    assert.deepEqual((await read()).voiceFocus, { thread: "T-2", id: f.id, at: T0.toISOString() });
    viewer = IOANA;
    assert.ok(!("voiceFocus" in (await read())), "another person: not even the key");
    viewer = { subject: "admin", userId: null, name: "admin (shared login)", admin: true };
    assert.ok(!("voiceFocus" in (await read())), "the shared password login: never");
    assert.equal(focus.lastPoll("admin"), T0.getTime());
    // an admin without the connector wired: as before
    viewer = PAUL;
    assert.ok(!("voiceFocus" in ((await (await api().page(req("/api/chief/chat"))).json()) as object)));
  });

  it("a working thread's line, what it is doing now, additive: on its rail row and the thread open; read, never asked for; a failure leaves it out", async () => {
    const seen: { ids: number[]; admin: boolean }[] = [];
    const line = { text: "Training stage 3 on seed 2", source: "muse", at: T0.toISOString(), who: null, old: false, current: true, why: null } as const;
    const withDoing = (fail = false) =>
      chatApi({
        store,
        who: async () => viewer,
        chief: async () => ({ name: "Chief of Staff", status: "claude-working" }),
        team: async () => team,
        now: () => T0,
        doing: async (threads, me) => {
          if (fail) throw new Error("the rows can't be read");
          seen.push({ ids: threads.map((t) => t.id), admin: me.admin });
          return new Map(threads.filter((t) => t.view === "working").map((t) => [t.id, line]));
        },
      });
    const page = (await (await withDoing().page(req("/api/chief/chat?thread=2"))).json()) as Extract<ChatData, { ready: true }>;
    assert.deepEqual(page.threads.map((t) => [t.id, t.doing?.text ?? null]), [
      [1, null],
      [2, "Training stage 3 on seed 2"],
    ]);
    assert.equal(page.thread?.doing?.source, "muse");
    assert.deepEqual(seen, [{ ids: [1, 2], admin: true }]);
    const failed = (await (await withDoing(true).page(req("/api/chief/chat?thread=2"))).json()) as Extract<ChatData, { ready: true }>;
    assert.ok(failed.threads.every((t) => !("doing" in t)) && !("doing" in failed.thread!));
    // (without it wired: no line, as before)
    assert.ok(!("doing" in ((await (await api().page(req("/api/chief/chat?thread=2"))).json()) as Extract<ChatData, { ready: true }>).threads[1]));
  });
});

describe("chief chat api: the team and the starred tickets", () => {
  const ago = (min: number) => new Date(T0.getTime() - min * 60_000).toISOString();
  it("counts the chief's staff and advisors from its team source, with the staff its threads report, once each", async () => {
    team = {
      known: true,
      terminal: "Chief of Staff",
      agents: [
        { id: "a1", title: "Build the chat bar", role: "worker", family: "opus", state: "running", startedAt: ago(40), lastAt: ago(0), doing: "Running the tests" },
        { id: "a2", title: "Review the message path", role: "advisor", family: "fable", state: "quiet", startedAt: ago(20), lastAt: ago(6), doing: null },
        { id: "a3", title: "Old job", role: "worker", family: "sonnet", state: "done", startedAt: ago(300), lastAt: ago(200), doing: "Done." },
      ],
    };
    store.workers = [
      { threadId: 2, threadTitle: "Battles", name: "battles-1", state: "running", note: "23 of 40", agentId: "a1", startedAt: new Date(ago(40)), updatedAt: new Date(ago(1)) },
      { threadId: 2, threadTitle: "Battles", name: "codex review", state: "waiting", note: null, agentId: null, startedAt: new Date(ago(10)), updatedAt: new Date(ago(10)) },
    ];
    const r = (await (await api().team(req("/api/chief/team"))).json()) as TeamData;
    assert.deepEqual([r.team.workers, r.team.advisors, r.team.known], [2, 1, true]);
    assert.deepEqual(
      r.team.members.map((m) => [m.name, m.kind, m.state, m.thread?.id ?? null]),
      [
        ["Review the message path", "advisor", "quiet", null],
        ["codex review", "worker", "waiting", 2],
        ["battles-1", "worker", "running", 2],
      ],
    );
    // (one staffer, one entry: the thread's name and note on the agent's model and live line)
    const one = r.team.members.find((m) => m.key === "a:a1")!;
    assert.deepEqual([one.note, one.doing, one.brief, one.model, one.source, one.joined], ["23 of 40", "Running the tests", "Build the chat bar", "Opus", "both", "id"]);
  });

  it("no chief session: unknown, never zero; the threads' staff still listed", async () => {
    team = { known: false, why: "There's no Chief of Staff terminal." };
    store.workers = [{ threadId: 2, threadTitle: "Battles", name: "battles-1", state: "running", note: null, agentId: null, startedAt: T0, updatedAt: T0 }];
    const r = (await (await api().team(req("/api/chief/team"))).json()) as TeamData;
    assert.deepEqual([r.team.workers, r.team.advisors, r.team.known, r.team.why], [null, null, false, "There's no Chief of Staff terminal."]);
    assert.equal(r.team.members.length, 1);
    viewer = null;
    assert.equal((await api().team(req("/api/chief/team"))).status, 401);
  });

  it("the tickets of the projects the person signed in starred, theirs only, grouped; 401 signed out", async () => {
    const row = (id: number, status: string, over: Partial<StarredTickets["rows"][number]> = {}) => ({ id, projectSlug: "armata", projectName: "Armata", title: `Ticket ${id}`, status, assignee: null, claimedUntil: null, position: id, createdAt: T0, assignedAt: null, ...over });
    store.stars.set(PAUL.subject, {
      projects: [{ slug: "armata", name: "Armata" }, { slug: "quiet", name: null }],
      rows: [row(990, "open"), row(945, "in_progress", { assignee: "armata-945" }), row(991, "open"), row(992, "open"), row(993, "open")],
      links: [{ projectSlug: "armata", ticket: 945, kind: "thread", id: 2, title: "Battles" }],
    });
    store.stars.set(IOANA.subject, { projects: [{ slug: "acccess", name: "acccess" }], rows: [], links: [] });
    const r = (await (await api().tickets(req("/api/chief/tickets"))).json()) as TicketsData;
    assert.deepEqual(store.askedTickets, [PAUL.subject]);
    assert.equal(r.starred, 2);
    assert.deepEqual(
      r.projects.map((p) => [p.slug, p.inProgress.map((t) => [t.id, t.holder, t.links.map((l) => `${l.kind}:${l.id}`)]), p.open.map((t) => t.id), p.moreOpen]),
      [
        ["armata", [[945, "armata-945", ["thread:2"]]], [990, 991, 992], 1],
        ["quiet", [], [], 0],
      ],
    );
    // (no terminals to read here: claims unknown, nothing stale)
    assert.deepEqual([r.terminals, r.staleDays, r.projects[0].inProgress[0].claim, r.projects[0].counts], [false, 7, "unknown", { inProgress: 1, open: 4, stale: 0 }]);
    viewer = IOANA;
    const mine = (await (await api().tickets(req("/api/chief/tickets"))).json()) as TicketsData;
    assert.deepEqual(mine.projects.map((p) => p.slug), ["acccess"]);
    viewer = null;
    assert.equal((await api().tickets(req("/api/chief/tickets"))).status, 401);
  });

  it("the holders' terminals: the chief's crown, a lapsed claim, stale after 7 days without activity; read only when someone holds one", async () => {
    const days = (n: number) => new Date(T0.getTime() - n * 24 * 60 * 60_000);
    const row = (id: number, status: string, over: Partial<StarredTickets["rows"][number]> = {}) => ({ id, projectSlug: "genie", projectName: null, title: `Ticket ${id}`, status, assignee: null, claimedUntil: null, position: id, createdAt: days(60), assignedAt: null, ...over });
    store.stars.set(PAUL.subject, {
      projects: [{ slug: "genie", name: null }],
      rows: [row(102, "in_progress", { assignee: "genie-92", assignedAt: days(50), activeAt: days(50) }), row(103, "in_progress", { assignee: "Chief of Staff", assignedAt: days(1), activeAt: days(1) })],
      links: [{ projectSlug: "genie", ticket: 103, kind: "decision", id: 21, title: "Push it", state: "open" }],
    });
    let asked = 0;
    const withTerms = (terms: { names: string[]; chief: string | null } | null) =>
      chatApi({ store, who: async () => viewer, chief: async () => ({ name: "Chief of Staff", status: "claude-working" }), team: async () => team, now: () => T0, terminals: async () => (asked++, terms) });
    const r = (await (await withTerms({ names: ["Chief of Staff", "spiri-14"], chief: "Chief of Staff" }).tickets(req("/api/chief/tickets"))).json()) as TicketsData;
    assert.equal(r.terminals, true);
    assert.deepEqual(
      r.projects[0].inProgress.map((t) => [t.id, t.claim, t.stale, t.chief, t.links.map((l) => l.open)]),
      [
        [102, "lapsed", true, false, []],
        [103, "live", false, true, [true]],
      ],
    );
    assert.equal(r.projects[0].counts.stale, 1);
    // tmux not answering: unknown, nothing stale
    const u = (await (await withTerms(null).tickets(req("/api/chief/tickets"))).json()) as TicketsData;
    assert.deepEqual([u.terminals, u.projects[0].inProgress.map((t) => [t.claim, t.stale])], [false, [["unknown", false], ["unknown", false]]]);
    // nothing in progress or held: the terminals aren't asked
    store.stars.set(PAUL.subject, { projects: [{ slug: "genie", name: null }], rows: [row(5, "open")], links: [] });
    asked = 0;
    await withTerms({ names: [], chief: null }).tickets(req("/api/chief/tickets"));
    assert.equal(asked, 0);
  });
});
