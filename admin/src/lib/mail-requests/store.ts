// Requests by email, the database (store.test.ts runs it on a throwaway Postgres): the settings row and its lease, the
// log, people's rights, the switch between only logging and acting. No "server-only" import and the db handed in, so
// the tests can give their own; the app's is in ./index.ts. The rights (`mail_role`), the switch (`act`,
// `act_from`) and the zone (`zone`) are read and written with SQL: schema.ts says why they aren't declared. Every function throws
// MailNotReady while migration 0040 hasn't run (a build live before its migration), which the pages show as "not
// ready" and the poller waits out; without 0041, the switch reads "only log" (`ready: false`) and the trial goes on.

import { and, desc, eq, inArray, isNotNull, lt, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import * as schema from "../../db/schema";
import { mailAudit, mailReplies, mailRequests, mailSettings, mailWork, portalAudit } from "../../db/schema";
import { ACT_OFF, type ActMode, type WorkPlan } from "./act-core";
import {
  DID_STATES,
  KEEP_DAYS,
  KEEP_STRANGERS_DAYS,
  MAIL_ROLE_LABELS,
  normalizeAddress,
  parseMailRole,
  PORTAL_MAIL_MAX,
  portalMailRight,
  adminMailRight,
  STRANGER_KINDS,
  type LogFilter,
  type MailRole,
  type Person,
  type ProjectRef,
} from "./core";
import { knownZone } from "./digest-core";

export type Db = NodePgDatabase<typeof schema>;
export type MailSettings = typeof mailSettings.$inferSelect;
export type NewMailRequest = typeof mailRequests.$inferInsert;

/** The lease a reader holds: renewed at every page, so one stuck past it is taken over. */
export const LEASE_MS = 90_000;

/** The migration hasn't run: the tables or the mail_role columns aren't there. */
export class MailNotReady extends Error {
  constructor() {
    super("Email requests aren't ready on this server: its database change (migration 0040) hasn't run yet.");
  }
}

/** Migration 0041 hasn't run: reading works as a trial, but nothing can be acted on yet. */
export class MailActNotReady extends Error {
  constructor() {
    super("Acting on mail isn't ready on this server: its database change (migration 0041) hasn't run yet.");
  }
}

/** Postgres's error code, through Drizzle's wrapping. */
export function pgCode(e: unknown): string | undefined {
  let x = e as { code?: unknown; cause?: unknown } | undefined;
  for (let i = 0; i < 4 && x; i++) {
    if (typeof x.code === "string" && /^[0-9A-Z]{5}$/.test(x.code)) return x.code;
    x = x.cause as typeof x;
  }
  return undefined;
}

/** undefined_table, undefined_column: a build live before its migration. */
export const isNotReady = (e: unknown) => ["42P01", "42703"].includes(pgCode(e) ?? "");

async function ready<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (isNotReady(e)) throw new MailNotReady();
    throw e;
  }
}

const rowsOf = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? []) as T[];

// ─── Settings and the lease ─────────────────────────────────────────────────

export async function readSettings(db: Db): Promise<MailSettings> {
  return ready(async () => {
    const [row] = await db.select().from(mailSettings).where(eq(mailSettings.id, 1));
    if (row) return row;
    // (the migration inserts it; a row deleted by hand comes back off)
    await db.insert(mailSettings).values({ id: 1 }).onConflictDoNothing();
    const [again] = await db.select().from(mailSettings).where(eq(mailSettings.id, 1));
    return again;
  });
}

/**
 * Take or renew the reader's lease, only while reading is on: one reader at a time across the admins sharing this
 * database (prod and dev). The database's clock, so two processes agree. Null when another holds it, or it's off.
 */
export async function claimLease(db: Db, holder: string): Promise<MailSettings | null> {
  return ready(async () => {
    const [row] = await db
      .update(mailSettings)
      .set({ leaseHolder: holder, leaseUntil: sql`now() + ${`${LEASE_MS} milliseconds`}::interval` })
      .where(and(eq(mailSettings.id, 1), eq(mailSettings.enabled, true), or(sql`${mailSettings.leaseUntil} is null`, lt(mailSettings.leaseUntil, sql`now()`), eq(mailSettings.leaseHolder, holder))))
      .returning();
    return row ?? null;
  });
}

const stillMine = (holder: string) => and(eq(mailSettings.id, 1), eq(mailSettings.enabled, true), eq(mailSettings.leaseHolder, holder));

/** Where reading starts, the first time after switching on (start_now's next): only if no other reader set it first. */
export async function startCursor(db: Db, holder: string, next: string, mailbox: string): Promise<boolean> {
  return ready(async () => {
    const rows = await db
      .update(mailSettings)
      .set({ cursor: next, address: mailbox, polledAt: sql`now()`, lastError: null, errorAt: null, leaseUntil: sql`now() + ${`${LEASE_MS} milliseconds`}::interval` })
      .where(and(stillMine(holder), sql`${mailSettings.cursor} is null`))
      .returning({ id: mailSettings.id });
    return rows.length > 0;
  });
}

/**
 * One page read: its rows and the cursor after it, in one transaction, and only if the cursor is still the one this
 * page was read from, reading is still on and the lease still this reader's (else nothing is written: another reader
 * moved on, or it was switched off). The rows are claimed by their manager id and a person's Message-ID: a page read
 * twice (a crash before this, a lease taken over) adds nothing twice.
 */
export async function savePage(
  db: Db,
  holder: string,
  page: { prev: string; next: string; mailbox: string; rows: NewMailRequest[]; strangersDropped: number; day: string; work?: { managerMessageId: string; plan: WorkPlan }[] },
): Promise<{ saved: boolean; inserted: number }> {
  return ready(() =>
    db.transaction(async (tx) => {
      const moved = await tx
        .update(mailSettings)
        .set({
          cursor: page.next,
          address: page.mailbox,
          polledAt: sql`now()`,
          lastError: null,
          errorAt: null,
          leaseUntil: sql`now() + ${`${LEASE_MS} milliseconds`}::interval`,
          ...(page.strangersDropped > 0
            ? {
                strangersDropped: sql`case when ${mailSettings.strangersDay} = ${page.day} then ${mailSettings.strangersDropped} + ${page.strangersDropped} else ${page.strangersDropped} end`,
                strangersDay: page.day,
              }
            : {}),
        })
        .where(and(stillMine(holder), eq(mailSettings.cursor, page.prev)))
        .returning({ id: mailSettings.id });
      if (!moved.length) return { saved: false, inserted: 0 };
      const inserted = page.rows.length ? await tx.insert(mailRequests).values(page.rows).onConflictDoNothing().returning({ id: mailRequests.id, managerMessageId: mailRequests.managerMessageId }) : [];
      // the work of the mail acted on, for the rows this page added (a page read twice adds none twice)
      const plans = new Map((page.work ?? []).map((w) => [w.managerMessageId, w.plan]));
      const work = inserted.flatMap((r) => {
        const p = plans.get(r.managerMessageId);
        return p ? [{ requestId: r.id, step: p.step, projectId: p.projectId, taskId: p.taskId, originalId: p.originalId, reason: p.reason }] : [];
      });
      if (work.length) await tx.insert(mailWork).values(work).onConflictDoNothing();
      return { saved: true, inserted: inserted.length };
    }),
  );
}

/** The reader's last failure, in words (kept until a read succeeds). */
export async function noteError(db: Db, holder: string, words: string): Promise<void> {
  await ready(() => db.update(mailSettings).set({ lastError: words.slice(0, 500), errorAt: sql`now()` }).where(stillMine(holder)));
}

/** Switch reading on, from `cursor` (start_now's next): older mail is never read in. */
export async function switchOn(db: Db, input: { cursor: string; mailbox: string; by: string }): Promise<void> {
  await ready(() =>
    db.transaction(async (tx) => {
      await tx
        .update(mailSettings)
        .set({ enabled: true, cursor: input.cursor, address: input.mailbox, enabledAt: sql`now()`, leaseHolder: null, leaseUntil: null, lastError: null, errorAt: null, polledAt: sql`now()`, changedBy: input.by, changedAt: sql`now()` })
        .where(eq(mailSettings.id, 1));
      await tx.insert(mailAudit).values({ by: input.by, action: "on", detail: `reading ${input.mailbox}` });
    }),
  );
}

/** Switch reading off: no more calls to the manager; switching on again starts from then, not from here. */
export async function switchOff(db: Db, by: string): Promise<void> {
  await ready(() =>
    db.transaction(async (tx) => {
      await tx.update(mailSettings).set({ enabled: false, cursor: null, leaseHolder: null, leaseUntil: null, changedBy: by, changedAt: sql`now()` }).where(eq(mailSettings.id, 1));
      await tx.insert(mailAudit).values({ by, action: "off", detail: null });
    }),
  );
}

/** The server's address, as the manager named it (looked up by the owner while off). */
export async function saveAddress(db: Db, mailbox: string, by: string): Promise<void> {
  await ready(() =>
    db.transaction(async (tx) => {
      await tx.update(mailSettings).set({ address: mailbox }).where(eq(mailSettings.id, 1));
      await tx.insert(mailAudit).values({ by, action: "address", detail: mailbox });
    }),
  );
}

/**
 * Only log, or create requests and answer (since when), and the time zone a question's days are counted in (null when
 * none is kept, or Intl doesn't know it: the server's then); "only log", not ready, before migration 0041.
 */
export async function readMode(db: Db): Promise<ActMode> {
  try {
    const [row] = rowsOf<{ act: boolean; act_from: Date | string | null; zone: string | null }>(await db.execute(sql`select act, act_from, zone from mail_settings where id = 1`));
    if (!row) return { ready: true, act: false, actFrom: null, zone: null };
    return { ready: true, act: row.act === true, actFrom: row.act_from ? new Date(row.act_from) : null, zone: knownZone(row.zone) };
  } catch (e) {
    if (pgCode(e) === "42703") return ACT_OFF;
    if (isNotReady(e)) throw new MailNotReady();
    throw e;
  }
}

/** What needs migration 0041: MailActNotReady without its columns, MailNotReady without the tables. */
async function actReady<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (pgCode(e) === "42703") throw new MailActNotReady();
    if (isNotReady(e)) throw new MailNotReady();
    throw e;
  }
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Keep `zone` for a question's days (one Intl knows), noted in Changes; `onlyIfNone` leaves one already kept. True when it changed. */
async function keepZone(tx: Tx, zone: string, by: string, onlyIfNone: boolean): Promise<boolean> {
  const z = knownZone(zone);
  if (!z) return false;
  const [row] = rowsOf<{ zone: string | null }>(await tx.execute(sql`select zone from mail_settings where id = 1 for update`));
  if (!row) return false;
  const was = knownZone(row.zone);
  if (was === z || (onlyIfNone && was)) return false;
  await tx.execute(sql`update mail_settings set zone = ${z}, changed_by = ${by}, changed_at = now() where id = 1`);
  await tx.insert(mailAudit).values({ by, action: "zone", detail: `${z}, was ${was ?? "none (this server's)"}` });
  return true;
}

/**
 * Choose between only logging and acting. Acting applies to mail received from now on (`act_from`): never to mail
 * already in the log. Switching to acting keeps `zone` (the admin's browser's) when none is kept yet. Noted in the
 * pane's Changes.
 */
export async function setActMode(db: Db, act: boolean, by: string, zone?: string | null): Promise<void> {
  await actReady(() =>
    db.transaction(async (tx) => {
      await tx.execute(sql`update mail_settings set act = ${act}, act_from = case when ${act} then now() else act_from end, changed_by = ${by}, changed_at = now() where id = 1`);
      await tx.insert(mailAudit).values({ by, action: "mode", detail: act ? "create requests and answer, for mail from now on" : "only log" });
      if (act && zone) await keepZone(tx, zone, by, true);
    }),
  );
}

/** Count a question's days in `zone` from now on (the pane's "Use this browser's time zone"). True when it changed. */
export async function setZone(db: Db, zone: string, by: string): Promise<boolean> {
  return actReady(() => db.transaction((tx) => keepZone(tx, zone, by, false)));
}

/** Strangers' rows after 30 days, the rest after 180. */
export async function purgeLog(db: Db): Promise<number> {
  return ready(async () => {
    const strangers = await db
      .delete(mailRequests)
      .where(and(inArray(mailRequests.kind, [...STRANGER_KINDS]), lt(mailRequests.receivedAt, sql`now() - ${`${KEEP_STRANGERS_DAYS} days`}::interval`)))
      .returning({ id: mailRequests.id });
    const rest = await db
      .delete(mailRequests)
      .where(and(notInArray(mailRequests.kind, [...STRANGER_KINDS]), lt(mailRequests.receivedAt, sql`now() - ${`${KEEP_DAYS} days`}::interval`)))
      .returning({ id: mailRequests.id });
    // the replies, kept as long as the rest (the limits count only the last day's); none before migration 0041
    await db.delete(mailReplies).where(lt(mailReplies.createdAt, sql`now() - ${`${KEEP_DAYS} days`}::interval`)).catch((e) => {
      if (!isNotReady(e)) throw e;
    });
    await db.update(mailSettings).set({ purgedAt: sql`now()` }).where(eq(mailSettings.id, 1));
    return strangers.length + rest.length;
  });
}

// ─── What deciding needs ────────────────────────────────────────────────────

/** Everyone the server knows by an address: portal people with one (on projects not archived) and admin users. */
export async function loadPeople(db: Db): Promise<Person[]> {
  return ready(async () => {
    const portal = rowsOf<{ id: number; project_id: number; name: string; email: string; role: string; mail_role: string | null; revoked: boolean }>(
      await db.execute(sql`
        select pu.id, pu.project_id, pu.name, lower(btrim(pu.email)) as email, pu.role, pu.mail_role, pu.revoked_at is not null as revoked
        from portal_users pu join projects p on p.id = pu.project_id
        where not p.archived and pu.email is not null and btrim(pu.email) <> ''`),
    );
    const admins = rowsOf<{ id: number; name: string; email: string; mail_role: string | null; enabled: boolean }>(
      await db.execute(sql`select id, name, email, mail_role, enabled from admin_users`),
    );
    return [
      ...portal.map((p): Person => ({ kind: "portal", id: p.id, projectId: p.project_id, name: p.name, email: p.email, role: p.role, mailRole: p.mail_role, revoked: p.revoked })),
      ...admins.map((a): Person => ({ kind: "admin", id: a.id, name: a.name, email: a.email.toLowerCase(), mailRole: a.mail_role, enabled: a.enabled })),
    ];
  });
}

export async function loadProjects(db: Db): Promise<ProjectRef[]> {
  return ready(() => db.select({ id: schema.projects.id, slug: schema.projects.slug, name: schema.projects.name }).from(schema.projects).where(eq(schema.projects.archived, false)));
}

/**
 * The tickets these threads already have: a request (not a trial's) made from an earlier mail of the thread, with the
 * project the ticket is on now (a reply may have moved it). A ticket deleted since is none.
 */
export async function threadTickets(db: Db, threadIds: string[]): Promise<Map<string, { taskId: number; projectId: number }>> {
  const out = new Map<string, { taskId: number; projectId: number }>();
  if (!threadIds.length) return out;
  const rows = await ready(() =>
    db
      .select({ threadId: mailRequests.threadId, taskId: schema.tasks.id, projectId: schema.tasks.projectId })
      .from(mailRequests)
      .innerJoin(schema.tasks, eq(schema.tasks.id, mailRequests.taskId))
      .where(and(inArray(mailRequests.threadId, threadIds), isNotNull(mailRequests.taskId), eq(mailRequests.trial, false)))
      .orderBy(desc(mailRequests.id)),
  );
  for (const r of rows) if (r.threadId && !out.has(r.threadId)) out.set(r.threadId, { taskId: r.taskId, projectId: r.projectId });
  return out;
}

/**
 * The questions we asked in these threads ("which project?") and still wait on, or that ended held for the owner (a
 * late answer still settles it): the mail asked about, its sender.
 */
export async function threadAsks(db: Db, threadIds: string[]): Promise<Map<string, { requestId: number; fromAddress: string }>> {
  const out = new Map<string, { requestId: number; fromAddress: string }>();
  if (!threadIds.length) return out;
  const rows = await ready(() =>
    db
      .select({ threadId: mailRequests.threadId, id: mailRequests.id, from: mailRequests.fromAddress })
      .from(mailRequests)
      .where(
        and(
          inArray(mailRequests.threadId, threadIds),
          or(eq(mailRequests.state, "asking"), and(eq(mailRequests.state, "held"), eq(mailRequests.reason, "unclear"))),
          eq(mailRequests.trial, false),
          eq(mailRequests.kind, "person"),
        ),
      )
      .orderBy(desc(mailRequests.id)),
  );
  for (const r of rows) if (r.threadId && r.from && !out.has(r.threadId)) out.set(r.threadId, { requestId: r.id, fromAddress: r.from });
  return out;
}

/**
 * What the limits count, from the log (a trial's "would" rows count too: that is what it would have done): per
 * address, requests in the last hour and day and comments in the last hour; the server's requests in the last hour;
 * strangers' rows today (UTC).
 */
/** What counts as a request against the limits: filed, and what acting does instead (sorting, asking, answering). */
const IS_REQUEST = sql`(${mailRequests.state} in ('filed', 'asking', 'answered', 'closed') or (${mailRequests.state} = 'working' and ${mailRequests.reason} in ('ticket', 'sort', 'answer')))`;

export async function recentCounts(db: Db, addresses: string[], now: Date) {
  return ready(async () => {
    const hour = new Date(now.getTime() - 3_600_000);
    const day = new Date(now.getTime() - 86_400_000);
    const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const per = new Map<string, { requestsHour: number; requestsDay: number; commentsHour: number }>();
    if (addresses.length) {
      const rows = await db
        .select({
          from: mailRequests.fromAddress,
          requestsHour: sql<number>`count(*) filter (where ${IS_REQUEST} and ${mailRequests.receivedAt} > ${hour})::int`,
          requestsDay: sql<number>`count(*) filter (where ${IS_REQUEST})::int`,
          commentsHour: sql<number>`count(*) filter (where (${mailRequests.state} in ('commented', 'moved', 'resolved') or (${mailRequests.state} = 'working' and ${mailRequests.reason} in ('comment', 'answer_to_ask'))) and ${mailRequests.receivedAt} > ${hour})::int`,
        })
        .from(mailRequests)
        .where(and(inArray(mailRequests.fromAddress, addresses), eq(mailRequests.kind, "person"), sql`${mailRequests.receivedAt} > ${day}`))
        .groupBy(mailRequests.fromAddress);
      for (const r of rows) if (r.from) per.set(r.from, { requestsHour: r.requestsHour, requestsDay: r.requestsDay, commentsHour: r.commentsHour });
    }
    // (a row received in the last hour was written in it or since: created_at bounds both counts)
    const since = new Date(Math.min(midnight.getTime(), hour.getTime()));
    const [server] = await db
      .select({
        hour: sql<number>`count(*) filter (where ${IS_REQUEST} and ${mailRequests.receivedAt} > ${hour})::int`,
        strangersToday: sql<number>`count(*) filter (where ${inArray(mailRequests.kind, [...STRANGER_KINDS])} and ${mailRequests.createdAt} >= ${midnight})::int`,
      })
      .from(mailRequests)
      .where(sql`${mailRequests.createdAt} >= ${since}`);
    return { per, serverHour: server?.hour ?? 0, strangersToday: server?.strangersToday ?? 0 };
  });
}

// ─── Rights ─────────────────────────────────────────────────────────────────

/** Whether the mail_role columns are there (the migration ran): revoking clears the right only then. */
export async function hasMailRoleColumns(db: Db): Promise<boolean> {
  const rows = rowsOf<{ n: number }>(
    await db.execute(sql`select count(*)::int as n from information_schema.columns where table_schema = current_schema() and column_name = 'mail_role' and table_name in ('portal_users', 'admin_users')`),
  );
  return (rows[0]?.n ?? 0) === 2;
}

/** End a portal person's access and clear their right by email, in one statement (portal/db.ts revokePortalUser). */
export async function revokeWithMailRole(db: Db, projectId: number, userId: number): Promise<{ name: string } | null> {
  const r = await db.execute(sql`update portal_users set revoked_at = now(), mail_role = null where id = ${userId} and project_id = ${projectId} and revoked_at is null returning name`);
  return rowsOf<{ name: string }>(r)[0] ?? null;
}

/** A project's people's rights by email, by their id; MailNotReady before the migration. */
export async function portalMailRoles(db: Db, projectId: number): Promise<Map<number, MailRole | null>> {
  return ready(async () => {
    const rows = rowsOf<{ id: number; mail_role: string | null }>(await db.execute(sql`select id, mail_role from portal_users where project_id = ${projectId}`));
    return new Map(rows.map((r) => [r.id, parseMailRole(r.mail_role)]));
  });
}

/** The admin users' rights by email, by their id. */
export async function adminMailRoles(db: Db): Promise<Map<number, MailRole | null>> {
  return ready(async () => {
    const rows = rowsOf<{ id: number; mail_role: string | null }>(await db.execute(sql`select id, mail_role from admin_users`));
    return new Map(rows.map((r) => [r.id, parseMailRole(r.mail_role)]));
  });
}

export type RightError = { error: string };

/**
 * Give or take a portal person's right by email. Giving one needs a valid address (stored lowercase, as their email)
 * that nobody else live on the project has, and at most PORTAL_MAIL_MAX ("Can ask and start work" is for admin users
 * only, for now). The project's people are locked meanwhile, so two saves can't both take one address. Noted in the
 * project's Activity and Settings → Email.
 */
export async function setPortalMailRole(
  db: Db,
  input: { projectId: number; userId: number; role: MailRole | null; email: string | null; by: string },
): Promise<{ ok: true; email: string | null } | RightError> {
  if (input.role !== null && input.role !== PORTAL_MAIL_MAX) return { error: "Starting work by email is for this server's users only, for now." };
  const email = input.email === null ? null : normalizeAddress(input.email);
  if (input.role !== null && !email) return { error: "That isn't an email address." };
  return ready(() =>
    db.transaction(async (tx) => {
      const people = rowsOf<{ id: number; name: string; email: string | null; revoked: boolean }>(
        await tx.execute(sql`select id, name, lower(btrim(email)) as email, revoked_at is not null as revoked from portal_users where project_id = ${input.projectId} order by id for update`),
      );
      const me = people.find((p) => p.id === input.userId);
      if (!me) return { error: "No such person on this project." };
      if (me.revoked && input.role !== null) return { error: `${me.name}'s access has ended: give them a new link first.` };
      if (input.role !== null && email) {
        const other = people.find((p) => p.id !== me.id && !p.revoked && p.email === email);
        if (other) return { error: `${other.name} on this project has that address too: one address, one person.` };
      }
      const keep = input.role === null ? me.email : email;
      await tx.execute(sql`update portal_users set mail_role = ${input.role}, email = ${input.role === null ? sql`email` : email} where id = ${me.id}`);
      const label = MAIL_ROLE_LABELS[input.role ?? "off"];
      await tx.insert(portalAudit).values({ projectId: input.projectId, action: "mail", detail: `${me.name} → ${label}${input.role && email ? ` (${email})` : ""} by ${input.by}` });
      const [project] = rowsOf<{ slug: string }>(await tx.execute(sql`select slug from projects where id = ${input.projectId}`));
      const where = project ? project.slug : `project #${input.projectId}`;
      await tx.insert(mailAudit).values({ by: input.by, action: "right", detail: `${me.name} (${keep ?? "no address"}) on ${where} → ${label}` });
      return { ok: true as const, email: keep };
    }),
  );
}

/** Give or take an admin user's right by email (their sign-in address; every project not archived). */
export async function setAdminMailRole(db: Db, input: { userId: number; role: MailRole | null; by: string }): Promise<{ ok: true } | RightError> {
  return ready(() =>
    db.transaction(async (tx) => {
      const [me] = rowsOf<{ id: number; name: string; email: string }>(await tx.execute(sql`select id, name, email from admin_users where id = ${input.userId} for update`));
      if (!me) return { error: "No such user." };
      if (input.role !== null && !normalizeAddress(me.email)) return { error: `${me.email} isn't an address mail can come from.` };
      await tx.execute(sql`update admin_users set mail_role = ${input.role} where id = ${me.id}`);
      await tx.insert(mailAudit).values({ by: input.by, action: "right", detail: `${me.name} (${me.email}), a user of this server → ${MAIL_ROLE_LABELS[input.role ?? "off"]}` });
      return { ok: true as const };
    }),
  );
}

export type RightRow = {
  kind: "portal" | "admin";
  id: number;
  name: string;
  email: string | null;
  projectId: number | null;
  project: string | null;
  set: MailRole;
  /** What it gives now: the lower of it and the portal role, none once disabled. */
  effective: MailRole | null;
  role: string | null;
};

/** Everyone with a right by email set, and what it gives them now. */
export async function listRights(db: Db): Promise<RightRow[]> {
  return ready(async () => {
    const portal = rowsOf<{ id: number; name: string; email: string | null; project_id: number; slug: string; archived: boolean; role: string; mail_role: string; revoked: boolean }>(
      await db.execute(sql`
        select pu.id, pu.name, pu.email, pu.project_id, p.slug, p.archived, pu.role, pu.mail_role, pu.revoked_at is not null as revoked
        from portal_users pu join projects p on p.id = pu.project_id
        where pu.mail_role is not null order by p.slug, pu.name`),
    );
    const admins = rowsOf<{ id: number; name: string; email: string; mail_role: string; enabled: boolean }>(
      await db.execute(sql`select id, name, email, mail_role, enabled from admin_users where mail_role is not null order by name`),
    );
    return [
      ...admins.map((a): RightRow => ({ kind: "admin", id: a.id, name: a.name, email: a.email, projectId: null, project: null, set: parseMailRole(a.mail_role)!, effective: adminMailRight({ mailRole: a.mail_role, enabled: a.enabled }), role: null })),
      ...portal.map((p): RightRow => ({
        kind: "portal",
        id: p.id,
        name: p.name,
        email: p.email,
        projectId: p.project_id,
        project: p.slug,
        set: parseMailRole(p.mail_role)!,
        effective: p.archived ? null : portalMailRight({ mailRole: p.mail_role, role: p.role, revoked: p.revoked }),
        role: p.role,
      })),
    ].filter((r) => r.set !== null);
  });
}

// ─── The log ────────────────────────────────────────────────────────────────

const FILTER_SQL: Record<LogFilter, SQL | undefined> = {
  all: undefined,
  did: inArray(mailRequests.state, [...DID_STATES]),
  refused: inArray(mailRequests.state, ["refused", "held"]),
  strangers: inArray(mailRequests.kind, [...STRANGER_KINDS]),
};

/** The log, newest first, with the names of the people and projects it is about. */
export async function listLog(db: Db, filter: LogFilter, limit = 100) {
  return ready(async () => {
    const rows = await db
      .select({
        id: mailRequests.id,
        receivedAt: mailRequests.receivedAt,
        kind: mailRequests.kind,
        state: mailRequests.state,
        reason: mailRequests.reason,
        trial: mailRequests.trial,
        fromAddress: mailRequests.fromAddress,
        subject: mailRequests.subject,
        text: mailRequests.text,
        verdict: mailRequests.verdict,
        details: mailRequests.details,
        taskId: mailRequests.taskId,
        project: schema.projects.slug,
        portalName: schema.portalUsers.name,
        adminName: schema.adminUsers.name,
      })
      .from(mailRequests)
      .leftJoin(schema.projects, eq(mailRequests.projectId, schema.projects.id))
      .leftJoin(schema.portalUsers, eq(mailRequests.portalUserId, schema.portalUsers.id))
      .leftJoin(schema.adminUsers, eq(mailRequests.adminUserId, schema.adminUsers.id))
      .where(FILTER_SQL[filter])
      .orderBy(desc(mailRequests.receivedAt), desc(mailRequests.id))
      .limit(limit);
    return rows;
  });
}

/** Today's counts for the pane: refused (and held), strangers, all (UTC day). */
export async function todayCounts(db: Db, now = new Date()) {
  return ready(async () => {
    const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const [r] = await db
      .select({
        all: sql<number>`count(*)::int`,
        refused: sql<number>`count(*) filter (where ${mailRequests.state} in ('refused', 'held'))::int`,
        strangers: sql<number>`count(*) filter (where ${inArray(mailRequests.kind, [...STRANGER_KINDS])})::int`,
        did: sql<number>`count(*) filter (where ${inArray(mailRequests.state, [...DID_STATES])})::int`,
      })
      .from(mailRequests)
      .where(sql`${mailRequests.receivedAt} >= ${midnight}`);
    return r ?? { all: 0, refused: 0, strangers: 0, did: 0 };
  });
}

/**
 * What acting did for these rows of the log: each one's work (its step, what's waiting, the last failure) and the
 * replies sent about it, newest last. Empty before migration 0041.
 */
export async function listActs(db: Db, requestIds: number[]) {
  const work = new Map<number, typeof mailWork.$inferSelect>();
  const replies = new Map<number, (typeof mailReplies.$inferSelect)[]>();
  if (!requestIds.length) return { work, replies };
  try {
    const [w, r] = await Promise.all([
      db.select().from(mailWork).where(inArray(mailWork.requestId, requestIds)),
      db.select().from(mailReplies).where(inArray(mailReplies.requestId, requestIds)).orderBy(mailReplies.id),
    ]);
    for (const x of w) work.set(x.requestId, x);
    for (const x of r) if (x.requestId !== null) replies.set(x.requestId, [...(replies.get(x.requestId) ?? []), x]);
  } catch (e) {
    if (!isNotReady(e)) throw e;
  }
  return { work, replies };
}

export async function listMailAudit(db: Db, limit = 20) {
  return ready(() => db.select().from(mailAudit).orderBy(desc(mailAudit.at), desc(mailAudit.id)).limit(limit));
}
