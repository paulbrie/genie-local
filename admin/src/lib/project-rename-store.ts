// Renaming a project, the database part (T-147): every row that names the project by its slug or by its path, changed
// in ONE transaction together with the folder's rename. As chief/store.ts: no "server-only" and the db handed in, so
// project-rename-store.test.ts runs it on a throwaway Postgres.
//
// What names a project by something other than its id (the audit, 2026-12-31; everything else — tickets, notes, apps,
// stars, git credentials, portal, Vercel, Railway, mail requests — holds `project_id` and follows by itself):
//   projects.slug, projects.path               the project's own row
//   apps.path                                  absolute: the project's folder (root app) or a folder in it
//   chief_threads.project                      the Chief of Staff's threads (0047), text
//   chief_decisions.project                    its decisions (0044), text
//   mcp_tasks.project                          the Claude connector's tasks (0052), text
//   usage_daily.project                        a day's usage by the folder it ran in (0055), text
// Left alone: status_snapshots.raw (old snapshots say the old path; the next scan adds a new one), mail_work.listed
// (a list of slugs asked about a moment ago), task_attachments.path (relative to its own store).

import { sql } from "drizzle-orm";

import type { Db } from "./chief/store";
import type { Counts } from "./project-rename-core";

/** A rename the database or the folder refused, in words. */
export class RenameError extends Error {}

/** An error in words: the database's own message under drizzle's "Failed query" wrapper. */
export function errorText(e: unknown): string {
  let x = e as { message?: string; cause?: unknown } | undefined;
  for (let i = 0; i < 3 && x?.cause; i++) x = x.cause as typeof x;
  return (x?.message ?? String(e)).trim();
}

type Rows<T> = { rows: T[] };
const rows = async <T>(db: Db, q: ReturnType<typeof sql>): Promise<T[]> => ((await db.execute(q)) as unknown as Rows<T>).rows;

/** Whether the table is there (the chief's and the usage's came with later migrations). */
async function has(db: Db, table: string): Promise<boolean> {
  const [r] = await rows<{ t: string | null }>(db, sql`select to_regclass(${`public.${table}`})::text as t`);
  return !!r?.t;
}

/** What names `slug` in the tables that hold its name (not its apps' paths), for the preview. */
export async function countRows(db: Db, slug: string): Promise<Omit<Counts, "reviewRepos" | "machinesFile">> {
  const [p] = await rows<{ id: number; apps: number; tickets: number; notes: number; stars: number }>(
    db,
    sql`select p.id,
          (select count(*)::int from apps a where a.project_id = p.id) as apps,
          (select count(*)::int from tasks t where t.project_id = p.id) as tickets,
          (select count(*)::int from notes n where n.project_id = p.id) as notes,
          (select count(*)::int from project_stars s where s.project_id = p.id) as stars
        from projects p where p.slug = ${slug}`,
  );
  const count = async (table: string, column: string) =>
    (await has(db, table)) ? Number((await rows<{ n: number }>(db, sql`select count(*)::int as n from ${sql.identifier(table)} where ${sql.identifier(column)} = ${slug}`))[0]?.n ?? 0) : 0;
  return {
    apps: p?.apps ?? 0,
    tickets: p?.tickets ?? 0,
    notes: p?.notes ?? 0,
    stars: p?.stars ?? 0,
    threads: await count("chief_threads", "project"),
    decisions: await count("chief_decisions", "project"),
    mcpTasks: await count("mcp_tasks", "project"),
    usageDays: await count("usage_daily", "project"),
  };
}

/** The project row with `slug`: its path and whether it is archived; null for none. */
export async function projectRow(db: Db, slug: string): Promise<{ id: number; path: string; archived: boolean } | null> {
  const [r] = await rows<{ id: number; path: string; archived: boolean }>(db, sql`select id, path, archived from projects where slug = ${slug}`);
  return r ?? null;
}

/** Every project's apps as (project slug, app slug), for telling whose a run is (runningOf). */
export async function allPairs(db: Db): Promise<{ project: string; app: string }[]> {
  return rows<{ project: string; app: string }>(db, sql`select p.slug as project, a.slug as app from apps a join projects p on p.id = a.project_id`);
}

export type Folder = {
  /** renames the folder (fs.rename); throws when it can't */
  rename: () => Promise<void>;
  /** puts it back, when the database fails after it */
  undo: () => Promise<void>;
};

export type RenameDone = { projectId: number; apps: number; chiefThreads: number; chiefDecisions: number; mcpTasks: number; usageDays: number };

/**
 * The rows and the folder, together. In one transaction: the project's row (slug, path), its apps' paths, and the
 * slug in the text columns above; then, still inside it, the folder is renamed. The folder failing rolls the rows back
 * (the transaction is abandoned); the commit failing after the folder moved puts the folder back (`undo`), and if that
 * fails too, says where the folder is. Names the database already has are refused before anything is changed.
 */
export async function renameRows(db: Db, a: { oldSlug: string; newSlug: string; from: string; to: string }, folder: Folder): Promise<RenameDone> {
  let moved = false;
  try {
    return await db.transaction(async (t) => {
      const tx = t as unknown as Db;
      // (the project's row is locked from here: a scan's upsert of it waits for the commit)
      const [p] = await rows<{ id: number }>(tx, sql`select id from projects where slug = ${a.oldSlug} for update`);
      if (!p) throw new RenameError(`No project called "${a.oldSlug}".`);
      const [taken] = await rows<{ id: number }>(tx, sql`select id from projects where slug = ${a.newSlug}`);
      if (taken) throw new RenameError(`A project called "${a.newSlug}" is already known to the admin.`);

      await tx.execute(sql`update projects set slug = ${a.newSlug}, path = ${a.to}, updated_at = now() where id = ${p.id}`);
      // (an app's path is the project's folder, or inside it: the old folder's prefix is replaced)
      const apps = await rows<{ id: number }>(
        tx,
        sql`update apps set path = ${a.to} || substr(path, length(${a.from}) + 1), updated_at = now()
            where project_id = ${p.id} and (path = ${a.from} or starts_with(path, ${`${a.from}/`})) returning id`,
      );
      const text = async (table: string) =>
        (await has(tx, table)) ? (await rows<{ x: number }>(tx, sql`update ${sql.identifier(table)} set project = ${a.newSlug} where project = ${a.oldSlug} returning 1 as x`)).length : 0;
      const done: RenameDone = {
        projectId: p.id,
        apps: apps.length,
        chiefThreads: await text("chief_threads"),
        chiefDecisions: await text("chief_decisions"),
        mcpTasks: await text("mcp_tasks"),
        usageDays: await text("usage_daily"),
      };

      await folder.rename();
      moved = true;
      return done;
    });
  } catch (e) {
    if (moved) {
      try {
        await folder.undo();
      } catch (u) {
        throw new RenameError(
          `The database refused the rename after the folder was moved (${errorText(e)}), and the folder could not be moved back (${errorText(u)}): it is at ${a.to}; move it to ${a.from} by hand.`,
        );
      }
    }
    throw e instanceof RenameError ? e : new RenameError(errorText(e));
  }
}
