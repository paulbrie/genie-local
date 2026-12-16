import "server-only";

import { and, eq, isNotNull, isNull } from "drizzle-orm";

import { db } from "@/db";
import { apps } from "@/db/schema";
import { getProduction } from "@/lib/data";
import { mountPath } from "@/lib/nginx";

import { getPortalSharing, type PortalSharing } from "./settings";

export type PortalLinks = {
  /** The live site, as the Production tab has it; null when none is set, or not shared. */
  live: string | null;
  /** The test version(s): each app with a port, at its public path on this server (nginx routes it); none unless shared. */
  dev: { name: string; url: string }[];
  /** Which logs the owner shares (the portal's Logs view). */
  logs: { live: boolean; dev: boolean };
  /** The test versions they may restart (restart.ts: each app with a port, by its slug); none unless the owner turned it on. */
  restart: { name: string; app: string }[];
};

/** What the owner lets the portal show of the project (the links and the logs), and do to its test version, as the Access tab has them. */
export async function portalLinks(projectId: number, slug: string, sharing?: PortalSharing): Promise<PortalLinks> {
  const s = sharing ?? (await getPortalSharing(projectId));
  const [production, rows] = await Promise.all([
    s.showLive ? getProduction(projectId) : null,
    // (not an app run by a command: it is only for those signed in to the admin, and the portal never runs one)
    s.showDev || s.devRestart ? db.select({ slug: apps.slug, name: apps.name }).from(apps).where(and(eq(apps.projectId, projectId), isNotNull(apps.port), isNull(apps.runCommand))).orderBy(apps.slug) : [],
  ]);
  const single = rows.length === 1;
  const name = (a: { slug: string; name: string | null }) => a.name || a.slug || slug;
  return {
    live: production?.url ?? null,
    dev: s.showDev ? rows.map((a) => ({ name: name(a), url: `${mountPath(slug, a.slug, single)}/` })) : [],
    logs: { live: s.liveLogs, dev: s.devLogs },
    restart: s.devRestart ? rows.map((a) => ({ name: name(a), app: a.slug })) : [],
  };
}
