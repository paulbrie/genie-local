import "server-only";

import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";

import { db } from "@/db";
import { portalMessages, portalUsers } from "@/db/schema";

import { PORTAL_ROLE_LABELS, type PortalRole } from "./core";
import { PortalError, type PortalSession } from "./db";

/** The others on the project: everyone with access (not ended), with how many of their messages one hasn't read. */
export async function portalPeople(s: PortalSession) {
  const rows = await db
    .select({ id: portalUsers.id, name: portalUsers.name, role: portalUsers.role, lastSeenAt: portalUsers.lastSeenAt })
    .from(portalUsers)
    .where(and(eq(portalUsers.projectId, s.project.id), isNull(portalUsers.revokedAt)))
    .orderBy(asc(portalUsers.name));
  const unread = await db
    .select({ from: portalMessages.fromUserId, n: sql<number>`count(*)::int` })
    .from(portalMessages)
    .where(and(eq(portalMessages.toUserId, s.user.id), isNull(portalMessages.readAt)))
    .groupBy(portalMessages.fromUserId);
  const by = new Map(unread.map((u) => [u.from, u.n]));
  return rows
    .filter((r) => r.id !== s.user.id)
    .map((r) => ({ id: r.id, name: r.name, role: PORTAL_ROLE_LABELS[r.role as PortalRole] ?? r.role, lastSeenAt: r.lastSeenAt, unread: by.get(r.id) ?? 0 }));
}

/** Someone on the project one may write to, or 404. */
async function person(s: PortalSession, id: number) {
  const [row] = await db
    .select({ id: portalUsers.id, name: portalUsers.name })
    .from(portalUsers)
    .where(and(eq(portalUsers.id, id), eq(portalUsers.projectId, s.project.id), isNull(portalUsers.revokedAt)))
    .limit(1);
  if (!row || row.id === s.user.id) throw new PortalError(404, "No such person on this project.");
  return row;
}

/** The conversation with someone, oldest first; what they wrote is marked read. */
export async function portalThread(s: PortalSession, withId: number) {
  const other = await person(s, withId);
  const rows = await db
    .select()
    .from(portalMessages)
    .where(
      and(
        eq(portalMessages.projectId, s.project.id),
        or(and(eq(portalMessages.fromUserId, s.user.id), eq(portalMessages.toUserId, other.id)), and(eq(portalMessages.fromUserId, other.id), eq(portalMessages.toUserId, s.user.id))),
      ),
    )
    .orderBy(desc(portalMessages.createdAt), desc(portalMessages.id))
    .limit(200);
  const unread = rows.filter((m) => m.toUserId === s.user.id && !m.readAt).map((m) => m.id);
  if (unread.length) await db.update(portalMessages).set({ readAt: new Date() }).where(inArray(portalMessages.id, unread));
  return {
    with: { id: other.id, name: other.name },
    messages: rows.reverse().map((m) => ({ id: m.id, mine: m.fromUserId === s.user.id, body: m.body, at: m.createdAt })),
  };
}

export async function sendPortalMessage(s: PortalSession, toId: number, body: string) {
  const other = await person(s, toId);
  const [row] = await db.insert(portalMessages).values({ projectId: s.project.id, fromUserId: s.user.id, toUserId: other.id, body }).returning({ id: portalMessages.id });
  return { id: row.id, to: other };
}
