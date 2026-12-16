import "server-only";

import { promises as fs } from "node:fs";
import path from "node:path";

import { and, eq, isNotNull, isNull } from "drizzle-orm";

import { db } from "@/db";
import { apps } from "@/db/schema";
import { getAppRunTarget } from "@/lib/data";
import { startApp, stopApp } from "@/lib/runner";
import { readScripts } from "@/lib/signals";

import { PortalError, type PortalSession } from "./db";
import { getPortalSharing } from "./settings";

/** The test version's run: the app's `dev` script, as the Scripts tab starts it. */
const SCRIPT = "dev";

// A project's restart at a time: a second one while the first is under way is told so.
const underWay = new Set<number>();

/**
 * Restart a project's test version for an outside user: stop its dev run, clear its build cache (the app's `.next`
 * folder, where a half-written build leaves a dev server stuck), start the dev run again. Only where the owner
 * turned it on (the Access tab's switch), on an app of the project with a port (the ones the portal links to);
 * `app` names it (its slug) when the project has several; alone, the one app is taken.
 */
export async function restartTestVersion(s: PortalSession, app: string | null): Promise<{ app: string; name: string }> {
  if (!(await getPortalSharing(s.project.id)).devRestart) throw new PortalError(403, "The project's owner hasn't turned this on.");
  const rows = await db
    .select({ id: apps.id, slug: apps.slug, name: apps.name })
    .from(apps)
    // (never an app run by a command set in the admin: package.json's dev run only, below)
    .where(and(eq(apps.projectId, s.project.id), isNotNull(apps.port), isNull(apps.runCommand)))
    .orderBy(apps.slug);
  if (!rows.length) throw new PortalError(409, "There's no test version to restart.");
  const row = app === null ? (rows.length === 1 ? rows[0] : null) : (rows.find((r) => r.slug === app) ?? null);
  if (!row) throw new PortalError(app === null ? 400 : 404, app === null ? "Say which one." : "No such test version.");
  const target = await getAppRunTarget(s.project.id, row.id);
  if (!target) throw new PortalError(404, "No such test version.");
  // (readScripts answers {} for a folder outside the projects' root too: nothing outside it is ever touched)
  if (!(SCRIPT in (await readScripts(target.path)))) throw new PortalError(409, "This test version has no dev run to restart.");
  if (underWay.has(s.project.id)) throw new PortalError(409, "It's being restarted already. Give it a minute.");
  underWay.add(s.project.id);
  try {
    await stopApp(target.projectSlug, target.appSlug, SCRIPT);
    await fs.rm(path.join(target.path, ".next"), { recursive: true, force: true });
    await startApp({ dir: target.path, projectSlug: target.projectSlug, appSlug: target.appSlug, port: target.port, script: SCRIPT, run: target.run });
  } finally {
    underWay.delete(s.project.id);
  }
  return { app: row.slug, name: row.name || row.slug || s.project.slug };
}
