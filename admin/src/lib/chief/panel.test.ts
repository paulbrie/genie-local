// The project panel's reads (panel.ts) on a throwaway Postgres: CHIEF_PANEL_TEST_DATABASE_URL, migrated (all of
// drizzle/). Skipped without it. Never point it at a database that matters: the tests delete the projects they made
// (`panel-test-*`) and the chief's threads and decisions they find. Then the API (panel-api.ts) on those reads.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "../../db/schema";
import { openThread, closeThread } from "./chat-store";
import { dedupeKey } from "./core";
import { projectPanelRows } from "./panel";
import { panelApi } from "./panel-api";
import type { PanelData } from "./panel-core";
import { answerDecision, openDecision, type Db } from "./store";

const URL = process.env.CHIEF_PANEL_TEST_DATABASE_URL;

describe("the project panel's reads", { skip: !URL && "no CHIEF_PANEL_TEST_DATABASE_URL" }, () => {
  let pool: Pool;
  let db: Db;
  const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as T[];
  let a = 0;
  let b = 0;
  const ids: Record<string, number> = {};

  before(async () => {
    pool = new Pool({ connectionString: URL, max: 4 });
    db = drizzle(pool, { schema });
  });
  beforeEach(async () => {
    await q("delete from chief_messages; delete from chief_thread_workers; delete from chief_decision_events; delete from chief_decisions; delete from chief_threads");
    await q("delete from projects where slug like 'panel-test-%'");
    [{ id: a }] = await q<{ id: number }>("insert into projects (slug, path, name) values ('panel-test-a', '/p/panel-test-a', 'Panel A') returning id");
    [{ id: b }] = await q<{ id: number }>("insert into projects (slug, path, archived) values ('panel-test-b', '/p/panel-test-b', true) returning id");
    await q("insert into project_production (project_id, url) values ($1, 'https://a.example.com')", [a]);
    await q("insert into apps (project_id, slug, path, port) values ($1, '', '/p/panel-test-a', 3101), ($1, 'web', '/p/panel-test-a/web', null)", [a]);
    const add = async (key: string, project: number, title: string, status: string, position: number, extra = "") => {
      const [r] = await q<{ id: number }>(`insert into tasks (project_id, title, status, position${extra ? ", assignee, assigned_at, claimed_until" : ""}) values ($1, $2, $3, $4${extra ? `, ${extra}` : ""}) returning id`, [project, title, status, position]);
      ids[key] = r.id;
    };
    await add("todo2", a, "Second to do", "open", 2);
    await add("todo1", a, "First to do", "open", 1);
    await add("ip", a, "Undo loses a stroke", "in_progress", 5, "'panel-a-1', now() - interval '2 hours', now() + interval '1 hour'");
    await add("ip2", a, "Old one", "in_progress", 0, "'gone-9', now() - interval '20 days', null");
    await add("done", a, "Shipped", "done", 0);
    await add("other", b, "Not this project's", "open", 0);
    // (the old one's last activity: a comment 3 days ago, later than its change)
    await q("update tasks set updated_at = now() - interval '20 days' where id = $1", [ids.ip2]);
    await q("insert into task_comments (task_id, author, body, created_at) values ($1, 'agent', 'still on it', now() - interval '3 days')", [ids.ip2]);
  });
  after(async () => {
    await q("delete from chief_decision_events; delete from chief_decisions; delete from chief_messages; delete from chief_threads").catch(() => {});
    await q("delete from projects where slug like 'panel-test-%'").catch(() => {});
    await pool?.end();
  });

  it("one project, archived or not, its production, apps, tickets not done in the board's order and their last activity", async () => {
    const r = await projectPanelRows(db, "panel-test-a");
    assert.deepEqual(r.project, { id: a, slug: "panel-test-a", name: "Panel A", path: "/p/panel-test-a", archived: false, production: "https://a.example.com", apps: [{ slug: "", port: 3101 }, { slug: "web", port: null }] });
    assert.deepEqual(r.rows.map((x) => x.title), ["Old one", "Undo loses a stroke", "First to do", "Second to do"]);
    const old = r.rows[0];
    assert.equal(old.assignee, "gone-9");
    assert.ok(old.activeAt && Date.now() - old.activeAt.getTime() < 4 * 86_400_000 && Date.now() - old.activeAt.getTime() > 2 * 86_400_000, "its comment, later than its change");
    assert.ok(r.rows[1].claimedUntil && r.rows[1].claimedUntil.getTime() > Date.now());
    assert.equal(r.ticket, null);
    const archived = await projectPanelRows(db, "panel-test-b");
    assert.deepEqual([archived.project?.archived, archived.project?.name, archived.rows.map((x) => x.title)], [true, null, ["Not this project's"]]);
    assert.deepEqual(await projectPanelRows(db, "panel-test-none"), { project: null, rows: [], links: [], ticket: null });
  });

  it("the open threads and the open or answered decisions naming one of its tickets", async () => {
    const { thread } = await openThread(db, { title: "Undo", origin: "chief", project: "panel-test-a", ticket: ids.ip });
    const { thread: closed } = await openThread(db, { title: "Closed one", origin: "chief", project: "panel-test-a", ticket: ids.ip });
    await closeThread(db, closed.id, "chief", "the chief");
    const push = (title: string) => ({ kind: "push" as const, title, dedupeKey: dedupeKey({ kind: "push", title }), askedBy: "cli:test", project: "panel-test-a", ticket: ids.ip });
    const { decision: d1 } = await openDecision(db, push("Push panel-test-a's undo fix for its ticket to origin/main"));
    const { decision: d2 } = await openDecision(db, { ...push("Push panel-test-a's other fix for the same ticket to origin/main"), dedupeKey: "push:other" });
    await answerDecision(db, d2.number, { option: "Yes", comment: null }, { subject: "user:p@panel.test", userId: null, name: "Paul" });
    const r = await projectPanelRows(db, "panel-test-a");
    assert.deepEqual(
      r.links.map((l) => [l.kind, l.id, l.ticket, l.state ?? null]),
      [
        ["thread", thread.id, ids.ip, null],
        ["decision", d1.number, ids.ip, "open"],
        ["decision", d2.number, ids.ip, "answered"],
      ],
    );
  });

  it("the thread's own ticket: among the rows, done, or another project's", async () => {
    assert.equal((await projectPanelRows(db, "panel-test-a", ids.ip)).ticket, null);
    assert.deepEqual((await projectPanelRows(db, "panel-test-a", ids.done)).ticket, { id: ids.done, title: "Shipped", status: "done" });
    assert.deepEqual((await projectPanelRows(db, "panel-test-a", ids.other)).ticket, { id: ids.other, title: "Not this project's", status: "elsewhere" });
    assert.equal((await projectPanelRows(db, "panel-test-a", 999_999_999)).ticket, null);
  });

  it("the API on these reads: the tickets judged and the thread's own marked, git and what runs as given", async () => {
    const api = panelApi({
      rows: (slug, ticket) => projectPanelRows(db, slug, ticket),
      who: async () => ({ subject: "user:p@panel.test", userId: null, name: "Paul", admin: false }),
      running: async (p) => ({ running: true, ports: p.apps.flatMap((x) => (x.port ? [x.port] : [])) }),
      git: async () => ({ state: "none" }),
      terminals: async () => ({ names: ["panel-a-1"], chief: null }),
    });
    const res = await api.get(new Request(`http://localhost/api/chief/project?slug=panel-test-a&ticket=${ids.todo2}`));
    assert.equal(res.status, 200);
    const d = (await res.json()) as PanelData;
    assert.ok(d.known);
    assert.deepEqual(d.project, { slug: "panel-test-a", name: "Panel A", archived: false, running: true, ports: [3101], production: "https://a.example.com" });
    assert.deepEqual(
      d.tickets.shown.map((t) => [t.title, t.status, t.holder, t.claim]),
      [
        ["Old one", "in_progress", "gone-9", "lapsed"],
        ["Undo loses a stroke", "in_progress", "panel-a-1", "live"],
        ["First to do", "open", null, "none"],
        ["Second to do", "open", null, "none"],
      ],
    );
    assert.equal(d.tickets.shown[0].stale, false, "a comment 3 days ago: not stale");
    assert.equal(d.tickets.mine, ids.todo2);
    assert.deepEqual(d.tickets.counts, { inProgress: 2, open: 2, stale: 0 });
    assert.deepEqual(d.git, { state: "none" });
    const none = (await (await api.get(new Request("http://localhost/api/chief/project?slug=panel-test-zzz"))).json()) as PanelData;
    assert.equal(none.known, false);
  });
});
