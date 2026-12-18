// The Chief of Staff page's "Tickets of starred projects" (pure, client-safe, tested): the tickets not done of the
// projects the person signed in starred (project_stars, per session subject), grouped by project. In progress first
// (there's no "in review" status in this admin: open, in_progress, done), then the first open ones by the board's order.

export type TicketRow = {
  id: number;
  projectSlug: string;
  projectName: string | null;
  title: string;
  status: string;
  assignee: string | null;
  /** an agent's claim on it runs until then */
  claimedUntil: Date | null;
  position: number;
  createdAt: Date;
  assignedAt: Date | null;
};

/** A thread or a decision about a ticket (by its project and number). */
export type TicketLink = { projectSlug: string; ticket: number; kind: "thread" | "decision"; id: number; title: string };

export type TicketView = {
  id: number;
  title: string;
  status: "open" | "in_progress";
  /** who holds it: the terminal it was given to; null nobody */
  holder: string | null;
  /** an agent's claim is live */
  claimed: boolean;
  /** since it was given (in progress) or made */
  since: string;
  links: { kind: "thread" | "decision"; id: number; title: string }[];
};

export type TicketProject = { slug: string; name: string; inProgress: TicketView[]; open: TicketView[]; moreOpen: number };

/** How many open tickets show per project before "+N more". */
export const OPEN_SHOWN = 3;

export function groupTickets(rows: TicketRow[], links: TicketLink[], now: Date | number = Date.now(), openShown = OPEN_SHOWN): TicketProject[] {
  const t = typeof now === "number" ? now : now.getTime();
  const out = new Map<string, TicketProject>();
  const view = (r: TicketRow): TicketView => ({
    id: r.id,
    title: r.title,
    status: r.status === "in_progress" ? "in_progress" : "open",
    holder: r.assignee,
    claimed: !!r.claimedUntil && r.claimedUntil.getTime() > t,
    since: (r.status === "in_progress" && r.assignedAt ? r.assignedAt : r.createdAt).toISOString(),
    links: links.filter((l) => l.projectSlug === r.projectSlug && l.ticket === r.id).map((l) => ({ kind: l.kind, id: l.id, title: l.title })),
  });
  const sorted = [...rows].filter((r) => r.status !== "done").sort((a, b) => a.projectSlug.localeCompare(b.projectSlug) || a.position - b.position || a.id - b.id);
  for (const r of sorted) {
    let p = out.get(r.projectSlug);
    if (!p) {
      p = { slug: r.projectSlug, name: r.projectName || r.projectSlug, inProgress: [], open: [], moreOpen: 0 };
      out.set(r.projectSlug, p);
    }
    if (r.status === "in_progress") p.inProgress.push(view(r));
    else if (p.open.length < openShown) p.open.push(view(r));
    else p.moreOpen++;
  }
  // the projects with work in progress first, then by name
  return [...out.values()].sort((a, b) => Number(!a.inProgress.length) - Number(!b.inProgress.length) || a.name.localeCompare(b.name));
}
