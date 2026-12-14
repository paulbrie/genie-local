import "server-only";

import { and, eq, like, ne } from "drizzle-orm";

import { db } from "@/db";
import { tasks } from "@/db/schema";
import { addTask, getProjectIdBySlug } from "@/lib/data";

import { resultById } from "./index";
import { findingKey, findingTicket, markerKeys } from "./tickets-core";

/** A review's findings as tickets (tickets-core.ts): which have one open, and making them. */

export class TicketError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** The project's open tickets made from findings, by the finding's key. */
async function openTickets(projectId: number): Promise<Map<string, number>> {
  const rows = await db
    .select({ id: tasks.id, description: tasks.description })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), ne(tasks.status, "done"), like(tasks.description, "%(From Spiridush's review before push %")));
  const out = new Map<string, number>();
  for (const r of rows) for (const key of markerKeys(r.description)) if (!out.has(key)) out.set(key, r.id);
  return out;
}

async function load(slug: string, resultId: string) {
  const result = await resultById(resultId);
  if (!result || result.project !== slug) throw new TicketError("no such review", 404);
  const projectId = await getProjectIdBySlug(slug);
  if (projectId === null) throw new TicketError("no such project", 404);
  return { result, projectId };
}

/** Each finding's open ticket, by the finding's place in the review (none: no key). */
export async function findingTickets(slug: string, resultId: string): Promise<Record<number, number>> {
  const { result, projectId } = await load(slug, resultId);
  const open = await openTickets(projectId);
  const out: Record<number, number> = {};
  result.findings.forEach((f, i) => {
    const id = open.get(findingKey(f));
    if (id) out[i] = id;
  });
  return out;
}

/**
 * A ticket for each finding asked for (`which`: its place in the review, or all of them) that has none open: the one
 * open for the same finding (an earlier push's) stands. Answers every finding's ticket after, and how many were made.
 */
export async function ticketFindings(slug: string, resultId: string, which: number | "all"): Promise<{ tickets: Record<number, number>; created: number }> {
  const { result, projectId } = await load(slug, resultId);
  if (which !== "all" && !result.findings[which]) throw new TicketError("no such finding", 404);
  const open = await openTickets(projectId);
  const tickets: Record<number, number> = {};
  let created = 0;
  // (the last first: a new ticket goes to the top of Tasks, so they read there in the review's order)
  for (const [i, f] of [...result.findings.entries()].reverse()) {
    const key = findingKey(f);
    let id = open.get(key);
    if (!id && (which === "all" || which === i)) {
      const t = findingTicket(result, f);
      id = await addTask(projectId, t.title, t.description);
      open.set(key, id);
      created++;
    }
    if (id) tickets[i] = id;
  }
  return { tickets, created };
}
