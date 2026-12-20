// The page's team at a glance (team-core.ts), the starred projects' tickets (tickets-core.ts) and the queue's folds
// (core.ts' foldedByDefault, parseFolds): pure.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { foldedByDefault, parseFolds } from "./core";
import { JOIN_END_MS, JOIN_START_MS, markFamily, markTip, RECENT_MS, startJoins, teamLabel, teamLine, teamMarks, teamView, type TeamAgentIn, type ThreadWorkerIn } from "./team-core";
import { groupTickets, type TicketRow } from "./tickets-core";

const T0 = new Date("2026-12-18T17:00:00Z");
const ago = (min: number) => new Date(T0.getTime() - min * 60_000).toISOString();
const agent = (id: string, over: Partial<TeamAgentIn> = {}): TeamAgentIn => ({ id, title: `Agent ${id}`, role: "worker", family: "opus", state: "running", startedAt: ago(10), lastAt: ago(0), doing: null, ...over });
const report = (name: string, over: Partial<ThreadWorkerIn> = {}): ThreadWorkerIn => ({ threadId: 25, threadTitle: "A different background", name, state: "running", note: null, agentId: null, startedAt: new Date(ago(10)), updatedAt: new Date(ago(1)), ...over });

describe("the chief's team at a glance", () => {
  it("says staff and advisors active, in the owner's words; unknown when its agents can't be read", () => {
    assert.equal(teamLine({ workers: 3, advisors: 1 }), "3 staff · 1 advisor active");
    assert.equal(teamLine({ workers: 1, advisors: 2 }), "1 staff · 2 advisors active");
    assert.equal(teamLine({ workers: 0, advisors: 0 }), "0 staff · 0 advisors active");
    assert.equal(teamLine({ workers: null, advisors: null }), "team unknown");
  });

  it("active: running or quiet mid-task; ended ones show 30 minutes, then go", () => {
    const v = teamView(
      {
        known: true,
        terminal: "Chief of Staff",
        agents: [
          agent("a"),
          agent("b", { state: "quiet", role: "advisor", family: "fable" }),
          agent("c", { state: "done", lastAt: ago(10) }),
          agent("d", { state: "failed", lastAt: ago(RECENT_MS / 60_000 + 1) }),
          agent("e", { state: "stopped", lastAt: ago(5) }),
        ],
      },
      [],
      T0,
    );
    assert.deepEqual([v.workers, v.advisors], [1, 1]);
    assert.deepEqual(
      v.members.map((m) => [m.name, m.state, m.active]),
      [
        ["Agent b", "quiet", true],
        ["Agent a", "running", true],
        ["Agent c", "finished", false],
        ["Agent e", "stopped", false],
      ],
    );
    assert.equal(v.members[0].model, "Fable");
  });

  it("a thread's staff named with --agent is that agent, once; one without is staff of its own; never matched by name", () => {
    const v = teamView(
      { known: true, terminal: "Chief of Staff", agents: [agent("a1", { title: "battles" }), agent("a2")] },
      [
        { threadId: 4, threadTitle: "Battles", name: "battles", state: "running", note: "12 of 40", agentId: null, startedAt: T0, updatedAt: T0 },
        { threadId: 4, threadTitle: "Battles", name: "the builder", state: "running", note: null, agentId: "a2", startedAt: T0, updatedAt: T0 },
        { threadId: 5, threadTitle: "Gone", name: "old", state: "finished", note: null, agentId: null, startedAt: new Date(ago(200)), updatedAt: new Date(ago(100)) },
      ],
      T0,
    );
    assert.equal(v.workers, 3);
    assert.deepEqual(
      v.members.map((m) => [m.key, m.thread?.id ?? null]),
      // (the latest started first)
      [
        ["w:4:battles", 4],
        ["a:a1", null],
        ["a:a2", 4],
      ],
    );
  });

  it("a report naming its agent is ONE row: the report's name, note and thread, the agent's model, line, state and times", () => {
    const v = teamView(
      {
        known: true,
        terminal: "Chief of Staff",
        agents: [agent("a1", { title: "Design options only: produce screenshots", family: "sonnet", doing: "$ npx playwright test", startedAt: ago(4) })],
      },
      [report("design staffer", { agentId: "a1", note: "four options as screenshots", state: "waiting", startedAt: new Date(ago(5)) })],
      T0,
    );
    assert.deepEqual([v.workers, v.members.length], [1, 1]);
    const m = v.members[0];
    assert.deepEqual(
      [m.key, m.name, m.note, m.doing, m.brief, m.model, m.state, m.since, m.thread, m.source, m.joined],
      ["a:a1", "design staffer", "four options as screenshots", "$ npx playwright test", "Design options only: produce screenshots", "Sonnet", "running", ago(4), { id: 25, title: "A different background" }, "both", "id"],
    );
    // (an agent the chief didn't report keeps its brief as its name, and has no note)
    const alone = teamView({ known: true, terminal: "c", agents: [agent("a2", { doing: "$ ls" })] }, [], T0).members[0];
    assert.deepEqual([alone.name, alone.note, alone.doing, alone.brief, alone.source, alone.joined], ["Agent a2", null, "$ ls", null, "agent", null]);
  });

  it("every row has its model: the agent's family, its model's id when of no family, the one reported, else none", () => {
    const v = teamView(
      { known: true, terminal: "c", agents: [agent("a1", { family: "other", model: "glm-5-air" }), agent("a2", { family: "other", model: null, startedAt: ago(40) })] },
      [report("codex run", { model: "Codex (GPT-5.5)", startedAt: new Date(ago(60)) }), report("shell job", { startedAt: new Date(ago(70)) })],
      T0,
    );
    const by = (name: string) => v.members.find((m) => m.name === name)!;
    assert.deepEqual([by("Agent a1").model, by("Agent a2").model, by("codex run").model, by("shell job").model], ["glm-5-air", null, "Codex (GPT-5.5)", null]);
    assert.deepEqual([by("codex run").source, by("shell job").source], ["thread", "thread"]);
    // (a reported Claude model colours its mark as the overlay does)
    assert.deepEqual(["Opus 5.5", "claude-sonnet-5", "sonnet", "Codex (GPT-5.5)"].map(markFamily), ["opus", "sonnet", "sonnet", "other"]);
  });

  it("an --agent naming no agent of the chief's counts as staff of its own; unknown counts stay unknown", () => {
    const w = [{ threadId: 4, threadTitle: "Battles", name: "x", state: "waiting" as const, note: null, agentId: "zz99", startedAt: T0, updatedAt: T0 }];
    assert.equal(teamView({ known: true, terminal: "c", agents: [] }, w, T0).workers, 1);
    const u = teamView({ known: false, why: "no chief" }, w, T0);
    assert.deepEqual([u.workers, u.advisors, u.members.length, u.why], [null, null, 1, "no chief"]);
  });
});

describe("the start rule: a report without --agent and an agent started together are one, only when nothing else could be", () => {
  const src = (agents: TeamAgentIn[]) => ({ known: true as const, terminal: "Chief of Staff", agents });

  it("joined: one report and one agent at work, started within 3 min; one row, counted once in the header", () => {
    const a = agent("a9", { title: "Design options only: produce screenshots", family: "sonnet", startedAt: ago(2), doing: "$ cd admin" });
    const w = report("design staffer", { note: "four options", startedAt: new Date(ago(1)) });
    const robot = agent("r1", { title: "Build stage 2 of the robotic arm", startedAt: ago(21 * 60) });
    const v = teamView(src([a, robot]), [w], T0);
    assert.deepEqual(
      v.members.map((m) => [m.key, m.name, m.note, m.model, m.source, m.joined, m.thread?.id ?? null]),
      [
        ["a:a9", "design staffer", "four options", "Sonnet", "both", "start", 25],
        ["a:r1", "Build stage 2 of the robotic arm", null, "Opus", "agent", null, null],
      ],
    );
    assert.equal(v.workers, 2);
    const r = teamMarks(v);
    assert.ok(r.known);
    assert.equal(r.staff.count, 2);
    assert.equal(teamLabel(v), "2 staff, 0 advisors active");
    assert.equal(teamLine(v), "2 staff · 0 advisors active");
  });

  it("both ended: joined when they ended within 10 min of each other too; the agent's state wins", () => {
    const a = agent("a9", { state: "done", startedAt: ago(30), lastAt: ago(23) });
    const near = report("design staffer", { state: "finished", startedAt: new Date(ago(31)), updatedAt: new Date(ago(20)) });
    assert.deepEqual([...startJoins([a], [near], T0).values()], ["a9"]);
    const v = teamView(src([a]), [near], T0);
    assert.deepEqual(v.members.map((m) => [m.name, m.state, m.active, m.endedAt]), [["design staffer", "finished", false, ago(23)]]);
    const late = report("design staffer", { state: "finished", startedAt: new Date(ago(31)), updatedAt: new Date(T0.getTime() - (23 * 60_000 - JOIN_END_MS - 60_000)) });
    assert.equal(startJoins([a], [late], T0).size, 0);
  });

  it("not joined: started further apart, one at work and the other ended, an advisor, a report naming an agent", () => {
    const w = report("x", { startedAt: new Date(ago(10)) });
    assert.equal(startJoins([agent("a", { startedAt: new Date(T0.getTime() - 10 * 60_000 - JOIN_START_MS - 1000).toISOString() })], [w], T0).size, 0);
    assert.equal(startJoins([agent("a", { startedAt: new Date(T0.getTime() - 10 * 60_000 + JOIN_START_MS).toISOString() })], [w], T0).size, 1);
    assert.equal(startJoins([agent("a", { startedAt: ago(10), state: "done", lastAt: ago(2) })], [w], T0).size, 0);
    assert.equal(startJoins([agent("a", { startedAt: ago(10) })], [report("x", { startedAt: new Date(ago(10)), state: "finished" })], T0).size, 0);
    assert.equal(startJoins([agent("a", { startedAt: ago(10), role: "advisor", family: "fable" })], [w], T0).size, 0);
    // (an agent a report names isn't free for another; a report naming an agent not the chief's isn't joined by time)
    assert.equal(startJoins([agent("a", { startedAt: ago(10) })], [w, report("y", { agentId: "a" })], T0).size, 0);
    assert.equal(startJoins([agent("a", { startedAt: ago(10) })], [report("y", { agentId: "zz99", startedAt: new Date(ago(10)) })], T0).size, 0);
    // (one ended past the 30 minutes isn't in the team, so it can't be joined)
    assert.equal(startJoins([agent("a", { startedAt: ago(50), state: "done", lastAt: ago(40) })], [report("x", { state: "finished", startedAt: new Date(ago(50)), updatedAt: new Date(ago(40)) })], T0).size, 0);
  });

  it("not joined when in doubt: two agents started together, or two reports; both kept as rows of their own", () => {
    const two = [agent("a", { startedAt: ago(10) }), agent("b", { startedAt: ago(9) })];
    assert.equal(startJoins(two, [report("x", { startedAt: new Date(ago(10)) })], T0).size, 0);
    const v = teamView(src(two), [report("x", { startedAt: new Date(ago(10)) })], T0);
    assert.deepEqual([v.workers, v.members.map((m) => m.source)], [3, ["agent", "agent", "thread"]]);
    assert.equal(startJoins([agent("a", { startedAt: ago(10) })], [report("x", { startedAt: new Date(ago(10)) }), report("y", { startedAt: new Date(ago(11)) })], T0).size, 0);
    // (two pairs far apart: each its own match, both joined)
    const pairs = startJoins([agent("a", { startedAt: ago(10) }), agent("b", { startedAt: ago(40) })], [report("x", { startedAt: new Date(ago(10)) }), report("y", { startedAt: new Date(ago(41)) })], T0);
    assert.deepEqual([...pairs].map(([w, id]) => [w.name, id]), [["x", "a"], ["y", "b"]]);
  });

  it("a model the report gives must be the agent's family: another family or another vendor's is never joined", () => {
    const a = agent("a", { startedAt: ago(10), family: "sonnet" });
    const at = (model: string | null) => startJoins([a], [report("x", { startedAt: new Date(ago(10)), model })], T0).size;
    assert.deepEqual([at(null), at("Sonnet"), at("claude-sonnet-5"), at("Opus"), at("Codex (GPT-5.5)")], [1, 1, 1, 0, 0]);
    // (an agent whose family isn't known yet takes no report that names a model)
    assert.equal(startJoins([agent("a", { startedAt: ago(10), family: "other" })], [report("x", { startedAt: new Date(ago(10)), model: "Codex" })], T0).size, 0);
  });
});

describe("the header's roll call", () => {
  const view = (agents: TeamAgentIn[], workers: Parameters<typeof teamView>[1] = []) => teamView({ known: true, terminal: "Chief of Staff", agents }, workers, T0);
  const ids = (g: { marks: { key: string }[] }) => g.marks.map((m) => m.key.replace(/^a:/, ""));

  it("one mark per member at work, staff and advisors apart: running, waiting, quiet, the longest at it first", () => {
    const v = view(
      [
        agent("s1", { startedAt: ago(5) }),
        agent("s2", { state: "quiet", startedAt: ago(50) }),
        agent("s3", { startedAt: ago(30), family: "sonnet" }),
        agent("a1", { role: "advisor", family: "fable" }),
        agent("x", { state: "done", lastAt: ago(3) }),
        agent("y", { state: "stopped", lastAt: ago(3) }),
      ],
      [{ threadId: 4, threadTitle: "Battles", name: "codex run", state: "waiting", note: null, agentId: null, startedAt: new Date(ago(40)), updatedAt: T0 }],
    );
    const r = teamMarks(v);
    assert.ok(r.known);
    assert.deepEqual(ids(r.staff), ["s3", "s1", "w:4:codex run", "s2"]);
    assert.deepEqual(
      r.staff.marks.map((m) => [m.state, m.family, m.kind]),
      [
        ["running", "sonnet", "worker"],
        ["running", "opus", "worker"],
        ["waiting", "other", "worker"],
        ["quiet", "opus", "worker"],
      ],
    );
    assert.deepEqual([ids(r.advisors), r.advisors.marks[0].family, r.advisors.marks[0].kind], [["a1"], "fable", "advisor"]);
    // (finished and stopped ones are the panel's, not marks)
    assert.deepEqual([r.staff.count, r.advisors.count, r.failed.count], [v.workers, v.advisors, 0]);
    assert.deepEqual([r.staff.rows, r.staff.cols, r.staff.small, r.staff.more], [1, 4, false, 0]);
  });

  it("none of a kind is a group of 0 (the empty outline), never a missing one; an unknown team has no marks at all", () => {
    const r = teamMarks(view([agent("s1"), agent("s2"), agent("s3")]));
    assert.ok(r.known);
    assert.deepEqual([r.staff.count, r.advisors.count, r.advisors.marks.length], [3, 0, 0]);
    const none = teamMarks(view([]));
    assert.ok(none.known);
    assert.deepEqual([none.staff.count, none.advisors.count, none.failed.count], [0, 0, 0]);
    const w = [{ threadId: 4, threadTitle: "Battles", name: "x", state: "running" as const, note: null, agentId: null, startedAt: T0, updatedAt: T0 }];
    assert.deepEqual(teamMarks(teamView({ known: false, why: "no chief" }, w, T0)), { known: false });
  });

  it("past 8 the marks fold into two rows of small ones, then +N; a phone folds past 5, four columns", () => {
    const many = (n: number) => view(Array.from({ length: n }, (_, i) => agent(`s${String(i).padStart(2, "0")}`, { startedAt: ago(100 - i) })));
    const pick = (n: number, compact = false) => {
      const r = teamMarks(many(n), compact);
      assert.ok(r.known);
      return [r.staff.rows, r.staff.cols, r.staff.small, r.staff.marks.length, r.staff.more, r.staff.count];
    };
    assert.deepEqual(pick(8), [1, 8, false, 8, 0, 8]);
    assert.deepEqual(pick(9), [2, 5, true, 9, 0, 9]);
    assert.deepEqual(pick(16), [2, 8, true, 16, 0, 16]);
    assert.deepEqual(pick(23), [2, 8, true, 16, 7, 23]);
    assert.deepEqual(pick(5, true), [1, 5, false, 5, 0, 5]);
    assert.deepEqual(pick(6, true), [2, 3, true, 6, 0, 6]);
    assert.deepEqual(pick(14, true), [2, 4, true, 8, 6, 14]);
    // (the first ones keep their places: the longest at it first, the latest beyond the fold)
    const r = teamMarks(many(23));
    assert.ok(r.known);
    assert.deepEqual([ids(r.staff)[0], ids(r.staff)[15]], ["s00", "s15"]);
  });

  it("those that failed in the last 30 minutes are a group of their own, staff and advisors; the sentence says them", () => {
    const v = view([
      agent("s1"),
      agent("f1", { state: "failed", lastAt: ago(12) }),
      agent("f2", { state: "failed", role: "advisor", family: "fable", lastAt: ago(20) }),
      agent("f3", { state: "failed", lastAt: ago(45) }),
    ]);
    const r = teamMarks(v);
    assert.ok(r.known);
    assert.deepEqual([ids(r.failed), r.failed.marks.map((m) => [m.kind, m.state])], [["f2", "f1"], [["advisor", "failed"], ["worker", "failed"]]]);
    assert.equal(teamLabel(v), "1 staff, 0 advisors active, 2 failed in the last 30 minutes");
    assert.equal(teamLabel(view([agent("s1"), agent("a1", { role: "advisor" })])), "1 staff, 1 advisor active");
    assert.match(teamLabel(teamView({ known: false, why: "no chief" }, [], T0)), /^team unknown/);
  });

  it("a mark's colour is its model's family as the overlay names it; none known is the neutral one", () => {
    assert.deepEqual(["Fable", "Opus", "Sonnet", "Haiku", null, "GPT-5"].map(markFamily), ["fable", "opus", "sonnet", "haiku", "other", "other"]);
  });

  it("its tooltip: the name, then role, model when known, state and since when", () => {
    const v = view(
      [
        agent("s1", { title: "The builder", startedAt: ago(14) }),
        agent("s2", { title: "Reader", state: "quiet", startedAt: ago(20), family: "other" }),
        agent("f1", { title: "Broke", state: "failed", lastAt: ago(12) }),
        agent("a1", { title: "Second opinion", role: "advisor", family: "fable", startedAt: ago(0) }),
      ],
      [{ threadId: 4, threadTitle: "Battles", name: "codex run", state: "waiting", note: null, agentId: null, startedAt: new Date(ago(40)), updatedAt: T0 }],
    );
    const tip = (key: string) => markTip(v.members.find((m) => m.key === key)!, T0);
    assert.deepEqual(tip("a:s1"), { name: "The builder", line: "staff · Opus · running for 14 min" });
    assert.deepEqual(tip("a:s2"), { name: "Reader", line: "staff · quiet: nothing written for 5 min or more, started 20 min ago" });
    assert.deepEqual(tip("a:f1"), { name: "Broke", line: "staff · Opus · failed 12 min ago" });
    assert.deepEqual(tip("a:a1"), { name: "Second opinion", line: "advisor · Fable · running, just started" });
    assert.deepEqual(tip("w:4:codex run"), { name: "codex run", line: "staff · waiting, started 40 min ago · T-4" });
  });
});

describe("the starred projects' tickets", () => {
  const row = (id: number, project: string, status: string, over: Partial<TicketRow> = {}): TicketRow => ({
    id,
    projectSlug: project,
    projectName: null,
    title: `T${id}`,
    status,
    assignee: null,
    claimedUntil: null,
    position: id,
    createdAt: new Date(ago(60)),
    assignedAt: null,
    ...over,
  });

  it("in progress first, then the first open ones by the board's order and how many more; done left out", () => {
    const g = groupTickets(
      [row(5, "b", "open"), row(1, "b", "open"), row(2, "b", "open"), row(3, "b", "open"), row(4, "b", "in_progress", { assignee: "b-4", claimedUntil: new Date(T0.getTime() + 60_000), assignedAt: new Date(ago(5)) }), row(9, "a", "open"), row(8, "a", "done")],
      [{ projectSlug: "b", ticket: 4, kind: "decision", id: 12, title: "Push b #4" }],
      T0,
    );
    assert.deepEqual(g.map((p) => p.slug), ["b", "a"]);
    assert.deepEqual(g[0].inProgress.map((t) => [t.id, t.holder, t.claimed, t.since, t.links]), [[4, "b-4", true, ago(5), [{ kind: "decision", id: 12, title: "Push b #4", open: false }]]]);
    assert.deepEqual([g[0].open.map((t) => t.id), g[0].moreOpen], [[1, 2, 3], 1]);
    assert.deepEqual([g[1].open.map((t) => [t.id, t.holder, t.claimed]), g[1].moreOpen], [[[9, null, false]], 0]);
  });
});

describe("the decision queue's folds", () => {
  it("closed lately folded; the others folded above 3", () => {
    assert.equal(foldedByDefault("closed", 1), true);
    assert.equal(foldedByDefault("later", 3), false);
    assert.equal(foldedByDefault("later", 4), true);
    assert.equal(foldedByDefault("withChief", 2), false);
  });

  it("reads back only what it wrote", () => {
    assert.deepEqual(parseFolds('{"closed":false,"later":true,"x":true,"withChief":"yes"}'), { closed: false, later: true });
    assert.deepEqual(parseFolds("not json"), {});
    assert.deepEqual(parseFolds(null), {});
  });
});
