import "server-only";

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { and, asc, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { NextResponse } from "next/server";

import { db } from "@/db";
import { taskAttachments, taskComments, tasks } from "@/db/schema";
import { hasOwnRepo } from "@/lib/own-repo";

import { authorLabel, filedBy, filedByLike, isDelegationNote, plainStatus, portalAuthor, withoutPortalNote } from "./core";
import { PortalError, type PortalSession } from "./db";
import { discoveryOf } from "./discovery";
import { plainStatusWithPlan } from "./discovery-core";
import { isProgressNote } from "./progress-core";

const run = promisify(execFile);
const noStore = { "Cache-Control": "no-store" };

/** Run a /api/portal handler: its JSON, or the PortalError it threw as `{ error }` with its status. */
export async function portalRoute(fn: () => Promise<unknown>): Promise<NextResponse> {
  try {
    const out = await fn();
    return out instanceof NextResponse ? out : NextResponse.json(out, { headers: noStore });
  } catch (e) {
    if (e instanceof PortalError) return NextResponse.json({ error: e.message }, { status: e.status, headers: noStore });
    console.error("[portal]", e);
    return NextResponse.json({ error: "Something went wrong on our side. Try again in a moment." }, { status: 500, headers: noStore });
  }
}

/** Shown as thumbnails; anything else is a name and a size (no SVG: it would run on the admin's origin). */
export const isImage = (mime: string) => /^image\/(png|jpeg|gif|webp)$/.test(mime);

/** The ticket's id from the route, or 404. */
export function ticketId(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw new PortalError(404, "No such request.");
  return id;
}

export const TICKETS_PER_PAGE = 20;

/**
 * A page of the project's tickets as an outside user sees them, newest activity first (a comment is activity too),
 * and how many there are; with `q`, those whose title or text has it (case doesn't matter).
 */
export async function portalTickets(s: PortalSession, opts: { q?: string; page?: number } = {}) {
  const page = Math.max(1, Math.floor(opts.page ?? 1));
  const q = (opts.q ?? "").trim().slice(0, 200);
  // (`%` and `_` in the search are letters, not wildcards)
  const needle = q ? `%${q.replace(/[\\%_]/g, "\\$&")}%` : null;
  const where = needle ? and(eq(tasks.projectId, s.project.id), or(ilike(tasks.title, needle), ilike(tasks.description, needle))) : eq(tasks.projectId, s.project.id);
  // Spelled out: in a field of a one-table select, drizzle renders `${tasks.id}` as a bare "id", which inside the
  // subquery is the comment's own id (every ticket then had one comment, and never a latest one).
  // (less the admin's delegation notes, which stay on this side: isDelegationNote; and the progress note, shown
  // apart from the messages: isProgressNote)
  const theirComments = `task_comments c where c.task_id = "tasks"."id" and not (c.author = 'user' and c.body like 'Delegated to %') and c.author <> 'progress'`;
  const activity = sql<string>`greatest("tasks"."updated_at", coalesce((select max(c.created_at) from ${sql.raw(theirComments)}), "tasks"."updated_at"))`;
  const [rows, [{ total }]] = await Promise.all([
    db
      .select({
        id: tasks.id,
        title: tasks.title,
        status: tasks.status,
        assignee: tasks.assignee,
        // (the planning conversation's stage, src/lib/portal/discovery.ts: "Being planned", "Awaiting approval")
        stage: sql<string | null>`(select d.stage from task_discovery d where d.task_id = "tasks"."id")`,
        // (its questions waiting for the person's answers)
        asks: sql<boolean>`coalesce((select jsonb_array_length(d.pending) > 0 from task_discovery d where d.task_id = "tasks"."id" and d.stage = 'asking'), false)`,
        createdAt: tasks.createdAt,
        updatedAt: activity,
        comments: sql<number>`(select count(*)::int from ${sql.raw(theirComments)})`,
        // (filed by this person, from the portal: theirs to delete)
        mine: sql<boolean>`coalesce("tasks"."description" like ${filedByLike(s.user.name)}, false)`,
      })
      .from(tasks)
      .where(where)
      .orderBy(desc(activity), desc(tasks.id))
      .limit(TICKETS_PER_PAGE)
      .offset((page - 1) * TICKETS_PER_PAGE),
    db.select({ total: sql<number>`count(*)::int` }).from(tasks).where(where),
  ]);
  return {
    tickets: rows.map((t) => ({ id: t.id, title: t.title, status: plainStatusWithPlan(plainStatus(t), t.stage), comments: t.comments, mine: t.mine, asks: t.asks, createdAt: t.createdAt, updatedAt: new Date(t.updatedAt) })),
    total,
    page,
    perPage: TICKETS_PER_PAGE,
    q,
  };
}

/** The ticket's row if it is in the session's project, or 404. */
export async function portalTask(s: PortalSession, id: number) {
  const [row] = await db.select().from(tasks).where(and(eq(tasks.id, id), eq(tasks.projectId, s.project.id))).limit(1);
  if (!row) throw new PortalError(404, "No such request.");
  return row;
}

/** One ticket with its thread and files, and its planning (the questions waiting, whether Claude is on a turn). */
export async function portalTicket(s: PortalSession, id: number) {
  const task = await portalTask(s, id);
  const [comments, files, planning] = await Promise.all([
    db.select().from(taskComments).where(eq(taskComments.taskId, id)).orderBy(asc(taskComments.createdAt), asc(taskComments.id)),
    db.select().from(taskAttachments).where(eq(taskAttachments.taskId, id)).orderBy(asc(taskAttachments.id)),
    discoveryOf(id),
  ]);
  const me = portalAuthor(s.user.name);
  const file = (f: (typeof files)[number]) => ({ id: f.id, name: f.name, size: f.size, image: isImage(f.mime) });
  return {
    id: task.id,
    title: task.title,
    description: withoutPortalNote(task.description),
    status: plainStatusWithPlan(plainStatus(task), planning?.stage),
    mine: filedBy(task.description, s.user.name),
    // (the row's words are the thread's comments; here what the page draws: the open questions as buttons, the wait)
    planning: planning ? { stage: planning.stage, round: planning.round, pending: planning.pending, busy: planning.busy, failed: !!planning.lastError && !planning.busy } : null,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    files: files.filter((f) => f.commentId == null).map(file),
    comments: comments.filter((c) => !isDelegationNote(c)).map((c) => ({
      id: c.id,
      who: c.author === me ? "You" : authorLabel(c.author, "The team"),
      mine: c.author === me,
      // (the progress note, progress-core.ts: the page draws its lines as the request's progress)
      progress: isProgressNote(c),
      body: c.body,
      at: c.createdAt,
      files: files.filter((f) => f.commentId === c.id).map(file),
    })),
  };
}

/** What the chat is told about the project: its README, its tickets with their latest comment, its recent commits. */
export async function chatMaterial(s: PortalSession) {
  const rows = await db
    .select({ id: tasks.id, title: tasks.title, status: tasks.status, assignee: tasks.assignee, description: tasks.description })
    .from(tasks)
    .where(eq(tasks.projectId, s.project.id))
    .orderBy(desc(tasks.updatedAt))
    .limit(80);
  const ids = rows.map((r) => r.id);
  const last = new Map<number, string>();
  if (ids.length) {
    const cs = await db
      .select({ taskId: taskComments.taskId, author: taskComments.author, body: taskComments.body })
      .from(taskComments)
      .where(inArray(taskComments.taskId, ids))
      .orderBy(asc(taskComments.createdAt), asc(taskComments.id));
    for (const c of cs) if (!isDelegationNote({ author: c.author, body: c.body }) && !isProgressNote(c)) last.set(c.taskId, c.body);
  }
  let readme = "";
  for (const name of ["README.md", "README.MD", "readme.md"]) {
    try {
      readme = await readFile(path.join(s.project.path, name), "utf8");
      break;
    } catch {
      /* the next spelling */
    }
  }
  let commits: string[] = [];
  // Only from the project's own repository: in a folder with none, git finds /opt/project's around it, whose commits
  // are no business of the portal's people.
  if (await hasOwnRepo(s.project.path)) {
    try {
      const { stdout } = await run("git", ["-C", s.project.path, "log", "-30", "--pretty=%s"], { timeout: 5000, maxBuffer: 1 << 20 });
      commits = stdout.split("\n").filter(Boolean);
    } catch {
      /* no commits yet */
    }
  }
  return {
    readme,
    commits,
    tickets: rows.map((t) => ({ id: t.id, title: t.title, status: plainStatus(t), description: t.description, lastComment: last.get(t.id) ?? null })),
  };
}
