// The Usage tab's history in the database (migration 0055; store.test.ts runs it on a throwaway Postgres). As the
// Chief of Staff's stores: no "server-only" import and the db handed in, SQL rather than Drizzle's selects (none of it
// is declared in schema.ts), and UsageNotReady while the migration hasn't run (a build live before it), which the tab
// says in words. What is kept: per UTC day, source, model, session and agent, the tokens (usage_daily); where each
// record's reading stopped (usage_cursors); the answers already counted (usage_seen). See parse.ts for what is read.

import { sql, type SQL } from "drizzle-orm";

import type { Db } from "../chief/store";
import { type Bucket, type DaySum, type DayWindow, type ModelSum, type SourceSpan, type StaffLink, type ThreadInfo, type Tokens, type UnitSum, type UsageSource, USAGE_SOURCES } from "./core";
import type { DeltaRow, WholeRow } from "./parse";

export type { Db };

/** Migration 0055 hasn't run: the usage tables aren't there. */
export class UsageNotReady extends Error {
  constructor() {
    super("The usage history isn't ready on this server: its database change (migration 0055) hasn't run yet. Nothing is counted until it has.");
  }
}

function pgCode(e: unknown): string | undefined {
  let x = e as { code?: unknown; cause?: unknown } | undefined;
  for (let i = 0; i < 4 && x; i++) {
    if (typeof x.code === "string" && /^[0-9A-Z]{5}$/.test(x.code)) return x.code;
    x = x.cause as typeof x;
  }
  return undefined;
}

/** undefined_table, undefined_column */
const missing = (e: unknown) => ["42P01", "42703"].includes(pgCode(e) ?? "");

async function ready<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (missing(e)) throw new UsageNotReady();
    throw e;
  }
}

async function rows<T>(db: Db, q: SQL): Promise<T[]> {
  return ((await db.execute(q)) as unknown as { rows: T[] }).rows;
}

const tx = <T>(db: Db, f: (t: Db) => Promise<T>) => db.transaction((t) => f(t as unknown as Db));
const n = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v) || 0);
/** A list as one array parameter (`'{1,2}'::bigint[]`): thousands of keys are one value, not thousands of parameters. */
const bigintArray = (list: readonly string[]) => sql`${`{${list.filter((k) => /^-?\d{1,20}$/.test(k)).join(",")}}`}::bigint[]`;

/** Every rollup's writes take this lock for their transaction, so two admins (live and dev) never count one answer twice. */
const LOCK = 5_505_202_612;

// ─── Where the reading stopped ──────────────────────────────────────────────

export type Cursor = { path: string; source: UsageSource; ino: number; readTo: number; size: number; mtimeMs: number; state: unknown };

type CursorRow = { path: string; source: UsageSource; ino: string; read_to: string; size: string; mtime_ms: number; state: unknown };
const cursorOf = (r: CursorRow): Cursor => ({ path: r.path, source: r.source, ino: n(r.ino), readTo: n(r.read_to), size: n(r.size), mtimeMs: n(r.mtime_ms), state: r.state ?? null });

/** The cursors of these sources, by path. */
export async function cursors(db: Db, sources: readonly UsageSource[]): Promise<Map<string, Cursor>> {
  if (!sources.length) return new Map();
  const list = await ready(() => rows<CursorRow>(db, sql`select path, source, ino, read_to, size, mtime_ms, state from usage_cursors where source in (${sql.join(sources.map((s) => sql`${s}`), sql`, `)})`));
  return new Map(list.map((r) => [r.path, cursorOf(r)]));
}

async function putCursor(t: Db, c: Cursor): Promise<void> {
  await t.execute(sql`
    insert into usage_cursors (path, source, ino, read_to, size, mtime_ms, state, updated_at)
    values (${c.path}, ${c.source}, ${Math.max(0, Math.round(c.ino))}, ${c.readTo}, ${c.size}, ${c.mtimeMs}, ${c.state === null ? null : JSON.stringify(c.state)}::jsonb, now())
    on conflict (path) do update set source = excluded.source, ino = excluded.ino, read_to = excluded.read_to, size = excluded.size,
      mtime_ms = excluded.mtime_ms, state = excluded.state, updated_at = now()`);
}

// ─── The days ───────────────────────────────────────────────────────────────

const values = (list: readonly (DeltaRow | WholeRow)[], chief: string | null) =>
  sql.join(
    list.map(
      (r) =>
        sql`(${r.source}, ${r.model}, ${r.day}::date, ${r.session}, ${r.agent}, ${r.project}, ${r.tokens.input}, ${r.tokens.output}, ${r.tokens.cacheRead}, ${r.tokens.cacheWrite},
          ${r.tokens.cacheWrite1h}, ${r.tokens.calls}, ${!!chief && r.source === "claude" && r.session === chief}, ${r.firstAt}::timestamptz, ${r.lastAt}::timestamptz)`,
    ),
    sql`, `,
  );

const COLUMNS = sql`(source, model, day, session, agent, project, input, output, cache_read, cache_write, cache_write_1h, calls, chief, first_at, last_at)`;

/** Adds to the kept days (the answers read since the last time). */
async function addRows(t: Db, list: readonly DeltaRow[], chief: string | null): Promise<void> {
  for (let i = 0; i < list.length; i += 500) {
    await t.execute(sql`
      insert into usage_daily ${COLUMNS} values ${values(list.slice(i, i + 500), chief)}
      on conflict (source, model, day, session, agent) do update set
        input = usage_daily.input + excluded.input, output = usage_daily.output + excluded.output,
        cache_read = usage_daily.cache_read + excluded.cache_read, cache_write = usage_daily.cache_write + excluded.cache_write,
        cache_write_1h = usage_daily.cache_write_1h + excluded.cache_write_1h, calls = usage_daily.calls + excluded.calls,
        project = case when usage_daily.project = '' then excluded.project else usage_daily.project end,
        chief = usage_daily.chief or excluded.chief,
        first_at = least(usage_daily.first_at, excluded.first_at), last_at = greatest(usage_daily.last_at, excluded.last_at),
        updated_at = now()`);
  }
}

/**
 * Reading a record's new lines, kept in one transaction or not at all: the cursor must be where the read started
 * (`expect`: as it was loaded, null for a file not read before; another admin that read it meanwhile: "moved", nothing
 * kept), then `build` folds the lines with the answers already counted among `keys` (usage_seen), and its sums, the
 * answers it counted and the cursor's new place are kept together. Read twice, the same lines count once.
 */
export async function commitRead(
  db: Db,
  input: { path: string; expect: { ino: number; readTo: number } | null; keys: readonly string[]; chief: string | null; build: (counted: Set<string>) => { rows: DeltaRow[]; seen: { key: string; day: string }[]; cursor: Cursor } },
): Promise<"kept" | "moved"> {
  return ready(() =>
    tx(db, async (t) => {
      await t.execute(sql`select pg_advisory_xact_lock(${LOCK})`);
      const [now] = await rows<{ ino: string; read_to: string }>(t, sql`select ino, read_to from usage_cursors where path = ${input.path} for update`);
      const e = input.expect;
      if (now ? !e || n(now.ino) !== Math.round(e.ino) || n(now.read_to) !== e.readTo : !!e && e.readTo > 0) return "moved";
      const counted = new Set<string>();
      for (let i = 0; i < input.keys.length; i += 5000) {
        for (const r of await rows<{ key: string }>(t, sql`select key::text as key from usage_seen where key = any(${bigintArray(input.keys.slice(i, i + 5000))})`)) counted.add(r.key);
      }
      const out = input.build(counted);
      for (let i = 0; i < out.seen.length; i += 5000) {
        const part = out.seen.slice(i, i + 5000);
        await t.execute(sql`insert into usage_seen (key, day) select * from unnest(${bigintArray(part.map((s) => s.key))}, ${`{${part.map((s) => s.day).join(",")}}`}::date[]) on conflict do nothing`);
      }
      if (out.rows.length) await addRows(t, out.rows, input.chief);
      await putCursor(t, out.cursor);
      return "kept";
    }),
  );
}

/**
 * Rows set whole from their files (a codex-box job, one of the Muse gate's days), and those files' cursors: a file read
 * again sets the same numbers, so nothing adds up twice.
 */
export async function setWhole(db: Db, list: readonly WholeRow[], keep: readonly Cursor[]): Promise<void> {
  if (!list.length && !keep.length) return;
  await ready(() =>
    tx(db, async (t) => {
      await t.execute(sql`select pg_advisory_xact_lock(${LOCK})`);
      for (let i = 0; i < list.length; i += 500) {
        await t.execute(sql`
          insert into usage_daily ${COLUMNS} values ${values(list.slice(i, i + 500), null)}
          on conflict (source, model, day, session, agent) do update set
            input = excluded.input, output = excluded.output, cache_read = excluded.cache_read, cache_write = excluded.cache_write,
            cache_write_1h = excluded.cache_write_1h, calls = excluded.calls, project = excluded.project,
            first_at = excluded.first_at, last_at = excluded.last_at, updated_at = now()`);
      }
      for (const c of keep) await putCursor(t, c);
    }),
  );
}

/** The answers counted on days before `day` are forgotten (their totals stay): usage_seen stays small. */
export async function pruneSeen(db: Db, day: string): Promise<number> {
  return ready(async () => {
    const r = (await db.execute(sql`delete from usage_seen where day < ${day}::date`)) as unknown as { rowCount?: number };
    return r.rowCount ?? 0;
  });
}

// ─── What the tab reads ─────────────────────────────────────────────────────

type SumRow = { input: string; output: string; cache_read: string; cache_write: string; cache_write_1h: string; calls: string };
const tokensOf = (r: SumRow): Tokens => ({ input: n(r.input), output: n(r.output), cacheRead: n(r.cache_read), cacheWrite: n(r.cache_write), cacheWrite1h: n(r.cache_write_1h), calls: n(r.calls) });
const SUMS = sql`sum(input)::text as input, sum(output)::text as output, sum(cache_read)::text as cache_read, sum(cache_write)::text as cache_write,
  sum(cache_write_1h)::text as cache_write_1h, sum(calls)::text as calls`;
const isSource = (s: unknown): s is UsageSource => (USAGE_SOURCES as readonly string[]).includes(s as string);

/** The sums the tab is made of: per model, per unit (session, agent, job), per day of the chart, and each source's span. */
export async function readSums(db: Db, w: DayWindow): Promise<{ models: ModelSum[]; units: UnitSum[]; days: DaySum[]; spans: SourceSpan[] }> {
  return ready(async () => {
    const bucket = sql`case when day >= ${w.today}::date then 'today' when day >= ${w.weekFrom}::date then 'week' else 'old' end`;
    const [m, u, d, s] = await Promise.all([
      rows<SumRow & { source: string; model: string; bucket: Bucket }>(db, sql`select source, model, ${bucket} as bucket, ${SUMS} from usage_daily group by 1, 2, 3`),
      rows<SumRow & { source: string; session: string; agent: string; model: string; bucket: Bucket; chief: boolean; project: string }>(
        db,
        sql`select source, session, agent, model, ${bucket} as bucket, bool_or(chief) as chief, max(project) as project, ${SUMS} from usage_daily group by 1, 2, 3, 4, 5`,
      ),
      rows<SumRow & { source: string; model: string; day: string }>(db, sql`select source, model, to_char(day, 'YYYY-MM-DD') as day, ${SUMS} from usage_daily where day >= ${w.chartFrom}::date group by 1, 2, 3`),
      rows<{ source: string; oldest: string | null; newest: string | null }>(db, sql`select source, to_char(min(day), 'YYYY-MM-DD') as oldest, to_char(max(day), 'YYYY-MM-DD') as newest from usage_daily group by 1`),
    ]);
    return {
      models: m.filter((r) => isSource(r.source)).map((r) => ({ source: r.source as UsageSource, model: r.model, bucket: r.bucket, tokens: tokensOf(r) })),
      units: u
        .filter((r) => isSource(r.source))
        .map((r) => ({ source: r.source as UsageSource, session: r.session, agent: r.agent, model: r.model, project: r.project ?? "", chief: !!r.chief, bucket: r.bucket, tokens: tokensOf(r) })),
      days: d.filter((r) => isSource(r.source)).map((r) => ({ source: r.source as UsageSource, model: r.model, day: r.day, tokens: tokensOf(r) })),
      spans: s.filter((r) => isSource(r.source)).map((r) => ({ source: r.source as UsageSource, oldest: r.oldest, newest: r.newest })),
    };
  });
}

/** Today's tokens, all sources (the header's total): one indexed sum. */
export async function dayTotal(db: Db, day: string): Promise<Tokens> {
  return ready(async () => {
    const [r] = await rows<SumRow>(db, sql`select ${SUMS} from usage_daily where day = ${day}::date`);
    return r ? tokensOf(r) : tokensOf({ input: "0", output: "0", cache_read: "0", cache_write: "0", cache_write_1h: "0", calls: "0" });
  });
}

/** The threads' staffers named by their agent's id, and those threads; none where the chat's tables aren't there (0047). */
export async function staffLinks(db: Db): Promise<{ staff: StaffLink[]; threads: ThreadInfo[] }> {
  try {
    const staff = await rows<{ thread_id: number; agent_id: string }>(db, sql`select distinct thread_id, agent_id from chief_thread_workers where agent_id is not null and agent_id <> ''`);
    const ids = [...new Set(staff.map((s) => Number(s.thread_id)))];
    const threads = ids.length
      ? await rows<{ id: number; title: string; project: string | null; closed: boolean }>(db, sql`select id, title, project, closed_at is not null as closed from chief_threads where id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`)
      : [];
    return {
      staff: staff.map((s) => ({ threadId: Number(s.thread_id), agentId: s.agent_id })),
      threads: threads.map((t) => ({ id: Number(t.id), title: t.title, project: t.project ?? null, closed: !!t.closed })),
    };
  } catch (e) {
    if (missing(e)) return { staff: [], threads: [] };
    throw e;
  }
}

/** The voice call's minutes (calls ended, by the UTC day they started), or null where its table isn't there (0053). */
export async function voiceSeconds(db: Db, w: DayWindow): Promise<{ today: number; week: number; all: number; calls: number; since: string | null } | null> {
  try {
    const [r] = await rows<{ today: string; week: string; all: string; calls: string; since: string | null }>(
      db,
      sql`select coalesce(sum(seconds) filter (where (started_at at time zone 'UTC')::date >= ${w.today}::date), 0)::text as today,
                 coalesce(sum(seconds) filter (where (started_at at time zone 'UTC')::date >= ${w.weekFrom}::date), 0)::text as week,
                 coalesce(sum(seconds), 0)::text as "all", count(*)::text as calls,
                 to_char(min(started_at at time zone 'UTC'), 'YYYY-MM-DD') as since
          from voice_calls where seconds is not null`,
    );
    return { today: n(r?.today), week: n(r?.week), all: n(r?.all), calls: n(r?.calls), since: r?.since ?? null };
  } catch (e) {
    if (missing(e)) return null;
    throw e;
  }
}

// Attribute a reused worker once, in the same thread as groupRows. Leave
// unmatched tasks visible even before the first usage rollup.
export async function taskReadings(db: Db, threadId: number) {
  return ready(async () => {
    const data = await rows<SumRow & { name: string; link: string | null; model: string | null }>(db, sql`
      with workers as (
        select id, name, thread_id, agent_id,
          row_number() over (partition by agent_id order by thread_id, id) as occurrence
        from chief_thread_workers
      ), tasks as (
        select id, name, case when occurrence = 1 then nullif(agent_id, '') end as link
        from workers where thread_id = ${threadId}
      )
      select t.name, t.link, u.model, ${SUMS}
      from tasks t left join usage_daily u on
        (u.source = 'claude' and u.agent <> '' and u.agent = t.link)
        or (u.source = 'codex' and 'codex-' || u.session = t.link and u.session <> '')
      group by t.id, t.name, t.link, u.model order by t.id, u.model`);
    return data.map(r => ({ name: r.name, link: r.link, model: r.model, tokens: r.model === null ? null : tokensOf(r) }));
  });
}

/** Only the parent session, excluding every worker and advisor transcript. */
export async function chiefModel(db: Db, session: string): Promise<string | null> {
  const [record] = await rows<{ model: string }>(db, sql`
    select model from usage_daily where source = 'claude' and session = ${session}
    and agent = '' and last_at is not null order by last_at desc limit 1`);
  return record?.model.split("@")[0] || null;
}
