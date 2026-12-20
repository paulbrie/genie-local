// The Chief of Staff page's project panel in the database (the db handed in; panel-api.ts composes, panel-core.ts
// decides what's shown): one project's row, its production address and apps, its tickets not done with their last
// activity, the open threads and decisions naming one of them, and the thread's own ticket when it isn't among them.
// Read only; the same reads as the tickets block (tickets.ts), for any project rather than the starred ones.
import { sql, type SQL } from "drizzle-orm";

import type { Db } from "./store";
import type { TicketLink, TicketRow } from "./tickets-core";

async function rows<T>(db: Db, q: SQL): Promise<T[]> {
  return ((await db.execute(q)) as unknown as { rows: T[] }).rows;
}

const date = (v: unknown): Date | null => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(String(v)));

/** A table or a column not there yet (a database before 0044 or 0047): no links from it, rather than no panel. */
const missing = (e: unknown) => {
  const code = (e as { code?: string; cause?: { code?: string } })?.code ?? (e as { cause?: { code?: string } })?.cause?.code;
  return code === "42P01" || code === "42703";
};

export type PanelProjectRow = { id: number; slug: string; name: string | null; path: string; archived: boolean; production: string | null; apps: { slug: string; port: number | null }[] };

export type PanelRows = {
  project: PanelProjectRow | null;
  rows: TicketRow[];
  links: TicketLink[];
  /** the ticket asked about (the thread's) when it isn't one of `rows`: done, or not this project's (null: none, or not found) */
  ticket: { id: number; title: string; status: string } | null;
};

/** One project by its folder name, archived or not, its tickets not done (500 at most) and what names them. */
export async function projectPanelRows(db: Db, slug: string, ticket: number | null = null): Promise<PanelRows> {
  const [p] = await rows<{ id: number; slug: string; name: string | null; path: string; archived: boolean; production: string | null }>(
    db,
    sql`select p.id, p.slug, p.name, p.path, p.archived, pp.url as production
        from projects p left join project_production pp on pp.project_id = p.id
        where p.slug = ${slug}`,
  );
  if (!p) return { project: null, rows: [], links: [], ticket: null };
  const [apps, tickets] = await Promise.all([
    rows<{ slug: string; port: number | null }>(db, sql`select slug, port from apps where project_id = ${p.id} order by slug`),
    rows<{
      id: number;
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
      sql`select t.id, t.title, t.status, t.assignee, t.claimed_until, t.position, t.created_at, t.assigned_at,
                 greatest(t.updated_at, c.last_at) as active_at
          from tasks t
          left join (select task_id, max(created_at) as last_at from task_comments group by task_id) c on c.task_id = t.id
          where t.project_id = ${p.id} and t.status <> 'done'
          order by case when t.status = 'in_progress' then 0 else 1 end, t.position, t.id limit 500`,
    ),
  ]);
  const links: TicketLink[] = [];
  const add = async (kind: "thread" | "decision", q: SQL) => {
    try {
      for (const r of await rows<{ id: number; title: string; project: string; ticket: number; state?: string }>(db, q))
        links.push({ kind, id: r.id, title: r.title, projectSlug: r.project, ticket: r.ticket, ...(r.state ? { state: r.state } : {}) });
    } catch (e) {
      if (!missing(e)) throw e;
    }
  };
  if (tickets.length) {
    await add("thread", sql`select id, title, project, ticket from chief_threads where closed_at is null and ticket is not null and project = ${slug} order by id`);
    await add("decision", sql`select id, title, project, ticket, state from chief_decisions where state in ('open', 'answered') and ticket is not null and project = ${slug} order by id`);
  }
  let own: PanelRows["ticket"] = null;
  if (ticket && !tickets.some((t) => t.id === ticket)) {
    const [t] = await rows<{ id: number; title: string; status: string; project_id: number }>(db, sql`select id, title, status, project_id from tasks where id = ${ticket}`);
    // (a ticket of another project is named as such, never shown as this one's)
    if (t) own = { id: t.id, title: t.title, status: t.project_id === p.id ? t.status : "elsewhere" };
  }
  return {
    project: { ...p, apps },
    rows: tickets.map((r) => ({
      id: r.id,
      projectSlug: p.slug,
      projectName: p.name,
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
    ticket: own,
  };
}
