import "server-only";

import { promises as fs } from "node:fs";
import path from "node:path";

import { and, eq } from "drizzle-orm";

import { db } from "@/db";
import { apps } from "@/db/schema";
import { listRailwayIssues } from "@/lib/railway-collector";
import { RUN_LOG_ROOT } from "@/lib/runner";
import { runSlug } from "@/lib/run-slug";
import { listIssues } from "@/lib/vercel-collector";

import { issueLines, redactLogLine } from "./core";

export type PortalLog = {
  which: "live" | "dev";
  /** Where the lines are from, in plain words; null when there is nothing yet. */
  source: string | null;
  lines: string[];
  at: number;
};

const TAIL_LINES = 200;
const TAIL_BYTES = 256 * 1024;

/** The last lines of a file, without reading all of it. */
async function tail(file: string): Promise<string[]> {
  const fh = await fs.open(file, "r");
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const lines = buf.toString("utf8").split("\n");
    if (start > 0) lines.shift(); // a line cut in the middle
    if (lines.at(-1) === "") lines.pop();
    return lines.slice(-TAIL_LINES);
  } finally {
    await fh.close();
  }
}

/**
 * The test version's log: the output of the project's dev (or start) run on this server, the most recently written
 * one across its apps, its last lines with obvious secrets masked (core.ts redactLogLine).
 */
export async function devLog(projectId: number, slug: string): Promise<PortalLog> {
  const rows = await db.select({ app: apps.slug }).from(apps).where(and(eq(apps.projectId, projectId)));
  const candidates: { file: string; app: string; script: string; mtime: number }[] = [];
  for (const { app } of rows)
    for (const script of ["dev", "start"]) {
      const file = path.join(RUN_LOG_ROOT, `${runSlug(slug, app, script)}.log`);
      try {
        const st = await fs.stat(file);
        candidates.push({ file, app, script, mtime: st.mtimeMs });
      } catch {
        /* no such run */
      }
    }
  candidates.sort((a, b) => b.mtime - a.mtime);
  const pick = candidates[0];
  if (!pick) return { which: "dev", source: null, lines: [], at: Date.now() };
  const lines = (await tail(pick.file)).map(redactLogLine);
  return { which: "dev", source: `the ${pick.script === "dev" ? "test" : "built"} version${pick.app ? ` of ${pick.app}` : ""}, on this server`, lines, at: Date.now() };
}

/** The live site's log: the production issues the admin collects from Vercel and Railway, newest first. */
export async function liveLog(projectId: number): Promise<PortalLog> {
  const [vercel, railway] = await Promise.all([listIssues(projectId, false), listRailwayIssues(projectId, false)]);
  const all = [...vercel.map((i) => ({ ...i, where: "Vercel" })), ...railway.map((i) => ({ ...i, where: "Railway" }))].sort((a, b) => b.lastSeen.getTime() - a.lastSeen.getTime());
  const sources = [...new Set(all.map((i) => i.where))];
  return { which: "live", source: sources.length ? `what ${sources.join(" and ")} reported from the live site` : null, lines: issueLines(all), at: Date.now() };
}
