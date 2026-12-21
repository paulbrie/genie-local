// The starred projects' tickets on the Chief of Staff page (tickets-core.ts): the stale rule, the holder's claim,
// compact ages, the grouping with its counts and the projects with nothing open. Pure.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { ageWords, claimOf, compactAge, countsLine, countsOf, emptyProjects, groupTickets, isStale, liveOn, projectTagOrder, STALE_DAYS, starredActivity, starredWords, ticketTotals, ticketWords, type TicketRow } from "./tickets-core";

const T0 = new Date("2026-12-18T17:00:00Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const before = (ms: number) => new Date(T0.getTime() - ms);
const row = (id: number, project: string, status: string, over: Partial<TicketRow> = {}): TicketRow => ({
  id,
  projectSlug: project,
  projectName: null,
  title: `T${id}`,
  status,
  assignee: null,
  claimedUntil: null,
  position: id,
  createdAt: before(60 * MIN),
  assignedAt: null,
  ...over,
});

describe("a ticket holder's claim", () => {
  const live = new Set(["spiri-14", "Chief of Staff"]);
  it("live while its terminal is open or its lease runs; lapsed past both; none without a holder", () => {
    assert.equal(claimOf({ assignee: "spiri-14", claimedUntil: null }, live, T0), "live");
    assert.equal(claimOf({ assignee: "genie-92", claimedUntil: null }, live, T0), "lapsed");
    assert.equal(claimOf({ assignee: "genie-92", claimedUntil: before(MIN) }, live, T0), "lapsed");
    // (an agent outside the terminals, its lease running)
    assert.equal(claimOf({ assignee: "ci", claimedUntil: new Date(T0.getTime() + 10 * MIN) }, live, T0), "live");
    assert.equal(claimOf({ assignee: null, claimedUntil: null }, live, T0), "none");
  });

  it("terminals that couldn't be read: unknown, unless a lease runs", () => {
    assert.equal(claimOf({ assignee: "genie-92", claimedUntil: null }, null, T0), "unknown");
    assert.equal(claimOf({ assignee: "genie-92", claimedUntil: new Date(T0.getTime() + MIN) }, null, T0), "live");
  });
});

describe("stale", () => {
  const old = before(STALE_DAYS * DAY);
  it("in progress, no activity for 7 days and nobody holding it", () => {
    assert.equal(STALE_DAYS, 7);
    assert.equal(isStale({ status: "in_progress", claim: "lapsed", activeAt: old }, T0), true);
    assert.equal(isStale({ status: "in_progress", claim: "none", activeAt: before(50 * DAY) }, T0), true);
    // (a minute short of 7 days)
    assert.equal(isStale({ status: "in_progress", claim: "lapsed", activeAt: before(STALE_DAYS * DAY - MIN) }, T0), false);
  });

  it("never while its holder still holds it, when that can't be told, or for a ticket to do", () => {
    assert.equal(isStale({ status: "in_progress", claim: "live", activeAt: before(50 * DAY) }, T0), false);
    assert.equal(isStale({ status: "in_progress", claim: "unknown", activeAt: before(50 * DAY) }, T0), false);
    assert.equal(isStale({ status: "open", claim: "lapsed", activeAt: before(50 * DAY) }, T0), false);
    assert.equal(isStale({ status: "open", claim: "none", activeAt: before(50 * DAY) }, T0), false);
  });

  it("counts from the last activity (a change or a comment), not from when it was given", () => {
    const g = groupTickets(
      [
        row(1, "p", "in_progress", { assignee: "gone", assignedAt: before(50 * DAY), activeAt: before(2 * DAY) }),
        row(2, "p", "in_progress", { assignee: "gone", assignedAt: before(50 * DAY), activeAt: before(9 * DAY) }),
        // (no activity known: since it was given)
        row(3, "p", "in_progress", { assignee: "gone", assignedAt: before(8 * DAY) }),
        row(4, "p", "in_progress", { assignee: "spiri-14", assignedAt: before(50 * DAY), activeAt: before(30 * DAY) }),
      ],
      [],
      T0,
      { live: new Set(["spiri-14"]) },
    );
    assert.deepEqual(
      g[0].inProgress.map((t) => [t.id, t.claim, t.stale]),
      [
        [1, "lapsed", false],
        [2, "lapsed", true],
        [3, "lapsed", true],
        [4, "live", false],
      ],
    );
    assert.equal(g[0].inProgress[1].activeAt, before(9 * DAY).toISOString());
    assert.equal(g[0].inProgress[2].activeAt, g[0].inProgress[2].since);
    assert.deepEqual(g[0].counts, { inProgress: 4, open: 0, stale: 2 });
  });

  it("nothing stale when the terminals couldn't be read", () => {
    const g = groupTickets([row(2, "p", "in_progress", { assignee: "gone", assignedAt: before(50 * DAY), activeAt: before(50 * DAY) })], [], T0, { live: null });
    assert.deepEqual([g[0].inProgress[0].claim, g[0].inProgress[0].stale, g[0].counts.stale], ["unknown", false, 0]);
  });
});

describe("compact ages", () => {
  it("now, minutes, hours, days, years; rounded down", () => {
    assert.equal(compactAge(T0, T0), "now");
    assert.equal(compactAge(before(59_000), T0), "now");
    assert.equal(compactAge(before(45 * MIN), T0), "45m");
    assert.equal(compactAge(before(130 * MIN), T0), "2h");
    assert.equal(compactAge(before(23 * 60 * MIN + 59 * MIN), T0), "23h");
    assert.equal(compactAge(before(DAY), T0), "1d");
    assert.equal(compactAge(before(3 * DAY + 5 * 60 * MIN), T0), "3d");
    assert.equal(compactAge(before(12 * DAY), T0), "12d");
    assert.equal(compactAge(before(364 * DAY), T0), "364d");
    assert.equal(compactAge(before(400 * DAY), T0), "1y");
    // (a clock a little ahead: never negative)
    assert.equal(compactAge(new Date(T0.getTime() + 5 * MIN), T0), "now");
    // ISO strings as the page has them
    assert.equal(compactAge(before(3 * DAY).toISOString(), T0.toISOString()), "3d");
  });

  it("in words for a screen reader", () => {
    assert.equal(ageWords(before(20_000), T0), "less than a minute");
    assert.equal(ageWords(before(130 * MIN), T0), "2 h 10");
    assert.equal(ageWords(before(120 * MIN), T0), "2 h");
    assert.equal(ageWords(before(50 * DAY), T0), "50 days");
  });
});

describe("the rail's grouping, counts and empty projects", () => {
  const starred = [
    { slug: "spiridush-web", name: null },
    { slug: "genie", name: null },
    { slug: "genie-local", name: null },
    { slug: "armata", name: "armata" },
    { slug: "acccess", name: null },
    { slug: "admin-v3", name: null },
  ];
  const rows = [
    // (the board's order: #231 above #228)
    row(231, "spiridush-web", "in_progress", { position: 1, assignee: "Chief of Staff", assignedAt: before(130 * MIN), activeAt: before(5 * MIN) }),
    row(228, "spiridush-web", "in_progress", { position: 2, assignee: "spiri-14", assignedAt: before(3 * DAY) }),
    ...[233, 234, 236, 237, 238, 239, 240].map((id) => row(id, "spiridush-web", "open", { createdAt: before(2 * DAY) })),
    row(102, "genie", "in_progress", { assignee: "genie-92", assignedAt: before(50 * DAY), activeAt: before(50 * DAY) }),
    row(476, "genie-local", "open", { createdAt: before(10 * DAY) }),
    row(99, "armata", "done"),
  ];
  const links = [
    { projectSlug: "spiridush-web", ticket: 231, kind: "thread" as const, id: 4, title: "Pricing page launch" },
    { projectSlug: "spiridush-web", ticket: 231, kind: "decision" as const, id: 21, title: "Push #231", state: "open" },
    { projectSlug: "spiridush-web", ticket: 228, kind: "decision" as const, id: 19, title: "Mail retry", state: "answered" },
  ];
  const g = groupTickets(rows, links, T0, { live: new Set(["spiri-14", "Chief of Staff"]), chief: "Chief of Staff", starred });

  it("the busiest projects first, then the ones with only tickets to do; the empty ones at the end by name", () => {
    assert.deepEqual(
      g.map((p) => p.slug),
      ["spiridush-web", "genie", "genie-local", "acccess", "admin-v3", "armata"],
    );
    assert.deepEqual(
      emptyProjects(g).map((p) => p.name),
      ["acccess", "admin-v3", "armata"],
    );
  });

  it("each project's counts: in progress, to do (shown or not), stale", () => {
    assert.deepEqual(
      g.map((p) => [p.slug, p.counts, countsLine(p.counts)]),
      [
        ["spiridush-web", { inProgress: 2, open: 7, stale: 0 }, "2 in progress · 7 to do"],
        ["genie", { inProgress: 1, open: 0, stale: 1 }, "1 in progress"],
        ["genie-local", { inProgress: 0, open: 1, stale: 0 }, "1 to do"],
        ["acccess", { inProgress: 0, open: 0, stale: 0 }, ""],
        ["admin-v3", { inProgress: 0, open: 0, stale: 0 }, ""],
        ["armata", { inProgress: 0, open: 0, stale: 0 }, ""],
      ],
    );
    assert.deepEqual([g[0].open.map((t) => t.id), g[0].moreOpen], [[233, 234, 236], 4]);
    assert.deepEqual(ticketTotals(g), { inProgress: 3, open: 8, stale: 1 });
    // (an older server's projects, without counts: from the lists)
    assert.deepEqual(countsOf({ ...g[0], counts: undefined }), { inProgress: 2, open: 7, stale: 0 });
  });

  it("the holder (the chief by its terminal), the decisions' state, and what the row says", () => {
    const [chiefs, spiri] = g[0].inProgress;
    assert.deepEqual([chiefs.chief, chiefs.claim, chiefs.links], [
      true,
      "live",
      [
        { kind: "thread", id: 4, title: "Pricing page launch" },
        { kind: "decision", id: 21, title: "Push #231", open: true },
      ],
    ]);
    assert.deepEqual([spiri.chief, spiri.links], [false, [{ kind: "decision", id: 19, title: "Mail retry", open: false }]]);
    assert.equal(ticketWords(chiefs, T0), ", in progress, held by the Chief of Staff, for 2 h 10, last activity 5 min ago");
    assert.equal(ticketWords(spiri, T0), ", in progress, held by spiri-14, for 3 days");
    assert.equal(ticketWords(g[1].inProgress[0], T0), ", in progress, held by genie-92, for 50 days, stale: no live claim");
    assert.equal(ticketWords(g[2].open[0], T0), ", to do, made 10 days ago");
    const nobody = groupTickets([row(7, "p", "in_progress", { createdAt: before(DAY) })], [], T0, { live: new Set() }).at(0)!.inProgress[0];
    assert.equal(ticketWords(nobody, T0), ", in progress, for 24 h, nobody on it");
  });

  it("nothing starred: nothing listed; a starred project not in the rows is listed empty", () => {
    assert.deepEqual(groupTickets([], [], T0), []);
    assert.deepEqual(
      groupTickets([], [], T0, { starred: [{ slug: "quiet", name: null }] }).map((p) => [p.slug, p.name, p.counts]),
      [["quiet", "quiet", { inProgress: 0, open: 0, stale: 0 }]],
    );
  });
});

describe("the rail's starred projects", () => {
  const stars = [
    { slug: "armata", label: "Armata" },
    { slug: "acccess", label: "acccess" },
    { slug: "quiet", label: "quiet" },
  ];
  const t = (project: string | null, view: string, closedAt: string | null = null) => ({ project, view, closedAt });
  const ip = (projectSlug: string, assignee: string | null, claimedUntil: Date | null = null) => ({ projectSlug, assignee, claimedUntil });

  it("orders filter tags by needs you, live work or tickets, then idle, alphabetically within groups", () => {
    const list = starredActivity(stars, [t("quiet", "needs_you"), t("armata", "working")], [], null, T0);
    assert.deepEqual(list.sort(projectTagOrder).map(p => p.slug), ["quiet", "armata", "acccess"]);
    const tickets = starredActivity(stars, [], [ip("quiet", "agent")], new Set(["agent"]), T0);
    assert.deepEqual(tickets.sort(projectTagOrder).map(p => p.slug), ["quiet", "acccess", "armata"]);
  });

  it("by name; open threads counted, closed ones and those of other projects or none left out; working and needing you apart", () => {
    const list = starredActivity(stars, [t("armata", "working"), t("armata", "needs_you"), t("armata", "done"), t("armata", "closed", T0.toISOString()), t("other", "working"), t(null, "working")], [], null, T0);
    assert.deepEqual(
      list.map((p) => [p.slug, p.openThreads, p.needsYou, p.working, p.liveTickets, liveOn(p)]),
      [
        ["acccess", 0, 0, 0, 0, false],
        ["armata", 3, 1, 1, 0, true],
        ["quiet", 0, 0, 0, 0, false],
      ],
    );
    assert.equal(starredWords(list[1]), "3 open threads: 1 needs you, 1 working");
    assert.equal(starredWords(list[0]), "0 open threads");
  });

  it("a ticket in progress is live while its holder holds it (tickets-core's claim): a lease running, or its terminal open", () => {
    const rows = [ip("acccess", "acc-1"), ip("acccess", "gone-2"), ip("quiet", "q-3", new Date(T0.getTime() + 60 * MIN)), ip("quiet", null), ip("elsewhere", "acc-1")];
    const seen = starredActivity(stars, [], rows, new Set(["acc-1"]), T0);
    assert.deepEqual(
      seen.map((p) => [p.slug, p.liveTickets, liveOn(p)]),
      [
        ["acccess", 1, true],
        ["armata", 0, false],
        ["quiet", 1, true],
      ],
    );
    assert.equal(starredWords(seen[0]), "0 open threads; 1 ticket in progress with a live claim");
    // the terminals unknown: only a lease running counts
    assert.deepEqual(
      starredActivity(stars, [], rows, null, T0).map((p) => p.liveTickets),
      [0, 0, 1],
    );
  });

  it("nothing starred: nothing listed", () => {
    assert.deepEqual(starredActivity([], [t("armata", "working")], [ip("armata", "a")], new Set(["a"]), T0), []);
  });
});
