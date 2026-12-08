import "server-only";

import { and, eq, isNotNull } from "drizzle-orm";

import { db } from "@/db";
import { apps } from "@/db/schema";
import { getProduction } from "@/lib/data";
import { mountPath } from "@/lib/nginx";

export type PortalLinks = {
  /** The live site, as the Production tab has it; null when none is set. */
  live: string | null;
  /** The test version(s): each app with a port, at its public path on this server (nginx routes it). */
  dev: { name: string; url: string }[];
};

/** Where an outside user can see the project: its live site and its test version(s) on this server. */
export async function portalLinks(projectId: number, slug: string): Promise<PortalLinks> {
  const [production, rows] = await Promise.all([
    getProduction(projectId),
    db.select({ slug: apps.slug, name: apps.name }).from(apps).where(and(eq(apps.projectId, projectId), isNotNull(apps.port))).orderBy(apps.slug),
  ]);
  const single = rows.length === 1;
  return {
    live: production?.url ?? null,
    dev: rows.map((a) => ({ name: a.name || a.slug || slug, url: `${mountPath(slug, a.slug, single)}/` })),
  };
}
