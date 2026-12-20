// GET /api/chief/project (panel-api.ts) on rows in memory: who reads it (anyone signed in, members too), what's checked,
// a folder name no project has, the project's facts, its tickets as the tickets block judges them and capped with the
// thread's own, its git as the deps give it ("reading" passed on), and what fails softly. The SQL is panel.test.ts's.
import { strict as assert } from "node:assert";
import { beforeEach, describe, it } from "node:test";

import type { Viewer } from "./api";
import type { PanelRows } from "./panel";
import { panelApi, type PanelApiDeps } from "./panel-api";
import type { PanelData, PanelGit } from "./panel-core";
import type { TicketRow } from "./tickets-core";

const T0 = new Date("2026-12-20T18:00:00Z");
const PAUL: Viewer = { subject: "user:paul@example.com", userId: 1, name: "Paul", admin: true };
const IOANA: Viewer = { subject: "user:ioana@example.com", userId: 3, name: "Ioana", admin: false };

const row = (id: number, status: string, position: number, over: Partial<TicketRow> = {}): TicketRow => ({
  id,
  projectSlug: "armata",
  projectName: "Armata",
  title: `Ticket ${id}`,
  status,
  assignee: null,
  claimedUntil: null,
  position,
  createdAt: new Date(T0.getTime() - 3 * 86_400_000),
  assignedAt: null,
  ...over,
});

let viewer: Viewer | null;
let rows: PanelRows;
let asked: [string, number | null][];
let git: PanelGit;
let terms: { names: string[]; chief: string | null } | null;
let termsAsked = 0;

const deps = (over: Partial<PanelApiDeps> = {}): PanelApiDeps => ({
  who: async () => viewer,
  rows: async (slug, ticket) => {
    asked.push([slug, ticket]);
    return rows;
  },
  running: async (p) => ({ running: p.apps.some((a) => a.slug === "web"), ports: [3024] }),
  git: async () => git,
  terminals: async () => {
    termsAsked++;
    return terms;
  },
  now: () => T0,
  ...over,
});
const req = (q: string) => new Request(`http://localhost/api/chief/project${q}`);
const read = async (q: string, d = deps()) => {
  const res = await panelApi(d).get(req(q));
  return { status: res.status, json: (await res.json()) as PanelData & { error?: string } };
};

beforeEach(() => {
  viewer = PAUL;
  asked = [];
  termsAsked = 0;
  terms = { names: ["armata-3", "Chief of Staff"], chief: "Chief of Staff" };
  git = { state: "ok", app: "", dir: "/p/armata", own: false, cloneDir: null, branch: "main", sync: { origin: true, onOrigin: true, ahead: 2, behind: 0 }, changes: 3, commits: [{ sha: "abc1234", at: T0.toISOString(), subject: "one" }], others: [], readAt: T0.toISOString() };
  rows = {
    project: { id: 7, slug: "armata", name: "Armata", path: "/p/armata", archived: false, production: "https://armata.example.com", apps: [{ slug: "web", port: 3024 }] },
    rows: [
      row(1, "open", 2),
      row(2, "in_progress", 9, { assignee: "armata-3", assignedAt: new Date(T0.getTime() - 3_600_000) }),
      row(3, "in_progress", 1, { assignee: "Chief of Staff" }),
      row(4, "in_progress", 3, { assignee: "gone-7", activeAt: new Date(T0.getTime() - 10 * 86_400_000), assignedAt: new Date(T0.getTime() - 20 * 86_400_000) }),
      ...Array.from({ length: 10 }, (_, i) => row(10 + i, "open", 10 + i)),
    ],
    links: [{ projectSlug: "armata", ticket: 2, kind: "thread", id: 5, title: "Undo" }],
    ticket: null,
  };
});

describe("the project panel's API: who and what", () => {
  it("nobody signed in: 401, nothing read", async () => {
    viewer = null;
    assert.equal((await read("?slug=armata")).status, 401);
    assert.deepEqual(asked, []);
  });

  it("a member reads it as an admin does (it changes nothing)", async () => {
    viewer = IOANA;
    const r = await read("?slug=armata");
    assert.equal(r.status, 200);
    assert.equal(r.json.known, true);
  });

  it("a folder name is checked; a ticket must be a number", async () => {
    assert.equal((await read("")).status, 400);
    assert.equal((await read("?slug=a/b")).status, 400);
    assert.equal((await read("?slug=%20")).status, 400);
    await read("?slug=armata&ticket=12x");
    await read("?slug=armata&ticket=12");
    assert.deepEqual(asked, [
      ["armata", null],
      ["armata", 12],
    ]);
  });

  it("a folder name no project has: known false, nothing else asked", async () => {
    rows = { project: null, rows: [], links: [], ticket: null };
    let gitAsked = false;
    const r = await read("?slug=armata-v9", deps({ git: async () => ((gitAsked = true), git) }));
    assert.deepEqual(r.json, { known: false, slug: "armata-v9", now: T0.toISOString() });
    assert.equal(gitAsked, false);
  });
});

describe("the project panel's API: the project", () => {
  it("its name, whether it runs and on which ports, its production address", async () => {
    const r = await read("?slug=armata");
    assert.ok(r.json.known);
    assert.deepEqual(r.json.project, { slug: "armata", name: "Armata", archived: false, running: true, ports: [3024], production: "https://armata.example.com" });
  });

  it("its tickets: in progress first by the board's order, held as the tickets block says, stale judged, capped with how many more", async () => {
    const r = await read("?slug=armata");
    assert.ok(r.json.known);
    const t = r.json.tickets;
    assert.deepEqual(t.shown.map((x) => x.id), [3, 4, 2, 1, 10, 11, 12, 13]);
    assert.deepEqual(t.counts, { inProgress: 3, open: 11, stale: 1 });
    assert.equal(t.more, 14 - 8);
    assert.deepEqual([t.shown[0].chief, t.shown[0].claim], [true, "live"]);
    assert.deepEqual([t.shown[1].claim, t.shown[1].stale], ["lapsed", true], "its holder's terminal gone, nothing for 10 days");
    assert.deepEqual(t.shown[2].links, [{ kind: "thread", id: 5, title: "Undo" }]);
    assert.deepEqual([t.terminals, t.staleDays, t.mine, t.mineElse], [true, 7, null, null]);
  });

  it("the thread's ticket marked, past the cap too; one done said as such", async () => {
    const r = await read("?slug=armata&ticket=19");
    assert.ok(r.json.known);
    assert.equal(r.json.tickets.mine, 19);
    assert.equal(r.json.tickets.shown.at(-1)?.id, 19);
    rows.ticket = { id: 40, title: "Shipped", status: "done" };
    const d = await read("?slug=armata&ticket=40");
    assert.ok(d.json.known);
    assert.deepEqual([d.json.tickets.mine, d.json.tickets.mineElse], [null, { id: 40, title: "Shipped", status: "done" }]);
  });

  it("the terminals unreadable: no claim lapsed, none stale for it", async () => {
    terms = null;
    const r = await read("?slug=armata");
    assert.ok(r.json.known);
    assert.equal(r.json.tickets.terminals, false);
    assert.equal(r.json.tickets.counts.stale, 0);
    assert.equal(r.json.tickets.shown.find((x) => x.id === 4)?.claim, "unknown");
  });

  it("the terminals asked only when something is held or in progress", async () => {
    rows.rows = [row(1, "open", 0)];
    await read("?slug=armata");
    assert.equal(termsAsked, 0);
  });

  it("its git as read, 'reading' passed on, a failure in words; no git dep: none", async () => {
    let r = await read("?slug=armata");
    assert.ok(r.json.known);
    assert.deepEqual(r.json.git, git);
    git = { state: "reading" };
    r = await read("?slug=armata");
    assert.ok(r.json.known);
    assert.deepEqual(r.json.git, { state: "reading" });
    r = await read("?slug=armata", deps({ git: async () => Promise.reject(new Error("git exploded")) }));
    assert.ok(r.json.known);
    assert.deepEqual(r.json.git, { state: "failed", why: "git exploded" });
    r = await read("?slug=armata", deps({ git: undefined }));
    assert.ok(r.json.known);
    assert.deepEqual(r.json.git, { state: "none" });
  });

  it("what runs unreadable: running null, no ports; nothing open: an empty list", async () => {
    rows.rows = [];
    const r = await read("?slug=armata", deps({ running: async () => null }));
    assert.ok(r.json.known);
    assert.deepEqual([r.json.project.running, r.json.project.ports], [null, []]);
    assert.deepEqual([r.json.tickets.shown, r.json.tickets.more, r.json.tickets.counts], [[], 0, { inProgress: 0, open: 0, stale: 0 }]);
  });
});
