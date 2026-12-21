// The Usage tab's routes (GET /api/chief/usage, GET /api/chief/usage/total; AGENTS.md "Chief of Staff page: usage"),
// with their dependencies handed in (api.test.ts gives its own; index.ts the app's). Read only, admins only, as the
// Chief of Staff's decisions: a member gets 403 and nothing read. A read asks for a rollup when the last is over 30 s
// old and waits for it at most a moment: the page is answered with what is kept, saying a reading is still going.

import { NextResponse } from "next/server";

import type { Viewer } from "../chief/api";
import {
  BASIS,
  type Chart,
  chartOf,
  dayWindow,
  type DayWindow,
  groupRows,
  type GroupRow,
  type ModelRow,
  modelRows,
  type ProjectRow,
  type Ranged,
  type RangedMoney,
  sinceSentence,
  type SourceSpan,
  type StaffLink,
  type ThreadInfo,
  type Tokens,
  totalOf,
  type DaySum,
  type ModelSum,
  type UnitSum,
  type UsageSource,
} from "./core";
import type { ThreadUsage } from "./thread";
import type { RollupReport } from "./rollup";
import { UsageNotReady } from "./store";

/** How the reading of the records stands: one running, the last one's report and when it ended, its error. */
export type Reading = { running: boolean; lastAt: string | null; report: RollupReport | null; error: string | null };

export type UsageApiDeps = {
  who: (req: Request) => Promise<Viewer | null>;
  store: {
    threadUsage: (id: number) => Promise<ThreadUsage>;
    readSums: (w: DayWindow) => Promise<{ models: ModelSum[]; units: UnitSum[]; days: DaySum[]; spans: SourceSpan[] }>;
    dayTotal: (day: string) => Promise<Tokens>;
    staffLinks: () => Promise<{ staff: StaffLink[]; threads: ThreadInfo[] }>;
    voiceSeconds: (w: DayWindow) => Promise<{ today: number; week: number; all: number; calls: number; since: string | null } | null>;
  };
  /** asks for a rollup (unless one ran in the last 30 s) and waits for it at most `waitMs` */
  reading: (waitMs: number) => Promise<Reading>;
  /** where each source's records are read from, as the tab names them */
  places: Record<UsageSource, string>;
  now?: () => Date;
};

export type SourceView = {
  key: UsageSource | "muse_mac" | "voice";
  name: string;
  basis: string;
  /** whether its records are on this server (null: not a source of records) */
  found: boolean | null;
  oldest: string | null;
  newest: string | null;
  files: number | null;
  where: string | null;
  note: string;
};

export type VoiceView = { ready: boolean; today: number; week: number; all: number; calls: number; since: string | null };

export type UsageData =
  | { ready: false; now: string; message: string }
  | {
      ready: true;
      now: string;
      window: DayWindow;
      models: ModelRow[];
      total: { tokens: Ranged; money: RangedMoney };
      chart: Chart;
      groups: GroupRow[];
      projects: ProjectRow[];
      sources: SourceView[];
      since: string;
      voice: VoiceView;
      notCounted: string[];
      reading: { running: boolean; lastAt: string | null; pending: number; error: string | null };
    };

/** GET /api/chief/usage/total: today's tokens (UTC), all sources, and how many of them were re-read from the cache. */
export type TotalData = { ready: true; day: string; total: number; cacheRead: number; tokens: Tokens } | { ready: false; message: string };

export const NOT_ADMIN_USAGE = "Only this server's admins see the usage.";

/** What isn't counted anywhere here, said on the tab. */
export const NOT_COUNTED = [
  "The Claude app (claude.ai, the desktop and phone apps) and Claude Code on other computers: they keep their records elsewhere.",
  "Other machines: the work servers, the owner's Mac (its Muse sends no counts; the admin's relay keeps no lengths).",
  "Calls Claude Code makes that write no line in a transcript, if any (a title, a summary).",
  "The voice call's tokens: it is counted in minutes, below.",
];

const NO_STORE = { "cache-control": "no-store" };
const json = (status: number, body: unknown) => NextResponse.json(body, { status, headers: NO_STORE });
const fail = (status: number, message: string) => json(status, { error: message });

/** how long a read of the tab waits for a rollup it asked for */
export const WAIT_MS = 2_500;

const SOURCE_NAME: Record<UsageSource, string> = { claude: "Claude on this server", codex: "Codex on this server", codex_box: "Codex in codex-box", muse_pod: "Muse on the pod" };

/** Each source as the tab describes it: where it is read, what it covers, from which day, and what was found. */
export function sourceViews(spans: readonly SourceSpan[], report: RollupReport | null, places: Record<UsageSource, string>): SourceView[] {
  const NOTE: Record<UsageSource, string> = {
    claude: "Every Claude Code session on this server (terminals, the Chief of Staff, its staff and advisors, the admin's own jobs) and each of its agents, from each answer's own usage: exact.",
    codex: "Each answer Codex recorded with its usage (the CLI's session records, archived ones too): exact.",
    codex_box: "Each run's turns, from Codex's events in its job's log: exact, but no model is recorded, so no estimate. Muse's runs (muse run) go through the gate and are counted there.",
    muse_pod: "Tokens in and out per UTC day as the gate's ledger keeps them: the pod's own counts, estimated by the gate when it sent none; no cache split.",
  };
  const out: SourceView[] = (["claude", "codex", "codex_box", "muse_pod"] as const).map((s) => {
    const span = spans.find((x) => x.source === s);
    const r = report?.sources.find((x) => x.source === s) ?? null;
    const found = r ? r.found : span ? true : null;
    const missing = r && !r.found ? ` Nothing found where it is read (below)${span?.oldest ? `: what was counted before is kept` : ""}.` : "";
    return {
      key: s,
      name: SOURCE_NAME[s],
      basis: BASIS[s],
      found,
      oldest: span?.oldest ?? null,
      newest: span?.newest ?? null,
      files: r ? r.files : null,
      where: places[s],
      note: `${NOTE[s]}${missing}${r?.error ? ` Last reading: ${r.error}.` : ""}`,
    };
  });
  out.push({ key: "muse_mac", name: "Muse on your Mac", basis: BASIS.muse_mac, found: null, oldest: null, newest: null, files: null, where: null, note: "The local models gateway relays the Mac's answers as they come; nothing in them is counted, so this row stays empty rather than guessed." });
  out.push({ key: "voice", name: "The voice call", basis: "minutes, from the calls' own table", found: null, oldest: null, newest: null, files: null, where: null, note: "ElevenLabs bills a call by its minutes; no tokens are counted for it." });
  return out;
}

export function usageApi(d: UsageApiDeps) {
  const now = () => d.now?.() ?? new Date();
  return {
    /** GET: the tab's data (admins only). */
    async usage(req: Request): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      if (!me.admin) return fail(403, NOT_ADMIN_USAGE);
      const thread = new URL(req.url).searchParams.get("thread");
      if (thread !== null && (!/^[1-9]\d*$/.test(thread) || Number(thread) > 2147483647)) return fail(400, "Invalid thread.");
      const t = now();
      const w = dayWindow(t);
      const reading = await d.reading(WAIT_MS);
      try {
        if (thread !== null) {
          const usage = await d.store.threadUsage(Number(thread));
          return json(200, { ready: true, ...usage, updating: reading.running || !!reading.report?.pending, error: reading.error });
        }
        const [sums, links, voice] = await Promise.all([d.store.readSums(w), d.store.staffLinks(), d.store.voiceSeconds(w)]);
        const { rows, total } = modelRows(sums.models);
        const { groups, projects } = groupRows(sums.units, links.staff, links.threads);
        const data: UsageData = {
          ready: true,
          now: t.toISOString(),
          window: w,
          models: rows,
          total,
          chart: chartOf(sums.days, w),
          groups,
          projects,
          sources: sourceViews(sums.spans, reading.report, d.places),
          since: sinceSentence(sums.spans),
          voice: voice ? { ready: true, ...voice } : { ready: false, today: 0, week: 0, all: 0, calls: 0, since: null },
          notCounted: NOT_COUNTED,
          reading: { running: reading.running, lastAt: reading.lastAt, pending: reading.report?.pending ?? 0, error: reading.error },
        };
        return json(200, data);
      } catch (e) {
        if (e instanceof UsageNotReady) return json(200, { ready: false, now: t.toISOString(), message: e.message } satisfies UsageData);
        throw e;
      }
    },

    /** GET: today's total for the page's header (admins only): one indexed sum; a rollup asked for, never waited on. */
    async total(req: Request): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      if (!me.admin) return fail(403, NOT_ADMIN_USAGE);
      const day = dayWindow(now()).today;
      void d.reading(0).catch(() => null);
      try {
        const tokens = await d.store.dayTotal(day);
        return json(200, { ready: true, day, total: totalOf(tokens), cacheRead: tokens.cacheRead, tokens } satisfies TotalData);
      } catch (e) {
        if (e instanceof UsageNotReady) return json(200, { ready: false, message: e.message } satisfies TotalData);
        throw e;
      }
    },
  };
}

export type UsageApi = ReturnType<typeof usageApi>;
