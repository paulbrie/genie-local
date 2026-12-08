import "server-only";

import { projectMemory } from "@/lib/project-memory";
import { readProjectMemoryHistory } from "@/lib/stats-history";

export type PortalMemory = {
  /** What the project has in memory on the server now: its processes and containers, its agents included. */
  bytes: number;
  agentBytes: number;
  /** The most it had over the last day (this moment included). */
  peakDayBytes: number;
  at: number;
};

/**
 * A project's memory as the portal shows it: the same measurement the admin's Memory widget polls (cached a few
 * seconds however many ask), and its day's peak from the stats history. Figures only: never a process, a script or
 * an agent's name.
 */
export async function portalMemory(slug: string): Promise<PortalMemory> {
  const [snapshot, day] = await Promise.all([projectMemory(), readProjectMemoryHistory(slug, "1d").catch(() => ({ points: [] }))]);
  const p = snapshot.projects.find((x) => x.slug === slug);
  const bytes = p ? p.bytes + p.agentBytes : 0;
  const peakDayBytes = day.points.reduce((m, pt) => Math.max(m, pt.bytes + pt.agentBytes), bytes);
  return { bytes, agentBytes: p?.agentBytes ?? 0, peakDayBytes, at: snapshot.ts };
}
