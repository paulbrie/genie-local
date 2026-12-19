// The tickets of the projects a person starred, for the Chief of Staff page (the db handed in; the grouping, the stale
// rule and the counts are tickets-core.ts). Read only. Stars are per session subject (project_stars,
// lib/project-stars.ts): a person sees only the projects they starred themselves; every signed-in user of the admin sees
// every project, so starring is the only filter. Archived projects and done tickets are left out. A ticket's last
// activity is the later of tasks.updated_at (every change through the board or the MCP: status, fields, a claim, a
// release; not a reorder, not a lease renewed) and its last comment.
import { sql, type SQL } from "drizzle-orm";

import type { Db } from "./store";
import type { TicketLink, TicketRow } from "./tickets-core";

async function rows<T>(db: Db, q: SQL): Promise<T[]> {
  return ((await db.execute(q)) as unknown as { rows: T[] }).rows;
}

const date = (v: unknown): Date | null => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(String(v)));

/** A table not there yet (a database before 0044 or 0047): no links from it, rather than no tickets. */
const missing = (e: unknown) => {
  const code = (e as { code?: string; cause?: { code?: string } })?.code ?? (e as { cause?: { code?: string } })?.cause?.code;
  return code === "42P01" || code === "42703";
};

export type StarredTickets = { projects: { slug: string; name: string | null }[]; rows: TicketRow[]; links: TicketLink[] };

/** What the rail's starred projects need at each read of the chat: the stars, and their tickets in progress (who holds them, the lease). */
export type StarredLive = { projects: { slug: string; name: string | null }[]; inProgress: Pick<TicketRow, "projectSlug" | "assignee" | "claimedUntil">[] };

/** The person's starred projects (not archived) and their tickets in progress (500 at most): two small reads, no comments. */
export async function starredLive(db: Db, subject: string): Promise<StarredLive> {
  const projects = await rows<{ slug: string; name: string | null }>(
    db,
    sql`select p.slug, p.name from project_stars s join projects p on p.id = s.project_id
        where s.subject = ${subject} and not p.archived order by p.slug`,
  );
  if (!projects.length) return { projects, inProgress: [] };
  const list = await rows<{ slug: string; assignee: string | null; claimed_until: Date | null }>(
    db,
    sql`select p.slug, t.assignee, t.claimed_until
        from project_stars s join projects p on p.id = s.project_id and not p.archived
        join tasks t on t.project_id = p.id and t.status = 'in_progress'
        where s.subject = ${subject} order by p.slug, t.id limit 500`,
  );
  return { projects, inProgress: list.map((r) => ({ projectSlug: r.slug, assignee: r.assignee, claimedUntil: date(r.claimed_until) })) };
}

/** The person's starred projects, their tickets not done (500 at most), and the open threads and decisions on them. */
export async function starredTickets(db: Db, subject: string): Promise<StarredTickets> {
  const projects = await rows<{ slug: string; name: string | null }>(
    db,
    sql`select p.slug, p.name from project_stars s join projects p on p.id = s.project_id
        where s.subject = ${subject} and not p.archived order by p.slug`,
  );
  if (!projects.length) return { projects, rows: [], links: [] };
  const tickets = await rows<{
    id: number;
    slug: string;
    name: string | null;
    title: string;
    status: string;
    assignee: string | null;
    claimed_until: Date | null;
    position: number;
    created_at: Date;
    assigned_at: Date | null;
    active_at: Date | null;
  }>(
    db,
    sql`select t.id, p.slug, p.name, t.title, t.status, t.assignee, t.claimed_until, t.position, t.created_at, t.assigned_at,
               greatest(t.updated_at, c.last_at) as active_at
        from project_stars s join projects p on p.id = s.project_id and not p.archived
        join tasks t on t.project_id = p.id and t.status <> 'done'
        left join (select task_id, max(created_at) as last_at from task_comments group by task_id) c on c.task_id = t.id
        where s.subject = ${subject}
        order by p.slug, case when t.status = 'in_progress' then 0 else 1 end, t.position, t.id limit 500`,
  );
  const slugs = projects.map((p) => p.slug);
  const slugList = sql.join(
    slugs.map((s) => sql`${s}`),
    sql`, `,
  );
  const links: TicketLink[] = [];
  const add = async (kind: "thread" | "decision", q: SQL) => {
    try {
      for (const r of await rows<{ id: number; title: string; project: string; ticket: number; state?: string }>(db, q))
        links.push({ kind, id: r.id, title: r.title, projectSlug: r.project, ticket: r.ticket, ...(r.state ? { state: r.state } : {}) });
    } catch (e) {
      if (!missing(e)) throw e;
    }
  };
  await add("thread", sql`select id, title, project, ticket from chief_threads where closed_at is null and ticket is not null and project in (${slugList}) order by id`);
  await add("decision", sql`select id, title, project, ticket, state from chief_decisions where state in ('open', 'answered') and ticket is not null and project in (${slugList}) order by id`);
  return {
    projects,
    rows: tickets.map((r) => ({
      id: r.id,
      projectSlug: r.slug,
      projectName: r.name,
      title: r.title,
      status: r.status,
      assignee: r.assignee,
      claimedUntil: date(r.claimed_until),
      position: r.position,
      createdAt: date(r.created_at)!,
      assignedAt: date(r.assigned_at),
      activeAt: date(r.active_at),
    })),
    links,
  };
}
