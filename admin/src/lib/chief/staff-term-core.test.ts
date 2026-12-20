// The staff terminal's choices (staff-term-core.ts): which staff belong to a thread (only those joined to its staff
// lines: by --agent, by the start rule; never another thread's agent, never one of the chief's agents no thread
// reports), their order and the switcher's steady one, the one shown, how often the page asks, how an answer joins
// the steps the page has, and the words for a staffer with no terminal.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import type { TermStep } from "../agent-term-core";

import { entryWords, mergeTerm, noTermWords, pickOf, steadyOrder, TERM_IDLE_MS, TERM_KEPT, TERM_POLL_MS, termPollMs, termShown, threadStaff, type StaffEntry } from "./staff-term-core";
import { teamView, type TeamAgentIn, type TeamSource, type ThreadWorkerIn } from "./team-core";

const T0 = new Date("2026-12-20T20:00:00Z");
const ago = (min: number) => new Date(T0.getTime() - min * 60_000).toISOString();
const agent = (id: string, over: Partial<TeamAgentIn> = {}): TeamAgentIn => ({ id, title: `Agent ${id}`, role: "worker", family: "opus", model: "claude-opus-5-5", state: "running", startedAt: ago(10), lastAt: ago(0), doing: null, ...over });
const report = (name: string, over: Partial<ThreadWorkerIn> = {}): ThreadWorkerIn => ({ threadId: 22, threadTitle: "Stats per key", name, state: "running", note: null, agentId: null, startedAt: new Date(ago(10)), updatedAt: new Date(ago(1)), ...over });
const source = (agents: TeamAgentIn[]): TeamSource => ({ known: true, terminal: "Chief of Staff", session: "c0ffee00-2222", agents });
const entry = (key: string, over: Partial<StaffEntry> = {}): StaffEntry => ({ key, name: key, state: "running", active: true, model: "Opus", since: ago(10), endedAt: null, lastAt: ago(0), agentId: `x${key}`, reported: null, note: null, ...over });

describe("the staff terminal: whose steps a thread shows", () => {
  it("only the agents joined to this thread's staff lines; its other staff listed without a terminal", () => {
    const agents = [
      agent("a1", { lastAt: ago(2) }),
      agent("a2", { lastAt: ago(0), startedAt: ago(30) }),
      agent("a3", { startedAt: ago(5) }),
      agent("a9", { title: "Another thread's builder" }),
      agent("a8", { title: "Not reported anywhere", startedAt: ago(50) }),
      agent("a4", { state: "done", startedAt: ago(40), lastAt: ago(6) }),
    ];
    const workers = [
      report("relay staffer", { agentId: "a1" }),
      report("reviewer", { agentId: "a2", startedAt: new Date(ago(30)) }),
      // (no --agent: joined by the start rule to a3, the only staff agent started with it)
      report("tester", { startedAt: new Date(ago(5)) }),
      report("codex lint", { model: "Codex (GPT-5.5)", startedAt: new Date(ago(20)), updatedAt: new Date(ago(3)) }),
      report("first round", { agentId: "a4", state: "finished", startedAt: new Date(ago(40)), updatedAt: new Date(ago(6)) }),
      report("other builder", { threadId: 23, threadTitle: "Other", agentId: "a9" }),
      report("long gone", { agentId: "a7", state: "finished", startedAt: new Date(ago(200)), updatedAt: new Date(ago(90)) }),
    ];
    const staff = threadStaff(source(agents), workers, 22, T0);
    assert.deepEqual(
      staff.map((e) => [e.name, e.agentId, e.active]),
      [
        // at work, the most recently active first
        ["reviewer", "a2", true],
        ["tester", "a3", true],
        ["relay staffer", "a1", true],
        ["codex lint", null, true],
        // then ended lately
        ["first round", "a4", false],
      ],
    );
    assert.ok(!staff.some((e) => e.agentId === "a9" || e.agentId === "a8"), "never another thread's agent, nor one no thread reports");
    assert.equal(staff.find((e) => e.name === "codex lint")!.model, "Codex (GPT-5.5)");
    assert.deepEqual(threadStaff(source(agents), workers, 99, T0), []);
  });

  it("an agent reported that isn't one of the chief's read here: listed, no terminal, said why", () => {
    const staff = threadStaff(source([]), [report("elsewhere", { agentId: "abc123def4567" })], 22, T0);
    assert.equal(staff[0].agentId, null);
    assert.equal(staff[0].reported, "abc123def4567");
    assert.match(noTermWords(staff[0], { known: true, why: null }), /isn't one of the chief's agents read on this server/);
  });

  it("the chief's agents unknown: reports listed, none with a terminal", () => {
    const staff = threadStaff({ known: false, why: "There's no Chief of Staff terminal." }, [report("relay staffer", { agentId: "a1" })], 22, T0);
    assert.deepEqual(staff.map((e) => [e.name, e.agentId]), [["relay staffer", null]]);
    assert.equal(noTermWords(staff[0], { known: false, why: "There's no Chief of Staff terminal." }), "The chief's agents can't be read now: There's no Chief of Staff terminal. relay staffer's steps show once they can.");
  });

  it("shown when a staffer of the thread is at work (the page's own team)", () => {
    const v = teamView(source([agent("a1")]), [report("relay staffer", { agentId: "a1" }), report("done one", { threadId: 23, state: "finished", updatedAt: new Date(ago(2)) })], T0);
    assert.equal(termShown(v.members, 22), true);
    assert.equal(termShown(v.members, 23), false, "only ended ones: not shown");
    assert.equal(termShown(null, 22), false);
  });

  it("the switcher's order holds still; a newcomer joins after; ended ones last", () => {
    const a = entry("a"), b = entry("b"), c = entry("c"), d = entry("d", { active: false, state: "finished" });
    assert.deepEqual(steadyOrder([], [b, a, d]).map((e) => e.key), ["b", "a", "d"]);
    assert.deepEqual(steadyOrder(["b", "a", "d"], [a, c, b, d]).map((e) => e.key), ["b", "a", "c", "d"]);
    assert.deepEqual(steadyOrder(["b", "a", "c"], [a, { ...b, active: false, state: "finished" }, c]).map((e) => e.key), ["a", "c", "b"]);
  });

  it("the one shown: the one picked while listed, else the first", () => {
    const list = [entry("a"), entry("b")];
    assert.equal(pickOf(list, "b")!.key, "b");
    assert.equal(pickOf(list, "gone")!.key, "a");
    assert.equal(pickOf([], null), null);
  });

  it("asks every 2.5 s while one with an agent runs, every 15 s otherwise", () => {
    assert.equal(termPollMs([entry("a")]), TERM_POLL_MS);
    assert.equal(termPollMs([entry("a", { state: "quiet" })]), TERM_POLL_MS);
    assert.equal(termPollMs([entry("a", { agentId: null })]), TERM_IDLE_MS);
    assert.equal(termPollMs([entry("a", { state: "waiting" }), entry("b", { state: "finished", active: false })]), TERM_IDLE_MS);
    assert.equal(termPollMs([]), TERM_IDLE_MS);
  });

  it("an answer's steps join those the page has", () => {
    const s = (n: number, v: number, text = `s${n}`): TermStep => ({ n, v, at: null, kind: "say", text });
    const have = [s(1, 1), s(2, 2), s(3, 3, "npm test")];
    assert.deepEqual(mergeTerm(have, { reset: false, first: 2, steps: [s(3, 5, "npm test (done)"), s(4, 4)] }).map((x) => [x.n, x.text]), [
      [2, "s2"],
      [3, "npm test (done)"],
      [4, "s4"],
    ]);
    assert.deepEqual(mergeTerm(have, { reset: true, first: 9, steps: [s(9, 1)] }).map((x) => x.n), [9]);
    assert.deepEqual(mergeTerm(null, { reset: false, first: 1, steps: [s(1, 1)] }).map((x) => x.n), [1]);
    const many = Array.from({ length: TERM_KEPT + 10 }, (_, i) => s(i + 1, i + 1));
    assert.equal(mergeTerm([], { reset: true, first: 1, steps: many }).length, TERM_KEPT);
  });

  it("the header's words: model, state, how long", () => {
    assert.deepEqual(entryWords(entry("a", { since: ago(57) }), T0), ["Opus", "running", "for 57 min"]);
    assert.deepEqual(entryWords(entry("a", { since: ago(0) }), T0), ["Opus", "running", "just started"]);
    assert.deepEqual(entryWords(entry("a", { active: false, state: "finished", endedAt: ago(4), model: null }), T0), ["finished", "4 min ago"]);
    assert.match(noTermWords(entry("c", { agentId: null, model: "Codex (GPT-5.5)" }), { known: true, why: null }), /^No agent of the chief's \(Codex \(GPT-5\.5\)\): a Codex or Muse run/);
  });
});
