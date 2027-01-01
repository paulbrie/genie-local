// A thread's timeline on the Chief of Staff page (timeline-core.ts): the server's own lines read back, the order (ties
// in one transaction), what falls back to the staff rows and the decisions, folding, a thread with nothing. Pure.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { EVENT_LINE } from "./chat-core";
import { buildTimeline, foldTimeline, linesInTimeline, parseEventLine, TIMELINE_SHOWN, type TimelineInput } from "./timeline-core";

const T0 = new Date("2026-12-18T17:00:00Z");
const at = (min: number) => new Date(T0.getTime() + min * 60_000).toISOString();

const thread = (over: Partial<TimelineInput["thread"]> = {}): TimelineInput["thread"] => ({
  createdAt: at(0),
  origin: "chief",
  createdBy: null,
  summaryAt: null,
  closedAt: null,
  closedHow: null,
  closedBy: null,
  ...over,
});
const input = (over: Partial<TimelineInput> = {}): TimelineInput => ({ thread: thread(), from: null, lines: [], workers: [], decisions: [], events: [], ...over });
const ev = (id: number, number: number, type: string, min: number, over: Partial<TimelineInput["events"][number]> = {}): TimelineInput["events"][number] => ({
  id,
  number,
  type,
  option: null,
  body: null,
  outcome: null,
  ref: null,
  until: null,
  by: null,
  at: at(min),
  ...over,
});

describe("a thread's own lines, read back", () => {
  it("every line the server writes says what it wrote", () => {
    assert.deepEqual(parseEventLine(EVENT_LINE.projectMoved("Paul", "chetani", "cluj-twin")), { t: "project", by: "Paul", from: "chetani", to: "cluj-twin" });
    assert.deepEqual(parseEventLine(EVENT_LINE.projectMoved("the chief", null, "chetani")), { t: "project", by: "the chief", from: null, to: "chetani" });
    assert.deepEqual(parseEventLine(EVENT_LINE.projectMoved("Paul", "chetani", null)), { t: "project", by: "Paul", from: "chetani", to: null });
    assert.deepEqual(parseEventLine(EVENT_LINE.reopenedOnWrite("Ioana")), { t: "reopened", by: "Ioana", wrote: true, state: null });
    assert.deepEqual(parseEventLine(EVENT_LINE.reopenedByChief("needs_you")), { t: "reopened", by: "the chief", wrote: false, state: "needs_you" });
    assert.deepEqual(parseEventLine(EVENT_LINE.reopenedBy("Paul")), { t: "reopened", by: "Paul", wrote: false, state: null });
    for (const s of ["working", "waiting", "needs_you", "done"] as const) assert.deepEqual(parseEventLine(EVENT_LINE.marked(s)), { t: "state", state: s });
    assert.deepEqual(parseEventLine(EVENT_LINE.closedAuto()), { t: "closed", how: "auto", by: null, why: null });
    assert.deepEqual(parseEventLine(EVENT_LINE.closedByChief(null)), { t: "closed", how: "chief", by: null, why: null });
    assert.deepEqual(parseEventLine(EVENT_LINE.closedByChief("shipped in v2.3")), { t: "closed", how: "chief", by: null, why: "shipped in v2.3" });
    assert.deepEqual(parseEventLine(EVENT_LINE.closedBy("Paul")), { t: "closed", how: "admin", by: "Paul", why: null });
    assert.deepEqual(parseEventLine(EVENT_LINE.closedBy(null)), { t: "closed", how: "admin", by: "an admin", why: null });
    assert.deepEqual(parseEventLine(EVENT_LINE.decisionAsked(12, "Push armata's 3 commits for #945 to origin main")), { t: "asked", number: 12 });
    assert.deepEqual(parseEventLine(EVENT_LINE.staff("battles-1", "running", "23 of 40")), { t: "staff", name: "battles-1", state: "running", note: "23 of 40" });
    assert.deepEqual(parseEventLine(EVENT_LINE.staff("reviewer", "finished", null)), { t: "staff", name: "reviewer", state: "finished", note: null });
    assert.equal(parseEventLine("Something else."), null);
    assert.equal(parseEventLine("Staff nobody"), null);
  });

  it("a staffer's name is the thread's own, even with \": \" in it; a note may hold anything", () => {
    const line = EVENT_LINE.staff("codex: review", "failed", "exit 1: tests · 3 failed");
    assert.deepEqual(parseEventLine(line, ["codex", "codex: review"]), { t: "staff", name: "codex: review", state: "failed", note: "exit 1: tests · 3 failed" });
    // (without the names, up to the first ": <state>")
    assert.deepEqual(parseEventLine(EVENT_LINE.staff("a b", "waiting", null)), { t: "staff", name: "a b", state: "waiting", note: null });
  });
});

describe("a thread's timeline", () => {
  it("a thread with nothing: its opening alone, nothing folded", () => {
    const items = buildTimeline(input());
    assert.deepEqual(
      items.map((x) => [x.kind, x.text, x.tone]),
      [["opened", "Opened by the chief", "idle"]],
    );
    assert.deepEqual(foldTimeline(items, false), { items, hidden: 0 });
  });

  it("opened by a person from a main-chat message: who, which, and what it said", () => {
    const [o] = buildTimeline(input({ thread: thread({ origin: "user", createdBy: "Ioana" }), from: { id: 57, by: "Paul", author: "user", text: "run **40** battles\nplease" } }));
    assert.deepEqual([o.text, o.detail], ["Opened by Ioana from M-57 in General", "Paul: run 40 battles please"]);
    const [c] = buildTimeline(input({ from: { id: 3, by: null, author: "chief", text: "On it." } }));
    assert.equal(c.detail, "the chief: On it.");
    const [n] = buildTimeline(input({ from: { id: 4, by: "Paul", author: "user", text: " \u200b" } }));
    assert.deepEqual([n.text, n.detail], ["Opened by the chief from M-4 in General", null], "no words (attachments alone): no quote");
  });

  it("everything in time order: staff, decisions asked, answered and their outcomes, states, closed, opened again", () => {
    const items = buildTimeline(
      input({
        thread: thread({ summaryAt: at(50), closedAt: at(90), closedHow: "admin", closedBy: "Paul" }),
        workers: [{ name: "battles-1", state: "finished", note: "40 of 40", startedAt: at(5), updatedAt: at(43) }],
        lines: [
          { id: 10, at: at(5), body: EVENT_LINE.staff("battles-1", "running", "starting") },
          { id: 11, at: at(10), body: EVENT_LINE.decisionAsked(12, "Push armata's 3 commits for #945 to origin main") },
          { id: 12, at: at(43), body: EVENT_LINE.staff("battles-1", "finished", "40 of 40") },
          { id: 13, at: at(60), body: EVENT_LINE.marked("done") },
          { id: 14, at: at(90), body: EVENT_LINE.closedBy("Paul") },
          { id: 15, at: at(95), body: EVENT_LINE.reopenedOnWrite("Ioana") },
        ],
        decisions: [{ number: 12, title: "Push armata's 3 commits for #945 to origin main", askedAt: at(10), answer: { option: "Yes", by: "Paul", at: at(20) } }],
        events: [
          ev(100, 12, "opened", 10, { by: "cli:paul@Chief of Staff" }),
          ev(101, 12, "answer", 20, { option: "Yes", by: "Paul", body: "go" }),
          ev(102, 12, "outcome", 30, { outcome: "pushed", body: "3 commits to origin main", ref: "a1b2c3d" }),
          // (another thread's decision: not this one's)
          ev(103, 13, "opened", 31),
        ],
      }),
    );
    assert.deepEqual(
      items.map((x) => [x.at, x.kind, x.text, x.tone, x.decision]),
      [
        [at(0), "opened", "Opened by the chief", "idle", null],
        [at(5), "staff", "Staff battles-1 started", "work", null],
        [at(10), "asked", "D-12 asked: Push armata's 3 commits for #945 to origin main", "need", 12],
        [at(20), "answered", "Paul answered D-12: Yes", "chief", 12],
        [at(30), "outcome", "D-12 pushed", "done", 12],
        [at(43), "staff", "Staff battles-1 finished after 38 min", "done", null],
        [at(50), "summary", "Where it stands last updated", "chief", null],
        [at(60), "state", "The chief marked it done", "done", null],
        [at(90), "closed", "Closed by Paul", "idle", null],
        [at(95), "reopened", "Opened again: Ioana wrote in it", "idle", null],
      ],
    );
    const out = items.find((x) => x.kind === "outcome")!;
    assert.deepEqual([out.detail, out.ref], ["3 commits to origin main", "a1b2c3d"]);
    assert.equal(items.find((x) => x.kind === "answered")!.detail, "go");
    assert.equal(items[1].detail, "starting");
    // (a staff row names its staffer, as the thread has it, for its details to open; no other row does)
    assert.deepEqual(items.filter((x) => x.staff).map((x) => [x.kind, x.staff]), [["staff", "battles-1"], ["staff", "battles-1"]]);
    assert.equal(items.filter((x) => x.kind !== "staff").some((x) => "staff" in x), false);
    assert.equal(new Set(items.map((x) => x.key)).size, items.length, "keys are unique");
  });

  it("ties (one transaction): opened before where it stands; asked before answered; the records' own order after that", () => {
    const items = buildTimeline(
      input({
        thread: thread({ summaryAt: at(0) }),
        decisions: [
          { number: 4, title: "Deploy the admin to the live server now", askedAt: at(0), answer: null },
          { number: 3, title: "Send the weekly mail to the customers", askedAt: at(0), answer: null },
        ],
        events: [ev(9, 4, "opened", 0), ev(8, 3, "opened", 0), ev(10, 3, "answer", 0, { option: "No", by: "Ana" })],
      }),
    );
    assert.deepEqual(
      items.map((x) => x.text),
      ["Opened by the chief", "D-3 asked: Send the weekly mail to the customers", "D-4 asked: Deploy the admin to the live server now", "Ana answered D-3: No", "Where it stands last updated"],
    );
  });

  it("a staffer's history from its lines: started, waiting, running again, failed, started again; its last run's length", () => {
    const items = buildTimeline(
      input({
        workers: [{ name: "codex review", state: "finished", note: null, startedAt: at(40), updatedAt: at(40.5) }],
        lines: [
          { id: 1, at: at(1), body: EVENT_LINE.staff("codex review", "running", null) },
          { id: 2, at: at(3), body: EVENT_LINE.staff("codex review", "waiting", "for D-4") },
          { id: 3, at: at(9), body: EVENT_LINE.staff("codex review", "running", null) },
          { id: 4, at: at(21), body: EVENT_LINE.staff("codex review", "failed", "tests") },
          { id: 5, at: at(40), body: EVENT_LINE.staff("codex review", "running", null) },
          { id: 6, at: at(40.5), body: EVENT_LINE.staff("codex review", "finished", null) },
        ],
      }),
    );
    assert.deepEqual(
      items.slice(1).map((x) => [x.text, x.tone]),
      [
        ["Staff codex review started", "work"],
        ["Staff codex review waiting", "idle"],
        ["Staff codex review running again", "work"],
        ["Staff codex review failed after 12 min", "need"],
        ["Staff codex review started again", "work"],
        ["Staff codex review finished in under a minute", "done"],
      ],
    );
  });

  it("falls back on the records when no line says it: a staffer's row, a decision without its events, the close", () => {
    const items = buildTimeline(
      input({
        thread: thread({ closedAt: at(80), closedHow: "auto" }),
        workers: [
          { name: "w1", state: "running", note: "half way", startedAt: at(2), updatedAt: at(30) },
          { name: "w2", state: "failed", note: "out of memory", startedAt: at(3), updatedAt: at(5) },
        ],
        decisions: [{ number: 7, title: "Close ticket #12 of armata as done", askedAt: at(4), answer: { option: "Yes", by: "Paul", at: at(6), comment: null } }],
      }),
    );
    assert.deepEqual(
      items.map((x) => [x.at, x.text, x.detail]),
      [
        [at(0), "Opened by the chief", null],
        [at(2), "Staff w1 started", "half way"],
        [at(3), "Staff w2 started", null],
        [at(4), "D-7 asked: Close ticket #12 of armata as done", null],
        [at(5), "Staff w2 failed after 2 min", "out of memory"],
        [at(6), "Paul answered D-7: Yes", null],
        [at(80), "Closed by itself, 30 min after its last outcome", null],
      ],
    );
    // a close its line says isn't said twice
    const once = buildTimeline(input({ thread: thread({ closedAt: at(80), closedHow: "chief" }), lines: [{ id: 1, at: at(80), body: EVENT_LINE.closedByChief("done with it") }] }));
    assert.deepEqual(
      once.filter((x) => x.kind === "closed").map((x) => [x.text, x.detail]),
      [["Closed by the chief", "done with it"]],
    );
  });

  it("asked again, a question, put off, withdrawn", () => {
    const items = buildTimeline(
      input({
        decisions: [{ number: 5, title: "Spend 40 EUR on a second server", askedAt: at(1), answer: null }],
        events: [ev(1, 5, "opened", 1), ev(2, 5, "question", 2, { by: "Ana", body: "Why now?" }), ev(3, 5, "later", 3, { by: "Ana", until: at(63) }), ev(4, 5, "merged", 70), ev(5, 5, "withdrawn", 80, { body: "Not needed any more" })],
      }),
    );
    assert.deepEqual(
      items.slice(1).map((x) => [x.kind, x.text, x.detail, x.until]),
      [
        ["asked", "D-5 asked: Spend 40 EUR on a second server", null, null],
        ["question", "Ana asked about D-5", "Why now?", null],
        ["later", "Ana put D-5 off", null, at(63)],
        ["asked_again", "D-5 asked again", null, null],
        ["withdrawn", "D-5 withdrawn", "Not needed any more", null],
      ],
    );
  });

  it("names, titles and notes as plain text: hidden and bidi characters dropped", () => {
    const items = buildTimeline(
      input({
        thread: thread({ origin: "user", createdBy: "Ana‮​" }),
        lines: [{ id: 1, at: at(1), body: EVENT_LINE.staff("w⁦x", "running", "<b>note</b>") }],
        workers: [{ name: "w⁦x", state: "running", note: "<b>note</b>", startedAt: at(1), updatedAt: at(1) }],
      }),
    );
    assert.deepEqual(
      items.map((x) => [x.text, x.detail]),
      [
        ["Opened by Ana", null],
        ["Staff wx started", "<b>note</b>"],
      ],
    );
  });
});

describe("folding a timeline", () => {
  const list = Array.from({ length: 14 }, (_, i) => i);
  it(`the latest ${TIMELINE_SHOWN} folded, and how many earlier; all when asked or when it is short`, () => {
    assert.deepEqual(foldTimeline(list, false), { items: [8, 9, 10, 11, 12, 13], hidden: 8 });
    assert.deepEqual(foldTimeline(list, true), { items: list, hidden: 0 });
    assert.deepEqual(foldTimeline(list.slice(0, 6), false), { items: [0, 1, 2, 3, 4, 5], hidden: 0 });
    assert.deepEqual(foldTimeline(list.slice(0, 7), false), { items: [1, 2, 3, 4, 5, 6], hidden: 1 });
    assert.deepEqual(foldTimeline([], false), { items: [], hidden: 0 });
  });
});

describe("the thread's chat beside its timeline", () => {
  it("leaves out only the lines the timeline says: read into a row, or a decision asked that it has; never another", () => {
    const lines = [
      { id: 1, at: at(1), body: EVENT_LINE.staff("w", "running", null) },
      { id: 2, at: at(2), body: EVENT_LINE.decisionAsked(7, "Push it") },
      { id: 3, at: at(3), body: EVENT_LINE.decisionAsked(8, "One the timeline doesn't have") },
      { id: 4, at: at(4), body: "A sentence of a later version." },
    ];
    const items = buildTimeline(
      input({
        lines: lines.slice(0, 2),
        workers: [{ name: "w", state: "running", note: null, startedAt: at(1), updatedAt: at(1) }],
        decisions: [{ number: 7, title: "Push it", askedAt: at(2), answer: null }],
        events: [ev(1, 7, "opened", 2)],
      }),
    );
    const told = linesInTimeline(items);
    assert.deepEqual(
      [...lines, { id: 5, at: at(5), body: EVENT_LINE.marked("done") }].map((l) => told(l)),
      [true, true, false, false, false],
      "a line past those the timeline read stays in the chat",
    );
  });
});
