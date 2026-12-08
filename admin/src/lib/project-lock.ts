import "server-only";

import { and, eq, isNotNull } from "drizzle-orm";

import { db } from "@/db";
import { projects, tasks } from "@/db/schema";
import { listTerminals } from "@/lib/terminals";

import { lockingTicket, lockMessage } from "./project-lock-core";

/**
 * Where the project works one ticket at a time (projects.one_at_a_time, the Access tab), the reason `taskId` can't be
 * started now: another ticket in progress and still held (project-lock-core.ts). Null when it can, or the project
 * doesn't mind. The local-genie MCP's claim_task applies the same rule to agents claiming for themselves.
 */
export async function projectLockReason(projectId: number, taskId: number | null): Promise<string | null> {
  const [p] = await db.select({ slug: projects.slug, oneAtATime: projects.oneAtATime }).from(projects).where(eq(projects.id, projectId)).limit(1);
  if (!p?.oneAtATime) return null;
  const rows = await db
    .select({ id: tasks.id, title: tasks.title, status: tasks.status, assignee: tasks.assignee, claimedUntil: tasks.claimedUntil })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), eq(tasks.status, "in_progress"), isNotNull(tasks.assignee)));
  if (!rows.length) return null;
  const live = new Set((await listTerminals()).filter((t) => !t.dead).map((t) => t.name));
  const blocker = lockingTicket(rows, taskId, live);
  return blocker ? lockMessage(blocker, p.slug) : null;
}

export async function setOneAtATime(projectId: number, on: boolean): Promise<void> {
  await db.update(projects).set({ oneAtATime: on, updatedAt: new Date() }).where(eq(projects.id, projectId));
}
