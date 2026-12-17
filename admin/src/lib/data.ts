import "server-only";

import { and, asc, desc, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  apps,
  notes,
  projectProduction,
  projects,
  taskAttachments,
  taskComments,
  tasks,
  type TaskStatus,
} from "@/db/schema";
import { delegationLine, type Effort, type Model } from "@/lib/delegate-options";
import type { RunSettings } from "@/lib/run-isolation";

export async function getProjectIdBySlug(slug: string): Promise<number | null> {
  const [row] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.slug, slug))
    .limit(1);
  return row?.id ?? null;
}

/**
 * Archive (soft-delete) or restore a project. Archiving removes it from the
 * dashboard without touching the files on disk — the scan skips archived slugs
 * so it won't reappear, but the DB row and history are kept so it can be
 * restored. See scanAndPersist() and the project detail page.
 */
export async function setProjectArchived(projectId: number, archived: boolean) {
  await db
    .update(projects)
    .set({ archived, updatedAt: new Date() })
    .where(eq(projects.id, projectId));
}

/** Slugs of every archived (hidden) project, for the scan to skip. */
export async function getArchivedSlugs(): Promise<Set<string>> {
  const rows = await db
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.archived, true));
  return new Set(rows.map((r) => r.slug));
}

/** A project's production details (its Production tab), or null when none are saved yet. */
export async function getProduction(projectId: number) {
  const [row] = await db.select().from(projectProduction).where(eq(projectProduction.projectId, projectId));
  return row ?? null;
}

export async function setProduction(projectId: number, url: string, notes: string) {
  await db
    .insert(projectProduction)
    .values({ projectId, url, notes, updatedAt: new Date() })
    .onConflictDoUpdate({ target: projectProduction.projectId, set: { url, notes, updatedAt: new Date() } });
}

export async function clearProduction(projectId: number) {
  await db.delete(projectProduction).where(eq(projectProduction.projectId, projectId));
}

export async function getNotes(projectId: number) {
  return db
    .select()
    .from(notes)
    .where(eq(notes.projectId, projectId))
    .orderBy(asc(notes.position), desc(notes.createdAt));
}

export async function getTasks(projectId: number) {
  return db
    .select()
    .from(tasks)
    .where(eq(tasks.projectId, projectId))
    .orderBy(asc(tasks.position), desc(tasks.createdAt));
}

export async function addNote(projectId: number, body: string) {
  const [row] = await db
    .select({ min: sql<number>`coalesce(min(${notes.position}), 0)` })
    .from(notes)
    .where(eq(notes.projectId, projectId));
  await db
    .insert(notes)
    .values({ projectId, body, position: Number(row?.min ?? 0) - 1 });
}

export async function updateNote(
  projectId: number,
  noteId: number,
  body: string,
) {
  await db
    .update(notes)
    .set({ body })
    .where(and(eq(notes.id, noteId), eq(notes.projectId, projectId)));
}

export async function deleteNote(projectId: number, noteId: number) {
  await db
    .delete(notes)
    .where(and(eq(notes.id, noteId), eq(notes.projectId, projectId)));
}

export async function reorderNotes(projectId: number, orderedIds: number[]) {
  const owned = await db
    .select({ id: notes.id })
    .from(notes)
    .where(and(eq(notes.projectId, projectId), inArray(notes.id, orderedIds)));
  const ownedSet = new Set(owned.map((r) => r.id));
  let position = 0;
  for (const id of orderedIds) {
    if (!ownedSet.has(id)) continue;
    await db
      .update(notes)
      .set({ position })
      .where(and(eq(notes.id, id), eq(notes.projectId, projectId)));
    position += 1;
  }
}

export async function addTask(
  projectId: number,
  title: string,
  description?: string | null,
) {
  // New tasks go to the top of the list (smallest position).
  const [row] = await db
    .select({ min: sql<number>`coalesce(min(${tasks.position}), 0)` })
    .from(tasks)
    .where(eq(tasks.projectId, projectId));
  const position = Number(row?.min ?? 0) - 1;
  const [created] = await db
    .insert(tasks)
    .values({ projectId, title, description, position })
    .returning({ id: tasks.id });
  return created.id;
}

/** True if the task exists and belongs to the project. */
export async function taskInProject(projectId: number, taskId: number) {
  const [task] = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)))
    .limit(1);
  return !!task;
}

/** Persist a manual ordering: `orderedIds` top→bottom become position 0..n. */
export async function reorderTasks(projectId: number, orderedIds: number[]) {
  // Only reorder ids that actually belong to this project.
  const owned = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), inArray(tasks.id, orderedIds)));
  const ownedSet = new Set(owned.map((r) => r.id));
  let position = 0;
  for (const id of orderedIds) {
    if (!ownedSet.has(id)) continue;
    await db
      .update(tasks)
      // Not an edit of the task: leave updatedAt alone (cards show it).
      .set({ position })
      .where(and(eq(tasks.id, id), eq(tasks.projectId, projectId)));
    position += 1;
  }
}

/** Set a task's status (the DB trigger keeps the legacy `done` flag in step). */
export async function setTaskStatus(
  projectId: number,
  taskId: number,
  status: TaskStatus,
) {
  // Only a real change counts as an update (a drop in the same column doesn't).
  await db
    .update(tasks)
    .set({ status, updatedAt: new Date() })
    .where(
      and(
        eq(tasks.id, taskId),
        eq(tasks.projectId, projectId),
        ne(tasks.status, status),
      ),
    );
}

/** A board drop: the task's new column plus the project's new order. */
export async function moveTask(
  projectId: number,
  taskId: number,
  status: TaskStatus,
  orderedIds: number[],
) {
  await setTaskStatus(projectId, taskId, status);
  await reorderTasks(projectId, orderedIds);
}

export async function updateTask(
  projectId: number,
  taskId: number,
  fields: {
    title: string;
    description: string | null;
    status: TaskStatus;
    commitSha: string | null;
  },
) {
  await db
    .update(tasks)
    .set({ ...fields, updatedAt: new Date() })
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)));
}

export async function deleteTask(projectId: number, taskId: number) {
  await db
    .delete(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)));
}

export async function getTask(projectId: number, taskId: number) {
  const [row] = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)))
    .limit(1);
  return row ?? null;
}

/**
 * Every ticket delegated to a terminal (any project), newest delegation first:
 * what each agent is on now (in progress) and what it had last.
 */
export async function delegatedTickets() {
  return db
    .select({
      id: tasks.id,
      title: tasks.title,
      status: tasks.status,
      assignee: tasks.assignee,
      assignedAt: tasks.assignedAt,
      project: projects.slug,
    })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(isNotNull(tasks.assignee))
    .orderBy(desc(tasks.assignedAt));
}

/**
 * A terminal renamed: its tickets, whatever their status, are the new name's (the card, the claim local-genie checks
 * by name, "last:"). Their threads stay as written ("Delegated to <the old name>"). How many moved.
 */
export async function renameAssignee(from: string, to: string): Promise<number> {
  const rows = await db.update(tasks).set({ assignee: to }).where(eq(tasks.assignee, from)).returning({ id: tasks.id });
  return rows.length;
}

/** Record the delegation on the task and leave a line in its thread (a former agent's claim goes with it). */
export async function assignTask(
  projectId: number,
  taskId: number,
  assignee: string,
  note: string | null,
  freshContext = false,
  { model = null, effort = null }: { model?: Model | null; effort?: Effort | null } = {},
) {
  await db
    .update(tasks)
    .set({ assignee, assignedAt: new Date(), claimedUntil: null, updatedAt: new Date() })
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)));
  await db.insert(taskComments).values({
    taskId,
    author: "user",
    body: delegationLine(assignee, { fresh: freshContext, model, effort, note }),
  });
}

/** Every comment on the project's tasks, oldest first (thread order). */
export async function getTaskComments(projectId: number) {
  return db
    .select({ comment: taskComments })
    .from(taskComments)
    .innerJoin(tasks, eq(taskComments.taskId, tasks.id))
    .where(eq(tasks.projectId, projectId))
    .orderBy(asc(taskComments.createdAt), asc(taskComments.id))
    .then((rows) => rows.map((r) => r.comment));
}

/** Comment on a task as the user; its id, or null if the task isn't in the project. */
export async function addTaskComment(
  projectId: number,
  taskId: number,
  body: string,
): Promise<number | null> {
  if (!(await taskInProject(projectId, taskId))) return null;
  const [row] = await db
    .insert(taskComments)
    .values({ taskId, author: "user", body })
    .returning({ id: taskComments.id });
  return row.id;
}

/** A comment of the task (body), or null. */
export async function getTaskComment(taskId: number, commentId: number) {
  const [row] = await db
    .select()
    .from(taskComments)
    .where(and(eq(taskComments.id, commentId), eq(taskComments.taskId, taskId)))
    .limit(1);
  return row ?? null;
}

/** How many files a comment came with. */
export async function commentFileCount(commentId: number): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(taskAttachments)
    .where(eq(taskAttachments.commentId, commentId));
  return row?.n ?? 0;
}

/** The files on disk of a comment (to remove them with it). */
export async function commentFilePaths(commentId: number): Promise<string[]> {
  const rows = await db
    .select({ path: taskAttachments.path })
    .from(taskAttachments)
    .where(eq(taskAttachments.commentId, commentId));
  return rows.map((r) => r.path);
}

/** Every attachment on the project's tasks, oldest first. */
export async function getTaskAttachments(projectId: number) {
  return db
    .select({ attachment: taskAttachments })
    .from(taskAttachments)
    .innerJoin(tasks, eq(taskAttachments.taskId, tasks.id))
    .where(eq(tasks.projectId, projectId))
    .orderBy(asc(taskAttachments.createdAt), asc(taskAttachments.id))
    .then((rows) => rows.map((r) => r.attachment));
}

export async function getTaskAttachment(id: number) {
  const [row] = await db
    .select()
    .from(taskAttachments)
    .where(eq(taskAttachments.id, id))
    .limit(1);
  return row ?? null;
}

export async function insertTaskAttachments(
  rows: (typeof taskAttachments.$inferInsert)[],
) {
  if (rows.length) await db.insert(taskAttachments).values(rows);
}

/** Delete an attachment row of the project; returns its file path, if any. */
export async function deleteTaskAttachment(
  projectId: number,
  attachmentId: number,
): Promise<string | null> {
  const owned = db
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.projectId, projectId));
  const [row] = await db
    .delete(taskAttachments)
    .where(
      and(
        eq(taskAttachments.id, attachmentId),
        inArray(taskAttachments.taskId, owned),
      ),
    )
    .returning({ path: taskAttachments.path });
  return row?.path ?? null;
}

/** Delete a comment of the project; true if it was there. Its files' rows go with it (cascade). */
export async function deleteTaskComment(projectId: number, commentId: number): Promise<boolean> {
  const owned = db
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.projectId, projectId));
  const rows = await db
    .delete(taskComments)
    .where(
      and(eq(taskComments.id, commentId), inArray(taskComments.taskId, owned)),
    )
    .returning({ id: taskComments.id });
  return rows.length > 0;
}

/** Resolve the info needed to start/stop an app: its dir, port, slugs, and how it runs. */
export async function getAppRunTarget(projectId: number, appId: number) {
  const [row] = await db
    .select({
      appSlug: apps.slug,
      path: apps.path,
      port: apps.port,
      projectSlug: projects.slug,
      isolation: apps.runIsolation,
      image: apps.runImage,
      memMaxMb: apps.runMemMaxMb,
      cpus: apps.runCpus,
      runCommand: apps.runCommand,
    })
    .from(apps)
    .innerJoin(projects, eq(apps.projectId, projects.id))
    .where(and(eq(apps.id, appId), eq(apps.projectId, projectId)))
    .limit(1);
  if (!row) return null;
  const { isolation, image, memMaxMb, cpus, ...target } = row;
  const run: RunSettings = { isolation: isolation === "docker" ? "docker" : "process", image, memMaxMb, cpus };
  return { ...target, run };
}

/** Set how an app's scripts run (taken at their next start). Scoped to the owning project. */
export async function updateAppRunSettings(projectId: number, appId: number, run: RunSettings) {
  await db
    .update(apps)
    .set({
      runIsolation: run.isolation,
      runImage: run.image,
      runMemMaxMb: run.memMaxMb,
      runCpus: run.cpus,
      updatedAt: new Date(),
    })
    .where(and(eq(apps.id, appId), eq(apps.projectId, projectId)));
}

/** Set (or clear, with null) the command an app with no package.json runs (app-command-core.ts). Scoped to the owning project. */
export async function updateAppRunCommand(projectId: number, appId: number, command: string | null) {
  await db
    .update(apps)
    .set({ runCommand: command, updatedAt: new Date() })
    .where(and(eq(apps.id, appId), eq(apps.projectId, projectId)));
}

/** Set (or clear, with null) an app's port. Scoped to the owning project. */
export async function updateAppPort(
  projectId: number,
  appId: number,
  port: number | null,
) {
  await db
    .update(apps)
    .set({ port, updatedAt: new Date() })
    .where(and(eq(apps.id, appId), eq(apps.projectId, projectId)));
}
