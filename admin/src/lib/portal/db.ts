import "server-only";

import { createHash, randomBytes } from "node:crypto";

import { and, desc, eq, isNull } from "drizzle-orm";

import { db } from "@/db";
import { portalAudit, portalUsers, projects } from "@/db/schema";
import { clientIp } from "@/lib/admin-auth-log";
import { hasMailRoleColumns, revokeWithMailRole } from "@/lib/mail-requests/store";

import { BAD_TOKEN_LIMIT, bearerToken, type PortalAction, portalCan, PORTAL_LIMITS, type PortalRole, RateLimiter } from "./core";

const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");
const newToken = () => randomBytes(32).toString("base64url");

// One limiter per process, kept across dev hot-reloads.
const g = globalThis as unknown as { __portalLimiter?: RateLimiter };
const limiter = (g.__portalLimiter ??= new RateLimiter());

export type PortalSession = {
  user: { id: number; name: string; role: string };
  project: { id: number; slug: string; name: string | null; path: string };
  ip: string;
};

export class PortalError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Who a /api/portal request is from: the outside user its bearer token belongs to, with their project. Throws a
 * PortalError (401 no or wrong token, 403 not allowed, 429 too often) for the route to answer with. These routes are
 * let through the proxy without a session (proxy-rules.ts), so this is all that stands between the internet and the
 * project: no token, no answer, and an address that keeps guessing is turned away.
 */
export async function portalSession(req: Request, action: PortalAction): Promise<PortalSession> {
  const ip = clientIp(req);
  const token = bearerToken(req.headers.get("authorization"));
  const [row] = token
    ? await db
        .select({ user: portalUsers, project: projects })
        .from(portalUsers)
        .innerJoin(projects, eq(portalUsers.projectId, projects.id))
        .where(and(eq(portalUsers.tokenHash, hashOf(token)), isNull(portalUsers.revokedAt), eq(projects.archived, false)))
    : [];
  if (!row) {
    // An address that keeps failing is turned away for a while. Only its failures: a token that works is answered
    // whatever its neighbours sent (a stale tab on the same network, a guesser behind the same NAT), since a token
    // is 32 random bytes and the lookup costs one indexed read.
    if (limiter.full(`bad:${ip}`, BAD_TOKEN_LIMIT)) throw new PortalError(429, "Too many attempts. Try again in a few minutes.");
    limiter.take(`bad:${ip}`, BAD_TOKEN_LIMIT);
    throw new PortalError(401, "This invitation link doesn't work (anymore). Ask the project's owner for a new one.");
  }
  const session: PortalSession = {
    user: { id: row.user.id, name: row.user.name, role: row.user.role },
    project: { id: row.project.id, slug: row.project.slug, name: row.project.name, path: row.project.path },
    ip,
  };
  if (!portalCan(row.user.role, action)) throw new PortalError(403, "Your access to this project doesn't include that.");
  if (action !== "view" && !limiter.take(`${action}:${row.user.id}`, PORTAL_LIMITS[action])) {
    await audit(session, "limited", { detail: action });
    throw new PortalError(429, "That's a lot in a short time. Try again a little later.");
  }
  // seen: at most one write a minute
  if (!row.user.lastSeenAt || Date.now() - row.user.lastSeenAt.getTime() > 60_000) {
    await db.update(portalUsers).set({ lastSeenAt: new Date() }).where(eq(portalUsers.id, row.user.id));
  }
  return session;
}

/** Note what an outside user did. */
export async function audit(s: PortalSession, action: string, more: { taskId?: number; detail?: string } = {}) {
  await db.insert(portalAudit).values({ projectId: s.project.id, userId: s.user.id, action, taskId: more.taskId ?? null, detail: more.detail?.slice(0, 500) ?? null, ip: s.ip });
}

// --- the owner's side (the project's Access tab) ---

export async function listPortalUsers(projectId: number) {
  return db
    .select({
      id: portalUsers.id,
      name: portalUsers.name,
      email: portalUsers.email,
      role: portalUsers.role,
      createdBy: portalUsers.createdBy,
      createdAt: portalUsers.createdAt,
      lastSeenAt: portalUsers.lastSeenAt,
      revokedAt: portalUsers.revokedAt,
    })
    .from(portalUsers)
    .where(eq(portalUsers.projectId, projectId))
    .orderBy(desc(portalUsers.createdAt));
}

export async function listPortalAudit(projectId: number, limit = 100) {
  return db
    .select({ id: portalAudit.id, at: portalAudit.at, action: portalAudit.action, taskId: portalAudit.taskId, detail: portalAudit.detail, ip: portalAudit.ip, who: portalUsers.name })
    .from(portalAudit)
    .leftJoin(portalUsers, eq(portalAudit.userId, portalUsers.id))
    .where(eq(portalAudit.projectId, projectId))
    .orderBy(desc(portalAudit.at), desc(portalAudit.id))
    .limit(limit);
}

const ownerNote = (projectId: number, action: string, detail: string) => db.insert(portalAudit).values({ projectId, action, detail });

/** Invite someone: their row, and the token for their link (returned this once, never stored). */
export async function invitePortalUser(projectId: number, input: { name: string; email: string | null; role: PortalRole }, by: string) {
  const token = newToken();
  const [row] = await db
    .insert(portalUsers)
    .values({ projectId, name: input.name, email: input.email, role: input.role, tokenHash: hashOf(token), createdBy: by })
    .returning({ id: portalUsers.id });
  await ownerNote(projectId, "invited", `${input.name} (${input.role}) by ${by}`);
  return { id: row.id, token };
}

const own = (projectId: number, userId: number) => and(eq(portalUsers.id, userId), eq(portalUsers.projectId, projectId));

export async function setPortalRole(projectId: number, userId: number, role: PortalRole, by: string) {
  const [row] = await db.update(portalUsers).set({ role }).where(own(projectId, userId)).returning({ name: portalUsers.name });
  if (row) await ownerNote(projectId, "role", `${row.name} → ${role} by ${by}`);
  return !!row;
}

/**
 * End someone's access: their link stops working at once, and their right by email is cleared with it (else "New
 * link", which lifts the revoke, would quietly bring it back). Before migration 0040 there is no such right to clear.
 */
export async function revokePortalUser(projectId: number, userId: number, by: string) {
  let row: { name: string } | null | undefined;
  if (await hasMailRoleColumns(db)) {
    row = await revokeWithMailRole(db, projectId, userId);
  } else {
    [row] = await db
      .update(portalUsers)
      .set({ revokedAt: new Date() })
      .where(and(own(projectId, userId), isNull(portalUsers.revokedAt)))
      .returning({ name: portalUsers.name });
  }
  if (row) await ownerNote(projectId, "revoked", `${row.name} by ${by}`);
  return !!row;
}

/** A new link for someone (lost, or seen by the wrong eyes): the old one stops working, access comes back if revoked. */
export async function relinkPortalUser(projectId: number, userId: number, by: string) {
  const token = newToken();
  const [row] = await db
    .update(portalUsers)
    .set({ tokenHash: hashOf(token), revokedAt: null })
    .where(own(projectId, userId))
    .returning({ name: portalUsers.name });
  if (!row) return null;
  await ownerNote(projectId, "relinked", `${row.name} by ${by}`);
  return { token };
}
