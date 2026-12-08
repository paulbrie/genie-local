import "server-only";

import { eq } from "drizzle-orm";

import { db } from "@/db";
import { portalSettings } from "@/db/schema";

export type PortalSharing = { showLive: boolean; showDev: boolean; liveLogs: boolean; devLogs: boolean };

export const PORTAL_SHARING_OFF: PortalSharing = { showLive: false, showDev: false, liveLogs: false, devLogs: false };

/** What the project's portal shows besides the tickets (the Access tab's switches); all off until set. */
export async function getPortalSharing(projectId: number): Promise<PortalSharing> {
  const [row] = await db.select().from(portalSettings).where(eq(portalSettings.projectId, projectId));
  return row ? { showLive: row.showLive, showDev: row.showDev, liveLogs: row.liveLogs, devLogs: row.devLogs } : PORTAL_SHARING_OFF;
}

export async function setPortalSharing(projectId: number, patch: Partial<PortalSharing>): Promise<PortalSharing> {
  const next = { ...(await getPortalSharing(projectId)), ...patch };
  await db
    .insert(portalSettings)
    .values({ projectId, ...next })
    .onConflictDoUpdate({ target: portalSettings.projectId, set: { ...next, updatedAt: new Date() } });
  return next;
}
