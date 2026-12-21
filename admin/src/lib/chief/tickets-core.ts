// The Chief of Staff page's "Tickets of starred projects" (pure, client-safe, tested): the tickets not done of the
// projects the person signed in starred (project_stars, per session subject), grouped by project. In progress first
// (there's no "in review" status in this admin: open, in_progress, done), then the first open ones by the board's order.
// Which tickets are stale, their compact ages, each project's counts and the projects with nothing open are decided
// here too, so the rail only draws them (chief-extras.tsx TicketsBlock).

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
  /** its last activity: the later of its last change (tasks.updated_at) and its last comment; unknown: since it was given or made */
  activeAt?: Date | null;
};

/** A thread or a decision about a ticket (by its project and number); a decision's state (open, answered) when known. */
export type TicketLink = { projectSlug: string; ticket: number; kind: "thread" | "decision"; id: number; title: string; state?: string | null };

/**
 * Whether its holder still holds it, as the local-genie MCP's claims.mjs decides (claimState): "live" (their admin
 * terminal is open, or their lease hasn't run out), "lapsed" (neither: the terminal is gone and the lease ran out),
 * "none" (nobody holds it), "unknown" (no lease running and the terminals couldn't be read).
 */
export type ClaimState = "live" | "lapsed" | "none" | "unknown";

export type TicketView = {
  id: number;
  title: string;
  status: "open" | "in_progress";
  /** who holds it: the terminal it was given to; null nobody */
  holder: string | null;
  /** an agent's lease on it runs (claimed_until); see `claim` for the holder's terminal too */
  claimed: boolean;
  /** since it was given (in progress) or made */
  since: string;
  links: { kind: "thread" | "decision"; id: number; title: string; open?: boolean }[];
  /** its holder's claim now (`claimOf`) */
  claim: ClaimState;
  /** its holder is the Chief of Staff's terminal */
  chief: boolean;
  /** its last activity (`TicketRow.activeAt`, else `since`) */
  activeAt: string;
  /** in progress with nothing done on it for STALE_DAYS and nobody holding it (`isStale`) */
  stale: boolean;
};

/** Its counts: tickets in progress, to do (shown or not), stale. */
export type TicketCounts = { inProgress: number; open: number; stale: number };

export type TicketProject = { slug: string; name: string; inProgress: TicketView[]; open: TicketView[]; moreOpen: number; counts: TicketCounts };

/** How many open tickets show per project before "+N more". */
export const OPEN_SHOWN = 3;

/** A ticket in progress is stale after this many days without activity, when nobody holds it any more. */
export const STALE_DAYS = 7;
const DAY_MS = 24 * 60 * 60_000;

const ms = (v: Date | number | string) => (typeof v === "number" ? v : typeof v === "string" ? new Date(v).getTime() : v.getTime());

/**
 * A holder's claim, as claims.mjs' claimState reads it: a lease running (`claimedUntil`) holds it whatever the
 * terminals say; else their terminal open (`live`: the admin's terminals' names) does. `live` null (they couldn't be
 * read): "unknown", never "lapsed".
 */
export function claimOf(r: { assignee: string | null; claimedUntil: Date | null }, live: ReadonlySet<string> | null, now: Date | number): ClaimState {
  if (!r.assignee) return "none";
  if (r.claimedUntil && r.claimedUntil.getTime() > ms(now)) return "live";
  if (!live) return "unknown";
  return live.has(r.assignee) ? "live" : "lapsed";
}

/**
 * Stale: in progress, nothing done on it for STALE_DAYS or more (its last change or comment), and nobody holds it any
 * more (its holder's terminal gone and its lease run out, or no holder at all). A claim that can't be told ("unknown")
 * is never stale; neither is a ticket to do, however old.
 */
export function isStale(t: { status: string; claim: ClaimState; activeAt: Date | number | string }, now: Date | number): boolean {
  return t.status === "in_progress" && (t.claim === "lapsed" || t.claim === "none") && ms(now) - ms(t.activeAt) >= STALE_DAYS * DAY_MS;
}

/** A compact age for the rail: "now", "45m", "2h", "3d", "12d", "1y" (rounded down). */
export function compactAge(from: Date | number | string, now: Date | number | string): string {
  const m = Math.floor(Math.max(0, ms(now) - ms(from)) / 60_000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  return d < 365 ? `${d}d` : `${Math.floor(d / 365)}y`;
}

/** The same age in words, for a screen reader and the tooltip: "less than a minute", "45 min", "2 h 10", "3 days". */
export function ageWords(from: Date | number | string, now: Date | number | string): string {
  const m = Math.floor(Math.max(0, ms(now) - ms(from)) / 60_000);
  if (m < 1) return "less than a minute";
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h} h ${m % 60}` : `${h} h`;
  const d = Math.floor(h / 24);
  return `${d} days`;
}

/**
 * What the row says to a screen reader after its title, and its tooltip under the title: ", in progress, held by
 * spiri-14, for 3 days", ", to do, made 12 days ago", ", in progress, held by genie-92, for 50 days, last activity 9
 * days ago, stale: no live claim".
 */
export function ticketWords(t: TicketView, now: Date | number | string, chiefTitle = "Chief of Staff"): string {
  const ip = t.status === "in_progress";
  const parts = [ip ? "in progress" : "to do"];
  if (t.holder) parts.push(`held by ${t.chief ? `the ${chiefTitle}` : t.holder}`);
  parts.push(ip ? `for ${ageWords(t.since, now)}` : `made ${ageWords(t.since, now)} ago`);
  if (ip && t.activeAt !== t.since) parts.push(`last activity ${ageWords(t.activeAt, now)} ago`);
  const warn = ip && t.holder && t.claim === "lapsed" ? "no live claim" : ip && !t.holder ? "nobody on it" : null;
  if (t.stale) parts.push(`stale: ${warn ?? "no live claim"}`);
  else if (warn) parts.push(warn);
  return `, ${parts.join(", ")}`;
}

/** The context the grouping reads besides the rows. */
export type GroupContext = {
  /** open tickets shown per project */
  openShown?: number;
  /** the admin's terminals open now, by name; null when they couldn't be read */
  live?: ReadonlySet<string> | null;
  /** the Chief of Staff's terminal, by name */
  chief?: string | null;
  /** every project the person starred, so one with nothing open is still listed (at the end) */
  starred?: readonly { slug: string; name: string | null }[];
};

/**
 * The rows grouped by project: in progress first, then the first `openShown` to do by the board's order and how many
 * more; done left out. Projects with the most in progress first, then by name; the starred ones with nothing open
 * after them, by name.
 */
export function groupTickets(rows: TicketRow[], links: TicketLink[], now: Date | number = Date.now(), ctx: GroupContext = {}): TicketProject[] {
  const t = ms(now);
  const openShown = ctx.openShown ?? OPEN_SHOWN;
  const live = ctx.live ?? null;
  const out = new Map<string, TicketProject>();
  const view = (r: TicketRow): TicketView => {
    const since = (r.status === "in_progress" && r.assignedAt ? r.assignedAt : r.createdAt).toISOString();
    const activeAt = r.activeAt ? r.activeAt.toISOString() : since;
    const status = r.status === "in_progress" ? "in_progress" : "open";
    const claim = claimOf(r, live, t);
    return {
      id: r.id,
      title: r.title,
      status,
      holder: r.assignee,
      claimed: !!r.claimedUntil && r.claimedUntil.getTime() > t,
      since,
      links: links
        .filter((l) => l.projectSlug === r.projectSlug && l.ticket === r.id)
        .map((l) => (l.kind === "decision" ? { kind: l.kind, id: l.id, title: l.title, open: l.state === "open" } : { kind: l.kind, id: l.id, title: l.title })),
      claim,
      chief: !!r.assignee && !!ctx.chief && r.assignee === ctx.chief,
      activeAt,
      stale: isStale({ status, claim, activeAt }, t),
    };
  };
  const sorted = [...rows].filter((r) => r.status !== "done").sort((a, b) => a.projectSlug.localeCompare(b.projectSlug) || a.position - b.position || a.id - b.id);
  for (const r of sorted) {
    let p = out.get(r.projectSlug);
    if (!p) {
      p = { slug: r.projectSlug, name: r.projectName || r.projectSlug, inProgress: [], open: [], moreOpen: 0, counts: { inProgress: 0, open: 0, stale: 0 } };
      out.set(r.projectSlug, p);
    }
    if (r.status === "in_progress") {
      const v = view(r);
      p.inProgress.push(v);
      p.counts.inProgress++;
      if (v.stale) p.counts.stale++;
    } else {
      p.counts.open++;
      if (p.open.length < openShown) p.open.push(view(r));
      else p.moreOpen++;
    }
  }
  const busy = [...out.values()].sort((a, b) => b.inProgress.length - a.inProgress.length || a.name.localeCompare(b.name));
  const empty = (ctx.starred ?? [])
    .filter((s) => !out.has(s.slug))
    .map((s): TicketProject => ({ slug: s.slug, name: s.name || s.slug, inProgress: [], open: [], moreOpen: 0, counts: { inProgress: 0, open: 0, stale: 0 } }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return [...busy, ...empty];
}

/** Whether a project has nothing open (no ticket in progress or to do). */
export const nothingOpen = (p: { inProgress: unknown[]; open: unknown[]; moreOpen: number }) => !p.inProgress.length && !p.open.length && !p.moreOpen;

/** A project's counts, from its lists when an older server sent none. */
export function countsOf(p: Pick<TicketProject, "inProgress" | "open" | "moreOpen"> & { counts?: TicketCounts }): TicketCounts {
  return p.counts ?? { inProgress: p.inProgress.length, open: p.open.length + p.moreOpen, stale: p.inProgress.filter((t) => t.stale).length };
}

/** The head's counts over every project: in progress, to do, stale. */
export function ticketTotals(projects: readonly (Pick<TicketProject, "inProgress" | "open" | "moreOpen"> & { counts?: TicketCounts })[]): TicketCounts {
  const n: TicketCounts = { inProgress: 0, open: 0, stale: 0 };
  for (const p of projects) {
    const c = countsOf(p);
    n.inProgress += c.inProgress;
    n.open += c.open;
    n.stale += c.stale;
  }
  return n;
}

/** A project's counts at the right of its name: "2 in progress · 7 to do", "1 to do"; "" with nothing open. */
export function countsLine(c: TicketCounts): string {
  return [c.inProgress ? `${c.inProgress} in progress` : "", c.open ? `${c.open} to do` : ""].filter(Boolean).join(" · ");
}

/** The projects with nothing open, for the one sentence at the end ("Nothing open in acccess, admin-v3, armata."), in their order. */
export function emptyProjects<P extends { inProgress: unknown[]; open: unknown[]; moreOpen: number }>(projects: readonly P[]): P[] {
  return projects.filter(nothingOpen);
}

// ─── The rail's starred projects ────────────────────────────────────────────

/**
 * A starred project as the rail lists it above the threads (a filter): its name, its open threads, and what is live on
 * it: threads working or needing you, tickets in progress whose holder still holds them (`claimOf` "live").
 */
export type StarredProject = { slug: string; label: string; openThreads: number; needsYou: number; working: number; liveTickets: number };

/** Something live on it: the rail's dot (the needs-you colour when a thread of it needs you). */
export const liveOn = (p: Pick<StarredProject, "needsYou" | "working" | "liveTickets">) => p.needsYou + p.working + p.liveTickets > 0;

/** Keep the sidebar stable as counts change within each group. */
export function projectTagOrder(a: StarredProject, b: StarredProject): number {
  const rank = (p: StarredProject) => p.needsYou ? 0 : liveOn(p) ? 1 : 2;
  return rank(a) - rank(b) || a.label.localeCompare(b.label) || a.slug.localeCompare(b.slug);
}

/**
 * The viewer's starred projects with their activity, by name: open threads (not closed) on each by its folder name,
 * those of them working or needing you (`view`: as the rail shows them), and its tickets in progress with a live claim
 * (a lease running, or the holder's terminal open: `live`, null when the terminals couldn't be read, so only a lease
 * counts then). A thread without a project, or of a project not starred, counts nowhere here.
 */
export function starredActivity(
  stars: readonly { slug: string; label: string }[],
  threads: readonly { project: string | null; view: string; closedAt: string | Date | null }[],
  inProgress: readonly Pick<TicketRow, "projectSlug" | "assignee" | "claimedUntil">[],
  live: ReadonlySet<string> | null,
  now: Date | number,
): StarredProject[] {
  const by = new Map(stars.map((s) => [s.slug, { slug: s.slug, label: s.label, openThreads: 0, needsYou: 0, working: 0, liveTickets: 0 } satisfies StarredProject]));
  for (const t of threads) {
    const p = t.project ? by.get(t.project) : undefined;
    if (!p || t.closedAt) continue;
    p.openThreads++;
    if (t.view === "needs_you") p.needsYou++;
    else if (t.view === "working") p.working++;
  }
  for (const r of inProgress) {
    const p = by.get(r.projectSlug);
    if (p && claimOf(r, live, now) === "live") p.liveTickets++;
  }
  return [...by.values()].sort((a, b) => a.label.localeCompare(b.label) || a.slug.localeCompare(b.slug));
}

/** A starred project's words for its tooltip and a screen reader: "3 open threads: 1 needs you, 1 working; 2 tickets in progress held". */
export function starredWords(p: StarredProject): string {
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  const threads = n(p.openThreads, "open thread", "open threads");
  const live = [p.needsYou ? `${p.needsYou} ${p.needsYou === 1 ? "needs" : "need"} you` : "", p.working ? `${p.working} working` : ""].filter(Boolean).join(", ");
  const tickets = p.liveTickets ? `; ${n(p.liveTickets, "ticket", "tickets")} in progress with a live claim` : "";
  return `${threads}${live ? `: ${live}` : ""}${tickets}`;
}
