// GET /api/chief/project?slug=<folder name>[&ticket=<n>]: what the Chief of Staff page's project panel needs that the
// page doesn't read already (panel-core.ts PanelData): the project (its name, whether it runs and on which ports, its
// production address), its tickets in progress and to do (capped, the thread's own marked, as the tickets block shows
// them: tickets-core.ts), and its git (git-glance.ts: never waited on long, `reading` until it is read). Its decisions
// and threads are the page's own reads. Anyone signed in reads it, as the page (members see the tickets block and the
// threads too); it changes nothing. Injected deps, tested in panel-api.test.ts; wired in index.ts.

import { NextResponse } from "next/server";

import type { Viewer } from "./api";
import { PROJECT_RE } from "./core";
import type { PanelRows } from "./panel";
import { panelTickets, type PanelData, type PanelGit } from "./panel-core";
import { ChiefNotReady } from "./store";
import { groupTickets, STALE_DAYS } from "./tickets-core";

export type PanelApiDeps = {
  rows(slug: string, ticket: number | null): Promise<PanelRows>;
  who(req: Request): Promise<Viewer | null>;
  /** whether an app of the project has its dev or start server up, and its ports; null when that can't be read */
  running?(project: { slug: string; apps: { slug: string; port: number | null }[] }): Promise<{ running: boolean; ports: number[] } | null>;
  /** the project's git (kept and never waited on long: git-glance.ts gitCache) */
  git?(slug: string): Promise<PanelGit>;
  /** the admin's terminals open now and the chief's (for the tickets' claims), null when they can't be read */
  terminals?(): Promise<{ names: string[]; chief: string | null } | null>;
  now?: () => Date;
};

const NO_STORE = { "cache-control": "no-store" };
const json = (status: number, body: unknown) => NextResponse.json(body, { status, headers: NO_STORE });
const fail = (status: number, message: string) => json(status, { error: message });

export function panelApi(d: PanelApiDeps) {
  const now = () => d.now?.() ?? new Date();
  return {
    /** GET ?slug=&ticket=: the project's facts, tickets and git (`known: false` for a folder name no project has). */
    async get(req: Request): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      const q = new URL(req.url).searchParams;
      const slug = q.get("slug") ?? "";
      if (!PROJECT_RE.test(slug)) return fail(400, "?slug=<a project's folder name>");
      const tk = q.get("ticket");
      const ticket = tk && /^\d{1,9}$/.test(tk) ? Number(tk) : null;
      const t = now();
      try {
        const r = await d.rows(slug, ticket);
        if (!r.project) return json(200, { known: false, slug, now: t.toISOString() } satisfies PanelData);
        const p = r.project;
        const held = r.rows.some((x) => x.assignee || x.status === "in_progress");
        const [terms, run, git] = await Promise.all([
          held && d.terminals ? d.terminals().catch(() => null) : Promise.resolve(null),
          d.running ? d.running({ slug: p.slug, apps: p.apps }).catch(() => null) : Promise.resolve(null),
          d.git ? d.git(p.slug).catch((e): PanelGit => ({ state: "failed", why: e instanceof Error ? e.message.slice(0, 200) : String(e) })) : Promise.resolve<PanelGit>({ state: "none" }),
        ]);
        // (every ticket not done, grouped and judged as the tickets block does; the panel's cap after)
        const [grouped] = groupTickets(r.rows, r.links, t, { openShown: 500, live: terms ? new Set(terms.names) : null, chief: terms?.chief ?? null });
        const shown = panelTickets(grouped, { ticket });
        const body: PanelData = {
          known: true,
          now: t.toISOString(),
          project: { slug: p.slug, name: p.name || p.slug, archived: p.archived, running: run ? run.running : null, ports: run?.ports ?? [], production: p.production },
          tickets: { ...shown, mineElse: r.ticket, terminals: !!terms, staleDays: STALE_DAYS },
          git,
        };
        return json(200, body);
      } catch (e) {
        if (e instanceof ChiefNotReady) return fail(503, e.message);
        throw e;
      }
    },
  };
}

export type PanelApi = ReturnType<typeof panelApi>;
