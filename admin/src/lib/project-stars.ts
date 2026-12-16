import "server-only";

import { and, eq } from "drizzle-orm";
import { cookies } from "next/headers";

import { db } from "@/db";
import { projects, projectStars } from "@/db/schema";
import { readSessionToken, SESSION_COOKIE } from "@/lib/session";

// Starred projects, per person (`project_stars`, keyed by the session's subject: "user:<email>" for Sign in with Genie,
// "admin" for the shared login), so a phone and a computer signed in as the same person agree. The lists put them
// first and the sidebar folds the rest away (project-stars-core.ts); the portal's outside users have none of this.

/** Who the request's session is (its subject), null without a valid one. */
export async function sessionSubject(token?: string | null): Promise<string | null> {
  const value = token === undefined ? (await cookies()).get(SESSION_COOKIE)?.value : token;
  return (await readSessionToken(value))?.sub ?? null;
}

/** The ids of the projects this subject starred. */
export async function starredProjectIds(subject: string): Promise<Set<number>> {
  const rows = await db
    .select({ id: projectStars.projectId })
    .from(projectStars)
    .where(eq(projectStars.subject, subject));
  return new Set(rows.map((r) => r.id));
}

/** The slugs of the projects this subject starred. */
export async function starredSlugs(subject: string): Promise<string[]> {
  const rows = await db
    .select({ slug: projects.slug })
    .from(projectStars)
    .innerJoin(projects, eq(projects.id, projectStars.projectId))
    .where(eq(projectStars.subject, subject));
  return rows.map((r) => r.slug);
}

/** Whether this subject starred the project. */
export async function isProjectStarred(subject: string, projectId: number): Promise<boolean> {
  const rows = await db
    .select({ id: projectStars.projectId })
    .from(projectStars)
    .where(and(eq(projectStars.subject, subject), eq(projectStars.projectId, projectId)))
    .limit(1);
  return rows.length > 0;
}

/** Stars or unstars a project (by slug) for this subject; false when there's no such project. */
export async function setProjectStar(subject: string, slug: string, on: boolean): Promise<boolean> {
  const [project] = await db.select({ id: projects.id }).from(projects).where(eq(projects.slug, slug)).limit(1);
  if (!project) return false;
  if (on) await db.insert(projectStars).values({ subject, projectId: project.id }).onConflictDoNothing();
  else
    await db
      .delete(projectStars)
      .where(and(eq(projectStars.subject, subject), eq(projectStars.projectId, project.id)));
  return true;
}
