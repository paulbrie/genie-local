// The page's team at a glance (team-core.ts), the starred projects' tickets (tickets-core.ts) and the queue's folds
// (core.ts' foldedByDefault, parseFolds): pure.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { foldedByDefault, parseFolds } from "./core";
import { RECENT_MS, teamLine, teamView, type TeamAgentIn } from "./team-core";
import { groupTickets, type TicketRow } from "./tickets-core";

const T0 = new Date("2026-12-18T17:00:00Z");
const ago = (min: number) => new Date(T0.getTime() - min * 60_000).toISOString();
const agent = (id: string, over: Partial<TeamAgentIn> = {}): TeamAgentIn => ({ id, title: `Agent ${id}`, role: "worker", family: "opus", state: "running", startedAt: ago(10), lastAt: ago(0), doing: null, ...over });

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

  it("an --agent naming no agent of the chief's counts as staff of its own; unknown counts stay unknown", () => {
    const w = [{ threadId: 4, threadTitle: "Battles", name: "x", state: "waiting" as const, note: null, agentId: "zz99", startedAt: T0, updatedAt: T0 }];
    assert.equal(teamView({ known: true, terminal: "c", agents: [] }, w, T0).workers, 1);
    const u = teamView({ known: false, why: "no chief" }, w, T0);
    assert.deepEqual([u.workers, u.advisors, u.members.length, u.why], [null, null, 1, "no chief"]);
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
