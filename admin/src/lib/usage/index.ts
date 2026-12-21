import "server-only";

import os from "node:os";
import path from "node:path";

import { db } from "@/db";
import { sessionOfTerminal } from "@/lib/agent-team";
import { viewerOfRequest } from "@/lib/chief";
import { chiefOf } from "@/lib/chief-of-staff";
import { CLAUDE_HOME } from "@/lib/claude";
import { PROJECTS_ROOT } from "@/lib/signals";
import { chiefSessions } from "@/lib/terminals";

import { type Reading, usageApi, type UsageApi } from "./api";
import { type Places, rollup, type RollupReport, type RollupStore } from "./rollup";
import { threadUsage } from "./thread";
import * as store from "./store";

// The Usage tab in the app (AGENTS.md "Chief of Staff page: usage"): its routes on the app's database, and the reading
// of the records, one at a time in this process (another admin on the same database waits on the store's lock): asked
// by a read of the tab when the last one is over 30 s old, by the header's total, and every 5 minutes by the Chief of
// Staff's sweeper where it runs (the live admin's). A reading that has more to read goes on 2 s later.

/** Where the records are: CLAUDE_HOME (the admin's own Claude data), CODEX_HOME, codex-box's state, the Muse gate's. */
export function usagePlaces(): Places {
  return {
    claudeHome: CLAUDE_HOME,
    codexHome: process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
    codexBox: process.env.CODEX_BOX_STATE || path.join(process.env.ADMIN_REPO || "/opt/project", ".codex-box"),
    museState: process.env.MUSE_STATE_DIR || path.join(os.homedir(), ".local", "state", "muse"),
    projectsRoot: PROJECTS_ROOT,
  };
}

const dbStore: RollupStore = {
  cursors: (sources) => store.cursors(db, sources),
  commitRead: (input) => store.commitRead(db, input),
  setWhole: (rows, keep) => store.setWhole(db, rows, keep),
  pruneSeen: (day) => store.pruneSeen(db, day),
};

/** The Chief of Staff's Claude session now (its rows are marked as the chief's), or null. */
async function chiefSession(): Promise<string | null> {
  const name = chiefOf(await chiefSessions());
  return name ? sessionOfTerminal(name) : null;
}

type State = { running: Promise<void> | null; endedAt: number; report: RollupReport | null; error: string | null; again: NodeJS.Timeout | null };
const g = globalThis as unknown as { __usageReading?: State };
const state = (): State => (g.__usageReading ??= { running: null, endedAt: 0, report: null, error: null, again: null });

/** a read asks for a new reading only when the last ended this long ago */
const MIN_GAP_MS = 30_000;
const TICK_MS = 5 * 60_000;

function start(): Promise<void> {
  const s = state();
  if (s.running) return s.running;
  if (s.again) {
    clearTimeout(s.again);
    s.again = null;
  }
  s.running = (async () => {
    try {
      const chief = await chiefSession().catch(() => null);
      s.report = await rollup(dbStore, usagePlaces(), { chief });
      s.error = null;
    } catch (e) {
      // (not ready: the tab says so in its own words; anything else is said once a reading)
      s.error = e instanceof store.UsageNotReady ? null : e instanceof Error ? e.message : String(e);
      if (s.error) console.warn(`[usage] reading the records: ${s.error}`);
    } finally {
      s.endedAt = Date.now();
      s.running = null;
      if (s.report?.pending) {
        s.again = setTimeout(() => void start(), 2_000);
        s.again.unref();
      }
    }
  })();
  return s.running;
}

/** A reading asked for (unless one ended in the last 30 s) and waited on at most `waitMs`; how it stands. */
export async function usageReading(waitMs: number): Promise<Reading> {
  const s = state();
  if (!s.running && Date.now() - s.endedAt >= MIN_GAP_MS) void start();
  if (s.running && waitMs > 0) await Promise.race([s.running, new Promise((r) => setTimeout(r, waitMs).unref())]);
  return { running: !!s.running, lastAt: s.endedAt ? new Date(s.endedAt).toISOString() : null, report: s.report, error: s.error };
}

/** The sweeper's tick (src/lib/chief/index.ts): a reading every 5 minutes, never waited on. */
export function usageTick(): void {
  const s = state();
  if (!s.running && Date.now() - s.endedAt >= TICK_MS) void start();
}

/** The handlers of /api/chief/usage and /api/chief/usage/total. */
export function usageRoutes(): UsageApi {
  const p = usagePlaces();
  return usageApi({
    who: viewerOfRequest,
    store: {
      threadUsage: async (id) => threadUsage(await store.taskReadings(db, id), p.museState),
      readSums: (w) => store.readSums(db, w),
      dayTotal: (day) => store.dayTotal(db, day),
      staffLinks: () => store.staffLinks(db),
      voiceSeconds: (w) => store.voiceSeconds(db, w),
    },
    reading: usageReading,
    places: { claude: path.join(p.claudeHome, "projects"), codex: p.codexHome, codex_box: path.join(p.codexBox, "jobs"), muse_pod: path.join(p.museState, "days") },
  });
}
