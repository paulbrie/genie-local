// The rename's database part on a throwaway Postgres: RENAME_TEST_DATABASE_URL, migrated (all of drizzle/). Skipped
// without it. Never point it at a database that matters: the tests delete the projects they make (names "rn-…").
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "../db/schema";
import type { Db } from "./chief/store";
import { allPairs, countRows, projectRow, renameRows, RenameError, type Folder } from "./project-rename-store";

const URL = process.env.RENAME_TEST_DATABASE_URL;

describe("renaming a project's rows", { skip: !URL && "no RENAME_TEST_DATABASE_URL" }, () => {
  let pool: Pool;
  let db: Db;
  const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as T[];
  const ROOT = "/srv/rn";
  let pid: number;
  let other: number;

  const folder = (log: string[], over: Partial<Folder> = {}): Folder => ({
    rename: async () => void log.push("rename"),
    undo: async () => void log.push("undo"),
    ...over,
  });
  const args = { oldSlug: "rn-old", newSlug: "rn-new", from: `${ROOT}/rn-old`, to: `${ROOT}/rn-new` };

  before(async () => {
    pool = new Pool({ connectionString: URL, max: 4 });
    db = drizzle(pool, { schema });
  });
  beforeEach(async () => {
    await q("delete from projects where slug like 'rn-%'");
    await q("drop trigger if exists rn_boom on projects");
    await q("delete from chief_threads where project like 'rn-%' or title in ('t1', 't2', 't3', 't4'); delete from chief_decisions where project like 'rn-%'; delete from mcp_tasks where project like 'rn-%'; delete from usage_daily where project like 'rn-%'");
    pid = (await q<{ id: number }>("insert into projects (slug, path) values ('rn-old', $1) returning id", [`${ROOT}/rn-old`]))[0].id;
    other = (await q<{ id: number }>("insert into projects (slug, path) values ('rn-old-2', $1) returning id", [`${ROOT}/rn-old-2`]))[0].id;
    await q("insert into apps (project_id, slug, path) values ($1, '', $2), ($1, 'admin', $3), ($1, 'web', $4), ($5, '', $6)", [pid, `${ROOT}/rn-old`, `${ROOT}/rn-old/admin`, `${ROOT}/rn-old/apps/web`, other, `${ROOT}/rn-old-2`]);
    await q("insert into tasks (project_id, title) values ($1, 'a ticket'), ($1, 'another'), ($2, 'a neighbour''s')", [pid, other]);
    await q("insert into notes (project_id, body) values ($1, 'a note')", [pid]);
    await q("insert into project_stars (subject, project_id) values ('admin', $1)", [pid]);
    await q("insert into chief_threads (title, project, state) values ('t1', 'rn-old', 'working'), ('t2', 'rn-old', 'done'), ('t3', 'rn-old-2', 'working'), ('t4', null, 'working')");
    await q("insert into chief_decisions (dedupe_key, kind, title, project) values ('rn-k1', 'push', 'd1', 'rn-old'), ('rn-k2', 'push', 'd2', 'rn-old-2')");
    await q("insert into mcp_tasks (thread_id, project) select id, 'rn-old' from chief_threads where title = 't1'");
  });
  after(async () => {
    await q("delete from projects where slug like 'rn-%'");
    await q("drop trigger if exists rn_boom on projects");
    await q("delete from chief_threads where project like 'rn-%' or title in ('t1', 't2', 't3', 't4'); delete from chief_decisions where project like 'rn-%'; delete from mcp_tasks where project like 'rn-%'; delete from usage_daily where project like 'rn-%'");
    await pool?.end();
  });

  it("counts what names the project, for the preview", async () => {
    const c = await countRows(db, "rn-old");
    assert.equal(c.apps, 3);
    assert.equal(c.tickets, 2);
    assert.equal(c.notes, 1);
    assert.equal(c.stars, 1);
    assert.equal(c.threads, 2);
    assert.equal(c.decisions, 1);
  });

  it("changes the slug, the path, every app's path, and the chief's tags, in one go, then the folder", async () => {
    await q("insert into usage_daily (source, model, day, session, project) values ('claude', 'm', '2026-12-30', 's1', 'rn-old'), ('claude', 'm', '2026-12-30', 's2', 'rn-old-2')");
    const log: string[] = [];
    const done = await renameRows(db, args, folder(log));
    assert.deepEqual(log, ["rename"]);
    assert.equal(done.projectId, pid);
    assert.equal(done.apps, 3);
    assert.equal(done.chiefThreads, 2);
    assert.equal(done.chiefDecisions, 1);
    assert.equal(done.usageDays, 1);
    assert.equal(done.mcpTasks, 1);
    assert.equal((await q("select 1 from mcp_tasks where project = 'rn-new'")).length, 1);

    assert.deepEqual(await q("select slug, path from projects where id = $1", [pid]), [{ slug: "rn-new", path: `${ROOT}/rn-new` }]);
    assert.deepEqual((await q<{ slug: string; path: string }>("select slug, path from apps where project_id = $1 order by slug", [pid])), [
      { slug: "", path: `${ROOT}/rn-new` },
      { slug: "admin", path: `${ROOT}/rn-new/admin` },
      { slug: "web", path: `${ROOT}/rn-new/apps/web` },
    ]);
    // the tickets, the note and the star are the same rows: they were never keyed by the name
    assert.equal((await q("select 1 from tasks where project_id = $1", [pid])).length, 2);
    assert.equal((await q("select 1 from notes where project_id = $1", [pid])).length, 1);
    assert.equal((await q("select 1 from project_stars where project_id = $1", [pid])).length, 1);
    assert.deepEqual((await q<{ project: string }>("select project from chief_threads where title in ('t1', 't2') order by title")).map((r) => r.project), ["rn-new", "rn-new"]);
    assert.deepEqual((await q<{ project: string | null; title: string }>("select project, title from chief_threads where title in ('t3', 't4') order by title")).map((r) => r.project), ["rn-old-2", null]);
    assert.equal((await q<{ project: string }>("select project from chief_decisions where dedupe_key = 'rn-k1'"))[0].project, "rn-new");
    assert.equal((await q<{ project: string }>("select project from chief_decisions where dedupe_key = 'rn-k2'"))[0].project, "rn-old-2");
    assert.deepEqual((await q<{ project: string }>("select project from usage_daily order by session")).filter((r) => r.project.startsWith("rn-")).map((r) => r.project), ["rn-new", "rn-old-2"]);
    // a neighbour whose name starts the same, and its apps' paths, are untouched
    assert.deepEqual(await q("select slug, path from projects where id = $1", [other]), [{ slug: "rn-old-2", path: `${ROOT}/rn-old-2` }]);
    assert.equal((await q<{ path: string }>("select path from apps where project_id = $1", [other]))[0].path, `${ROOT}/rn-old-2`);
    assert.equal((await projectRow(db, "rn-old")), null);
    assert.equal((await projectRow(db, "rn-new"))?.id, pid);
    assert.ok((await allPairs(db)).some((p) => p.project === "rn-new" && p.app === "admin"));
  });

  it("refuses a name a project already has, archived or not, and changes nothing", async () => {
    await q("insert into projects (slug, path, archived) values ('rn-new', $1, true)", [`${ROOT}/rn-new`]);
    const log: string[] = [];
    await assert.rejects(() => renameRows(db, args, folder(log)), (e: Error) => e instanceof RenameError && /already known/.test(e.message));
    assert.deepEqual(log, [], "the folder was not touched");
    assert.equal((await projectRow(db, "rn-old"))?.id, pid);
    assert.equal((await q("select 1 from chief_threads where project = 'rn-old'")).length, 2);
  });

  it("refuses a project that isn't there", async () => {
    await assert.rejects(() => renameRows(db, { ...args, oldSlug: "rn-nope" }, folder([])), /No project called "rn-nope"/);
  });

  it("the folder failing rolls the rows back, whole", async () => {
    const log: string[] = [];
    await assert.rejects(
      () => renameRows(db, args, folder(log, { rename: async () => { throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }); } })),
      /EACCES/,
    );
    assert.deepEqual(log, [], "nothing to undo: the folder never moved");
    assert.deepEqual(await q("select slug, path from projects where id = $1", [pid]), [{ slug: "rn-old", path: `${ROOT}/rn-old` }]);
    assert.equal((await q<{ path: string }>("select path from apps where project_id = $1 and slug = 'admin'", [pid]))[0].path, `${ROOT}/rn-old/admin`);
    assert.equal((await q("select 1 from chief_threads where project = 'rn-old'")).length, 2);
    assert.equal((await q("select 1 from chief_decisions where project = 'rn-old'")).length, 1);
  });

  it("the database failing after the folder moved puts the folder back", async () => {
    // a constraint trigger that refuses at commit, once the folder has moved
    await q(`create or replace function rn_boom() returns trigger language plpgsql as $$ begin if new.slug = 'rn-new' then raise exception 'rn boom at commit'; end if; return null; end $$`);
    await q("create constraint trigger rn_boom after update on projects deferrable initially deferred for each row execute function rn_boom()");
    const log: string[] = [];
    await assert.rejects(() => renameRows(db, args, folder(log)), /rn boom at commit/);
    assert.deepEqual(log, ["rename", "undo"]);
    assert.deepEqual(await q("select slug, path from projects where id = $1", [pid]), [{ slug: "rn-old", path: `${ROOT}/rn-old` }]);
    assert.equal((await q("select 1 from chief_threads where project = 'rn-old'")).length, 2);
  });

  it("when the folder can't be put back either, says where it is", async () => {
    await q(`create or replace function rn_boom() returns trigger language plpgsql as $$ begin if new.slug = 'rn-new' then raise exception 'rn boom at commit'; end if; return null; end $$`);
    await q("create constraint trigger rn_boom after update on projects deferrable initially deferred for each row execute function rn_boom()");
    await assert.rejects(
      () => renameRows(db, args, folder([], { undo: async () => { throw new Error("EBUSY"); } })),
      (e: Error) => e instanceof RenameError && e.message.includes(`it is at ${ROOT}/rn-new`) && e.message.includes("EBUSY") && e.message.includes("rn boom at commit"),
    );
  });

  it("renames a root app's path exactly and an app named like a prefix of another correctly", async () => {
    await q("insert into apps (project_id, slug, path) values ($1, 'rn-old', $2)", [pid, `${ROOT}/rn-old/rn-old`]);
    await renameRows(db, args, folder([]));
    assert.equal((await q<{ path: string }>("select path from apps where project_id = $1 and slug = 'rn-old'", [pid]))[0].path, `${ROOT}/rn-new/rn-old`);
  });
});
