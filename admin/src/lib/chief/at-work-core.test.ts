// The "at work" blocks' scope and words (at-work-core.ts) on transcripts made here and parsed (at-work-parse.ts): a
// message's block from its delivery's prompt (or when the CLI printed it) to its reply or its turn's end; told but not
// taken up; two messages in one turn (the second put into it after a call's answer); deliveries matched in order; a
// turn that ends with no reply, then the reply in a later turn; the end of a turn told by its words, its terminal and
// the quiet; a thread's message; and what the page does with an answer (merge, words, pace).
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  chiefStateOf,
  cursorRev,
  foldWords,
  headWords,
  leadOf,
  mergeWork,
  stepsIn,
  WORK_BLOCK_STEPS,
  WORK_POLL_MS,
  workBlocks,
  workPollMs,
  type WorkBlock,
  type WorkMessage,
  type WorkStep,
} from "./at-work-core";
import { ingestWorkLine, newWorkParse, type WorkParse } from "./at-work-parse";

const T0 = Date.parse("2026-12-30T10:00:00.000Z");
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();
const date = (s: number) => new Date(T0 + s * 1000);
/** a transcript written as a script: each line at its second */
type Line = [number, Record<string, unknown>];
const base = (s: number) => ({ isSidechain: false, cwd: "/opt/project", sessionId: "c0ffee00-1111", timestamp: iso(s) });
const say = (s: number, text: string, stop: string | null = null): Line => [s, { ...base(s), type: "assistant", message: { id: `w${s}`, role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text }], stop_reason: stop } }];
const bash = (s: number, id: string, description: string): Line => [s, { ...base(s), type: "assistant", message: { id: `m${id}`, role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", id, name: "Bash", input: { command: "true", description } }], stop_reason: "tool_use" } }];
const done = (s: number, id: string): Line => [s, { ...base(s), type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } }];
const LINE = (where: string) => `Chat: 1 new message from "Paul" on the Chief of Staff page (${where}). Read it with: npm --prefix /opt/project/admin run -s cos -- chat unread`;
const prompt = (s: number, where = "main chat"): Line => [s, { ...base(s), type: "user", message: { role: "user", content: `Act as Chief of Staff. ${LINE(where)}` } }];
const queued = (s: number, where = "main chat"): Line => [s, { ...base(s), type: "attachment", attachment: { type: "queued_command", prompt: LINE(where) } }];

function parse(lines: Line[], fromStart = true): WorkParse {
  const p = newWorkParse(fromStart);
  for (const [, l] of lines) ingestWorkLine(p, JSON.stringify(l));
  return p;
}
const msg = (id: number, told: number | null, over: Partial<WorkMessage> = {}): WorkMessage => ({ id, threadId: null, toldAt: told === null ? null : date(told), readAt: null, answeredAt: null, ...over });
const texts = (p: WorkParse, b: WorkBlock) => stepsIn(p, b.from, b.to).map((s) => s.text);

describe("a message's block", () => {
  it("from its delivery's prompt to its reply: the steps between, its commands counted, nothing after", () => {
    const p = parse([prompt(5), bash(9, "a", "Read the new message"), done(10, "a"), say(20, "Looking at the relay."), bash(30, "b", "Run the relay's tests"), done(300, "b"), bash(360, "c", "Reply to Paul"), done(362, "c"), say(363, "Replied.", "end_turn")]);
    const [b] = workBlocks(p, [msg(12, 5.1, { readAt: date(11), answeredAt: date(361.5) })], date(400), "idle");
    assert.equal(b.state, "done");
    assert.equal(b.startedAt, iso(5));
    assert.equal(b.endedAt, iso(361.5));
    assert.deepEqual(texts(p, b), ["Read the new message", "Looking at the relay.", "Run the relay's tests", "Reply to Paul"]);
    assert.equal(b.commands, 3);
    assert.equal(b.steps, 4);
    assert.equal(foldWords(b, date(400)), "worked 6 min · 3 commands");
  });

  it("live while at work, with what it is doing; waiting for its terminal's prompt; thinking between calls", () => {
    const p = parse([prompt(5), bash(9, "a", "Read the new message"), done(10, "a"), bash(30, "b", "Run the tests")]);
    const [b] = workBlocks(p, [msg(12, 5.1, { readAt: date(11) })], date(200), "working");
    assert.equal(b.state, "live");
    assert.equal(b.to, null);
    assert.equal(b.doing, "running a command");
    assert.deepEqual(headWords(b, date(200)), ["Working", "3 min", "running a command"]);
    assert.equal(workBlocks(p, [msg(12, 5.1)], date(200), "input")[0].doing, "waiting for an answer in its terminal");
    const q = parse([prompt(5), bash(9, "a", "Read the new message"), done(10, "a")]);
    assert.equal(workBlocks(q, [msg(12, 5.1)], date(12), "working")[0].doing, "thinking");
    assert.deepEqual(headWords(workBlocks(q, [msg(12, 5.1)], date(12), "working")[0], date(12)), ["Working", "just started", "thinking"]);
  });

  it("told while the chief is on something else: waiting, with what it is busy with, no lines; none past 6 hours", () => {
    const p = parse([prompt(0, "thread T-3"), bash(4, "a", "Run the build")]);
    const [b] = workBlocks(p, [msg(12, 60)], date(70), "working");
    assert.equal(b.state, "waiting");
    assert.equal(b.steps, 0);
    assert.deepEqual(headWords(b, date(70)), ["Waiting", "the chief is busy with something else: running a command"]);
    const [idle] = workBlocks(p, [msg(12, 60)], date(70), "idle");
    assert.deepEqual(headWords(idle, date(70)), ["Told", "the chief hasn't taken it up yet"]);
    assert.deepEqual(workBlocks(p, [msg(12, 60)], date(60 + 7 * 3600), "idle"), []);
  });

  it("two messages in one turn: the second from when it was put into the turn, each to its reply; the latest leads", () => {
    const lines = [prompt(5), bash(9, "a", "Read the first message"), done(10, "a"), bash(20, "b", "Run the long build"), done(200, "b"), queued(200.5), bash(205, "c", "Read the second message"), done(206, "c"), bash(220, "d", "Reply to the first"), done(222, "d"), bash(240, "e", "Check the second"), done(250, "e")];
    const p = parse(lines);
    const ms = [msg(12, 5.1, { readAt: date(10) }), msg(13, 60, { readAt: date(206) })];
    // (while the build runs the second waits; then both at work, the second leading)
    const early = workBlocks(parse(lines.slice(0, 4)), ms.map((m) => ({ ...m, readAt: m.id === 13 ? null : m.readAt })), date(100), "working");
    assert.deepEqual(early.map((b) => b.state), ["live", "waiting"]);
    assert.equal(leadOf(early), 12, "the one waiting isn't the lead: the first is still what it does");
    const mid = workBlocks(parse(lines.slice(0, 8)), ms, date(207), "working");
    assert.deepEqual(mid.map((b) => b.state), ["live", "live"]);
    assert.equal(leadOf(mid), 13);
    const both = workBlocks(p, [{ ...ms[0], answeredAt: date(221) }, ms[1]], date(255), "working");
    assert.deepEqual(both.map((b) => b.state), ["done", "live"]);
    assert.deepEqual(texts(p, both[0]), ["Read the first message", "Run the long build", "Read the second message", "Reply to the first"]);
    assert.deepEqual(texts(p, both[1]), ["Read the second message", "Reply to the first", "Check the second"]);
    assert.equal(leadOf(both), 13);
  });

  it("deliveries matched in order: a later message never takes an earlier one's prompt received late", () => {
    const p = parse([prompt(0, "thread T-3"), bash(1, "a", "Build"), done(100, "a"), queued(100.5), bash(101, "b", "Read the first"), done(102, "b"), queued(140), bash(141, "c", "Read the second")]);
    const [a, b] = workBlocks(p, [msg(20, 30), msg(21, 50)], date(150), "working");
    assert.equal(a.startedAt, iso(100.5));
    assert.equal(b.startedAt, iso(140));
    assert.deepEqual(texts(p, b), ["Read the second"]);
  });

  it("a thread's message: from the delivery naming its thread (or one of \"… and N more\")", () => {
    const p = parse([prompt(5, "main chat"), bash(6, "a", "Main's work"), done(7, "a"), say(8, "Done.", "end_turn"), prompt(20, "threads T-1, T-2, T-3, T-4, T-5 and 2 more"), bash(21, "b", "Thread work")]);
    const [b] = workBlocks(p, [msg(40, 4, { threadId: 7 })], date(30), "working");
    assert.equal(b.startedAt, iso(20));
    assert.deepEqual(texts(p, b), ["Thread work"]);
  });

  it("no prompt read (the transcript read from its tail): from when the CLI printed it, said partial", () => {
    const p = parse([say(80, "Something before."), bash(100, "a", "Read the new message"), done(101, "a"), bash(110, "b", "Reply"), done(112, "b")], false);
    const [b] = workBlocks(p, [msg(12, 95, { readAt: date(101.5), answeredAt: date(111) })], date(120), "idle");
    assert.equal(b.state, "done");
    assert.deepEqual(texts(p, b), ["Read the new message", "Reply"]);
    assert.equal(b.partial, false, "its start is in what was read");
    const [old] = workBlocks(p, [msg(11, 40, { readAt: date(50), answeredAt: date(111) })], date(120), "idle");
    assert.equal(old.partial, true);
    assert.equal(foldWords(old, date(120)), "worked 1 min · 2+ commands");
  });

  it("its turn ended with no reply: ended, \"no reply yet\"; a reply in a later turn: done, its work that turn's", () => {
    const lines = [prompt(5), bash(9, "a", "Read the new message"), done(10, "a"), bash(20, "b", "Start a staffer"), done(21, "b"), say(22, "A staffer is on it.", "end_turn"), prompt(600, "thread T-9"), bash(601, "c", "Something else"), done(602, "c"), bash(700, "d", "Reply to Paul"), done(702, "d")];
    const p = parse(lines);
    const [ended] = workBlocks(p, [msg(12, 5.1, { readAt: date(10) })], date(650), "working");
    assert.equal(ended.state, "ended");
    assert.deepEqual(texts(p, ended), ["Read the new message", "Start a staffer", "A staffer is on it."]);
    assert.equal(foldWords(ended, date(650)), "worked under a minute · 2 commands · no reply yet");
    const [replied] = workBlocks(p, [msg(12, 5.1, { readAt: date(10), answeredAt: date(701) })], date(710), "idle");
    assert.equal(replied.state, "done");
    assert.equal(replied.to, ended.to, "the turn it was in");
  });

  it("the end of a turn by its last words: with a stop reason at once; else its terminal idle, or 45 s quiet", () => {
    const p = parse([prompt(5), bash(9, "a", "Read"), done(10, "a"), say(12, "Here is what I found.")]);
    const m = [msg(12, 5.1)];
    assert.equal(workBlocks(p, m, date(20), "working")[0].state, "live", "its terminal at work: more may come");
    assert.equal(workBlocks(p, m, date(20), null)[0].state, "live");
    assert.equal(workBlocks(p, m, date(58), null)[0].state, "ended", "45 s quiet");
    assert.equal(workBlocks(p, m, date(13), "idle")[0].state, "ended", "its terminal idle");
    // (idle with a call last: an interruption not written, a crash; after 5 s)
    const q = parse([prompt(5), bash(9, "a", "Read")]);
    assert.equal(workBlocks(q, m, date(12), "idle")[0].state, "live");
    assert.equal(workBlocks(q, m, date(15), "idle")[0].state, "ended");
  });

  it("a message told to the chief but answered before anything of it was read: no steps", () => {
    const p = parse([prompt(500), bash(501, "a", "Later work")]);
    const [b] = workBlocks(p, [msg(12, 5, { readAt: date(6), answeredAt: date(30) })], date(600), "working");
    assert.equal(b.state, "done");
    assert.equal(b.steps, 0);
  });
});

describe("what the page does with an answer", () => {
  const step = (n: number, v = n, over: Partial<WorkStep> = {}): WorkStep => ({ n, v, at: null, kind: "cmd", text: `step ${n}`, ...over });

  it("merges by number, drops what is out of the block's scope, takes all on a reset or a full list, keeps the latest", () => {
    const have = [step(3), step(4), step(5, 5, { state: "run" })];
    assert.deepEqual(mergeWork(have, { lines: [step(5, 9, { state: "ok" }), step(6, 10)], from: 2, to: null }, false).map((s) => [s.n, s.state]), [[3, undefined], [4, undefined], [5, "ok"], [6, undefined]]);
    assert.deepEqual(mergeWork(have, { lines: [step(8)], from: 2, to: null }, true).map((s) => s.n), [8]);
    assert.deepEqual(mergeWork(have, { lines: [step(4)], full: true, from: 2, to: null }, false).map((s) => s.n), [4]);
    assert.deepEqual(mergeWork(have, { from: 3, to: 4 }, false).map((s) => s.n), [4], "the reply posted: only its scope");
    const many = Array.from({ length: WORK_BLOCK_STEPS + 5 }, (_, i) => step(i + 1));
    assert.equal(mergeWork(null, { lines: many, from: 0, to: null }, true).length, WORK_BLOCK_STEPS);
  });

  it("asks soon while a block is at work or a message told has none; else not", () => {
    const b = (id: number, state: WorkBlock["state"]) => ({ id, state });
    assert.equal(workPollMs([b(1, "live")], []), WORK_POLL_MS);
    assert.equal(workPollMs([b(1, "waiting")], []), WORK_POLL_MS);
    assert.equal(workPollMs([b(1, "done")], [2]), WORK_POLL_MS);
    assert.equal(workPollMs([b(1, "done"), b(2, "ended")], [2]), null);
    assert.equal(workPollMs([], []), null);
  });

  it("the cursor: its revision when it is this parse's, else none", () => {
    assert.equal(cursorRev("abcw1.12", "abcw1", 20), 12);
    assert.equal(cursorRev("abcw1.21", "abcw1", 20), null, "from its future");
    assert.equal(cursorRev("zzzw2.3", "abcw1", 20), null);
    assert.equal(cursorRev("not a cursor", "abcw1", 20), null);
    assert.equal(cursorRev(null, "abcw1", 20), null);
  });

  it("the pane's status as a block reads it", () => {
    assert.equal(chiefStateOf("claude-working"), "working");
    assert.equal(chiefStateOf("claude-input"), "input");
    assert.equal(chiefStateOf("claude-background"), "idle");
    assert.equal(chiefStateOf("claude-idle"), "idle");
    assert.equal(chiefStateOf("codex-idle"), null);
    assert.equal(chiefStateOf(null), null);
  });

  it("the fold's words: minutes, commands (else steps), no reply yet", () => {
    const b: WorkBlock = { id: 1, state: "done", startedAt: iso(0), endedAt: iso(372), from: 0, to: 9, doing: null, commands: 23, steps: 40, partial: false };
    assert.equal(foldWords(b, date(400)), "worked 6 min · 23 commands");
    assert.equal(foldWords({ ...b, commands: 1 }, date(400)), "worked 6 min · 1 command");
    assert.equal(foldWords({ ...b, commands: 0, steps: 3 }, date(400)), "worked 6 min · 3 steps");
    assert.equal(foldWords({ ...b, endedAt: iso(5400) }, date(9000)), "worked 1 h 30 · 23 commands");
    assert.equal(foldWords({ ...b, state: "ended" }, date(400)), "worked 6 min · 23 commands · no reply yet");
  });
});
