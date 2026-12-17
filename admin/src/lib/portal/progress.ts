import "server-only";

import { and, count, desc, eq, gt, inArray, isNotNull, like, or } from "drizzle-orm";

import { db } from "@/db";
import { taskComments, tasks } from "@/db/schema";
import { stripAnsi } from "@/lib/slack/core";
import { captureTerminal, listTerminals } from "@/lib/terminals";

import { PORTAL_NOTE_LIKE } from "./core";
import { appendProgress, describeScreen, PROGRESS_AUTHOR, PROGRESS_DONE, PROGRESS_EVERY_MS, PROGRESS_GONE, progressEndsWith } from "./progress-core";

/**
 * Progress on the requests that came from the portal, for the people who filed them: every half minute, for each
 * such ticket being built, the admin reads the screen of the agent on it (its assignee's terminal) and keeps one
 * comment on the ticket up to date (author "progress"; progress-core.ts has the words and the lines). The portal
 * shows it as the request's progress; the owner sees it on the ticket as well. A ticket finished gets a last line.
 * Runs in the live admin only (instrumentation.ts), once per process.
 */

let timer: NodeJS.Timeout | null = null;
let running = false;

export function startPortalProgress(): void {
  if (timer) return;
  timer = setInterval(() => void tickPortalProgress(), PROGRESS_EVERY_MS);
  timer.unref();
}

/** One round: every portal ticket under way, and those finished in the last few minutes. Never two at once. */
export async function tickPortalProgress(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const recent = new Date(Date.now() - 10 * 60_000);
    const rows = await db
      .select({ id: tasks.id, status: tasks.status, assignee: tasks.assignee })
      .from(tasks)
      .where(and(like(tasks.description, PORTAL_NOTE_LIKE), or(and(eq(tasks.status, "in_progress"), isNotNull(tasks.assignee)), and(eq(tasks.status, "done"), gt(tasks.updatedAt, recent)))));
    if (!rows.length) return;
    const terminals = rows.some((r) => r.status !== "done") ? await listTerminals() : [];
    // An agent on more than one ticket (the Chief of Staff takes several) has a screen about all of them: the line
    // then says what state it's in, never what it's doing (that may be another ticket, another project).
    const holders = rows.filter((r) => r.status !== "done").map((r) => r.assignee!);
    const shared = new Set(
      holders.length
        ? (
            await db
              .select({ assignee: tasks.assignee, n: count() })
              .from(tasks)
              .where(and(eq(tasks.status, "in_progress"), inArray(tasks.assignee, holders)))
              .groupBy(tasks.assignee)
          )
            .filter((r) => r.n > 1)
            .map((r) => r.assignee)
        : [],
    );
    const now = new Date();
    for (const t of rows) {
      try {
        if (t.status === "done") {
          const note = await progressNote(t.id);
          if (note && !progressEndsWith(note.body, PROGRESS_DONE)) await db.update(taskComments).set({ body: appendProgress(note.body, PROGRESS_DONE, now) }).where(eq(taskComments.id, note.id));
          continue;
        }
        const term = terminals.find((x) => x.name === t.assignee && !x.dead);
        let line = PROGRESS_GONE;
        if (term) {
          const cap = await captureTerminal(term.name);
          line = describeScreen(shared.has(term.name) ? "" : stripAnsi(cap.content), cap.status) ?? "Working on it";
        }
        const note = await progressNote(t.id);
        if (note) await db.update(taskComments).set({ body: appendProgress(note.body, line, now) }).where(eq(taskComments.id, note.id));
        else await db.insert(taskComments).values({ taskId: t.id, author: PROGRESS_AUTHOR, body: appendProgress(null, line, now) });
      } catch (e) {
        console.warn(`[portal] progress on #${t.id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  } catch (e) {
    console.warn(`[portal] progress: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    running = false;
  }
}

/** The ticket's progress note (the latest, should there be two), or null. */
async function progressNote(taskId: number) {
  const [row] = await db
    .select({ id: taskComments.id, body: taskComments.body })
    .from(taskComments)
    .where(and(eq(taskComments.taskId, taskId), eq(taskComments.author, PROGRESS_AUTHOR)))
    .orderBy(desc(taskComments.id))
    .limit(1);
  return row ?? null;
}
