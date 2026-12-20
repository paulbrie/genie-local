// The project panel's composition (panel-core.ts): pure. Which tickets, decisions and threads it lists and in which
// order, its caps, a thread of no project here (its own staff, decisions and what happened), and its words.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import type { DecisionView } from "./api";
import type { ThreadDetail, ThreadSummary, WorkerView } from "./chat-api";
import {
  changesWords,
  ownFacts,
  OWN_SHOWN,
  PANEL_TICKETS,
  panelDecisions,
  panelThreads,
  panelTickets,
  shortSubject,
  syncWords,
  threadIdsOf,
  ticketsWords,
  withChiefWords,
} from "./panel-core";
import { groupTickets, type TicketRow, type TicketView } from "./tickets-core";
import type { TimelineItem } from "./timeline-core";

const NOW = new Date("2026-12-20T18:00:00Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();

function row(id: number, status: string, position: number, over: Partial<TicketRow> = {}): TicketRow {
  return { id, projectSlug: "armata", projectName: "Armata", title: `Ticket ${id}`, status, assignee: null, claimedUntil: null, position, createdAt: new Date(ago(60 * 24)), assignedAt: null, ...over };
}

function decision(number: number, over: Partial<DecisionView> = {}): DecisionView {
  return {
    number,
    kind: "push",
    kindLabel: "push",
    oneByOne: false,
    title: `Decision ${number}`,
    context: null,
    ifYes: null,
    ifNo: null,
    checked: null,
    notChecked: null,
    risk: null,
    waitingOn: null,
    project: null,
    ticket: null,
    subject: null,
    options: [],
    state: "open",
    snoozedUntil: null,
    askedAt: ago(100),
    lastAskedAt: ago(100),
    timesAsked: 1,
    answer: null,
    questionsWaiting: 0,
    withdrawnWhy: null,
    closedAt: null,
    events: [],
    threadId: null,
    ...over,
  };
}

function thread(id: number, over: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id,
    title: `Thread ${id}`,
    view: "working",
    state: "working",
    origin: "chief",
    project: "armata",
    projectTag: { slug: "armata", label: "Armata", known: true },
    ticket: null,
    line: "",
    badge: "working",
    waitingDecisions: 0,
    openDecisions: 0,
    liveWorkers: 0,
    unanswered: 0,
    unread: false,
    changedAt: ago(id),
    closedAt: null,
    ...over,
  };
}

describe("the panel's tickets", () => {
  const grouped = (rows: TicketRow[]) => groupTickets(rows, [], NOW, { openShown: 500 })[0];

  it("in progress first, then to do by the board's order, capped, with how many more", () => {
    const rows = [row(1, "open", 1), row(2, "in_progress", 5, { assignee: "armata-3", assignedAt: new Date(ago(30)) }), row(3, "open", 0), ...Array.from({ length: 10 }, (_, i) => row(10 + i, "open", 10 + i)), row(4, "done", 0)];
    const t = panelTickets(grouped(rows));
    assert.equal(PANEL_TICKETS, 8);
    assert.deepEqual(t.shown.map((x) => x.id), [2, 3, 1, 10, 11, 12, 13, 14]);
    assert.deepEqual(t.counts, { inProgress: 1, open: 12, stale: 0 });
    assert.equal(t.more, 13 - 8);
    assert.equal(t.mine, null);
    assert.equal(t.shown[0].holder, "armata-3", "who holds it, as the tickets block says");
  });

  it("the thread's own ticket is marked, and shown even past the cap", () => {
    const rows = Array.from({ length: 12 }, (_, i) => row(i + 1, "open", i));
    const inCap = panelTickets(grouped(rows), { ticket: 3 });
    assert.equal(inCap.mine, 3);
    assert.equal(inCap.shown.length, 8);
    const past = panelTickets(grouped(rows), { ticket: 11 });
    assert.equal(past.mine, 11);
    assert.deepEqual(past.shown.map((x) => x.id), [1, 2, 3, 4, 5, 6, 7, 8, 11]);
    assert.equal(past.more, 3);
    assert.equal(panelTickets(grouped(rows), { ticket: 99 }).mine, null, "not open here: not marked (the API says what it is)");
  });

  it("nothing open: no rows, nothing more", () => {
    assert.deepEqual(panelTickets(undefined), { counts: { inProgress: 0, open: 0, stale: 0 }, shown: [], more: 0, mine: null });
    assert.deepEqual(panelTickets(grouped([row(1, "done", 0)])).shown, []);
  });

  it("a cap of its own", () => {
    const rows = Array.from({ length: 5 }, (_, i) => row(i + 1, "in_progress", i));
    const t = panelTickets(grouped(rows), { cap: 2 });
    assert.deepEqual([t.shown.length, t.more], [2, 3]);
  });
});

describe("the panel's decisions", () => {
  const list = [
    decision(1, { project: "armata", askedAt: ago(50) }),
    decision(2, { project: "armata", askedAt: ago(200) }),
    decision(3, { project: null, threadId: 7, askedAt: ago(10) }),
    decision(4, { project: "other", threadId: 9 }),
    decision(5, { project: "armata", state: "snoozed", snoozedUntil: ago(-60) }),
    decision(6, { project: "armata", state: "snoozed", snoozedUntil: ago(-30) }),
    decision(7, { project: "armata", state: "answered", answer: { option: "Yes", comment: null, by: "Paul", at: ago(30), delivery: "told" } }),
    decision(8, { project: "armata", state: "answered", answer: { option: "No", comment: null, by: "Ioana", at: ago(5), delivery: "told" } }),
    decision(9, { project: "armata", state: "answered", answer: { option: "Yes", comment: null, by: "Paul", at: ago(90), delivery: "told" } }),
    decision(10, { project: "armata", state: "answered", answer: { option: "Yes", comment: null, by: "Paul", at: ago(120), delivery: "told" } }),
    decision(11, { project: "armata", state: "done" }),
  ];

  it("its own (by project, or asked in one of its threads): open oldest first, then put off soonest back; answered latest first, capped", () => {
    const d = panelDecisions(list, { slug: "armata", threads: [7] });
    assert.deepEqual(d.waiting.map((x) => x.number), [2, 1, 3, 6, 5]);
    assert.deepEqual(d.withChief.map((x) => x.number), [8, 7, 9]);
    assert.equal(d.moreWithChief, 1);
  });

  it("another project's and closed ones are left out; none at all is empty", () => {
    const d = panelDecisions(list, { slug: "armata" });
    assert.ok(!d.waiting.some((x) => x.number === 4 || x.number === 3 || x.number === 11));
    assert.deepEqual(panelDecisions(null, { slug: "armata" }), { waiting: [], withChief: [], moreWithChief: 0 });
  });

  it("the thread ids of a project, the thread open's too", () => {
    const ts = [thread(1), thread(2, { project: "other" }), thread(3)];
    assert.deepEqual(threadIdsOf(ts, "armata", 9), [1, 3, 9]);
    assert.deepEqual(threadIdsOf(ts, "armata", 1), [1, 3]);
  });
});

describe("the panel's threads", () => {
  const ts = [
    thread(1, { view: "done", state: "done", changedAt: ago(5) }),
    thread(2, { view: "working", changedAt: ago(40) }),
    thread(3, { view: "needs_you", changedAt: ago(300) }),
    thread(4, { view: "working", changedAt: ago(10) }),
    thread(5, { view: "closed", closedAt: ago(60), changedAt: ago(60) }),
    thread(6, { view: "needs_you", changedAt: ago(2) }),
    thread(7, { project: "other", view: "needs_you" }),
    thread(8, { project: null, projectTag: null, view: "needs_you" }),
  ];

  it("needs you, then working, each the latest changed first; done and closed after, apart; the thread open left out", () => {
    const r = panelThreads(ts, { slug: "armata", current: 4 });
    assert.deepEqual(r.live.map((t) => t.id), [6, 3, 2]);
    assert.deepEqual(r.done.map((t) => t.id), [1, 5]);
  });

  it("a tag's threads the same way; nothing else", () => {
    assert.deepEqual(panelThreads(ts, { slug: "other", current: null }).live.map((t) => t.id), [7]);
    assert.deepEqual(panelThreads(ts, { slug: "nothing", current: null }), { live: [], done: [] });
  });
});

describe("a thread of no project here: its own facts", () => {
  const w = (name: string, state: WorkerView["state"], updated: number): WorkerView => ({ name, state, note: null, startedAt: ago(updated + 10), updatedAt: ago(updated) });
  const item = (n: number): TimelineItem => ({ key: `k${n}`, at: ago(100 - n), kind: "opened", tone: "idle", text: `Step ${n}`, detail: null, decision: null, ref: null, until: null });
  const detail = (over: Partial<ThreadDetail> = {}) =>
    ({
      workers: [w("finished-old", "finished", 50), w("runner", "running", 5), w("failed", "failed", 20), w("waiter", "waiting", 2), w("finished-new", "finished", 1)],
      decisions: [decision(1, { state: "answered", askedAt: ago(10) }), decision(2, { state: "open", askedAt: ago(100) }), decision(3, { state: "withdrawn" }), decision(4, { state: "snoozed" }), decision(5, { state: "open", askedAt: ago(5) })],
      timeline: Array.from({ length: 9 }, (_, i) => item(i + 1)),
      ...over,
    }) as Pick<ThreadDetail, "workers" | "decisions" | "timeline">;

  it("staff at work first, then failed, then finished, the latest word first", () => {
    assert.deepEqual(ownFacts(detail()).staff.map((x) => x.name), ["runner", "waiter", "failed", "finished-new", "finished-old"]);
  });

  it("decisions open, put off, answered, then closed; the latest asked first within each", () => {
    assert.deepEqual(ownFacts(detail()).decisions.map((x) => x.number), [5, 2, 4, 1, 3]);
  });

  it("the latest of what happened, oldest first, and how many earlier", () => {
    const f = ownFacts(detail());
    assert.deepEqual(f.timeline.map((x) => x.text), ["Step 5", "Step 6", "Step 7", "Step 8", "Step 9"]);
    assert.equal(f.earlier, 4);
  });

  it("capped, with how many more; nothing is empty", () => {
    const many = ownFacts(detail({ workers: Array.from({ length: 9 }, (_, i) => w(`s${i}`, "running", i)), decisions: Array.from({ length: 8 }, (_, i) => decision(i + 1)) }));
    assert.deepEqual([many.staff.length, many.moreStaff, many.decisions.length, many.moreDecisions], [OWN_SHOWN.staff, 3, OWN_SHOWN.decisions, 2]);
    assert.deepEqual(ownFacts({ workers: [], decisions: [], timeline: [] }), { staff: [], moreStaff: 0, decisions: [], moreDecisions: 0, timeline: [], earlier: 0 });
  });
});

describe("the panel's words", () => {
  it("a branch against origin", () => {
    assert.equal(syncWords({ origin: true, onOrigin: true, ahead: 0, behind: 0 }), "in step with origin");
    assert.equal(syncWords({ origin: true, onOrigin: true, ahead: 2, behind: 1 }), "2 ahead, 1 behind origin");
    assert.equal(syncWords({ origin: true, onOrigin: true, ahead: 0, behind: 3 }), "3 behind origin");
    assert.equal(syncWords({ origin: true, onOrigin: false, ahead: 1, behind: 0 }), "not on origin · 1 commit to push");
    assert.equal(syncWords({ origin: false, onOrigin: false, ahead: 4, behind: 0 }), "no origin remote · 4 commits on no remote");
    assert.equal(syncWords(null), "detached HEAD");
  });

  it("changes, counts, an answer", () => {
    assert.equal(changesWords(0), "nothing uncommitted");
    assert.equal(changesWords(1), "1 uncommitted change");
    assert.equal(changesWords(12), "12 uncommitted changes");
    assert.equal(ticketsWords({ inProgress: 3, open: 7, stale: 0 }), "3 in progress · 7 to do");
    assert.equal(ticketsWords({ inProgress: 0, open: 1, stale: 0 }), "1 to do");
    assert.equal(ticketsWords({ inProgress: 0, open: 0, stale: 0 }), "nothing open");
    assert.equal(withChiefWords(decision(1, { answer: { option: "Yes", comment: null, by: "Paul", at: ago(1), delivery: "told" } })), "Yes · Paul");
  });

  it("a commit's subject on one line, cut at a word", () => {
    assert.equal(shortSubject("admin: fix the thing\n\nlong body"), "admin: fix the thing");
    const long = "admin: the Remote Control page's local models also speak the OpenAI-style dialect, so the owner's Mac lists";
    const s = shortSubject(long, 60);
    assert.ok(s.length <= 60, s);
    assert.ok(s.endsWith("…"));
    assert.ok(long.startsWith(s.slice(0, -1)));
    assert.ok(!/\s…$/.test(s));
  });

  it("a ticket view is what the tickets block draws (the panel reuses its row)", () => {
    const v: TicketView = groupTickets([row(1, "in_progress", 0, { assignee: null })], [], NOW)[0].inProgress[0];
    assert.equal(v.holder, null);
    assert.equal(v.status, "in_progress");
  });
});
