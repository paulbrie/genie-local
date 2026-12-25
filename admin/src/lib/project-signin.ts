import "server-only";

import { sql } from "drizzle-orm";

import { db } from "@/db";
import { projects } from "@/db/schema";

/**
 * Whether a project's apps are for those signed in to the admin only (projects.signin_required, migration 0058; the
 * Access tab): nginx then asks the admin's sign-in check before each request reaches them (renderProjectsConfText's
 * `signin`). Off unless the owner turns it on: every project stays public, as before. The column isn't declared in
 * schema.ts and is read through to_jsonb, so this build runs on a database before 0058 (every project then public,
 * the switch "not ready") and an older build on one after (which ignores it, every project public again).
 */
export const signinRequiredSql = sql<boolean>`coalesce((to_jsonb(${projects}) ->> 'signin_required')::boolean, false)`;

/** Migration 0058 hasn't run: the switch can't be kept yet. */
export class SigninNotReady extends Error {
  constructor() {
    super("Sign-in for a project's apps isn't ready on this server: its database change (migration 0058) hasn't run yet.");
  }
}

const rowsOf = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? []) as T[];

/** The project's switch, and whether the database has it (before 0058: not ready, off). */
export async function projectSignin(projectId: number): Promise<{ ready: boolean; on: boolean }> {
  const [row] = rowsOf<{ ready: boolean; required: boolean }>(
    await db.execute(sql`
      select to_jsonb(p) ? 'signin_required' as ready, coalesce((to_jsonb(p) ->> 'signin_required')::boolean, false) as required
      from projects p where p.id = ${projectId}`),
  );
  return { ready: !!row?.ready, on: !!row?.required };
}

/** Turn it on or off (the caller then writes the include again: applyNginx). Throws SigninNotReady before 0058. */
export async function setProjectSignin(projectId: number, on: boolean): Promise<void> {
  if (!(await projectSignin(projectId)).ready) throw new SigninNotReady();
  await db.execute(sql`update projects set signin_required = ${on}, updated_at = now() where id = ${projectId}`);
}
