// What a working thread is doing now, the database (migration 0056; doing-store.test.ts runs it on a throwaway
// Postgres). As the other Chief of Staff stores: no "server-only" import and the db handed in (the CLI gives its own),
// SQL rather than Drizzle's selects (none of it is declared in schema.ts), and DoingNotReady while the migration hasn't
// run: the refresher then asks nothing and the page shows the latest staff line. See doing-core.ts.

import { sql, type SQL } from "drizzle-orm";

import { DOING, type DoingOutcome, type DoingRow } from "./doing-core";
import type { Db } from "./store";

/** Migration 0056 hasn't run: the rows of the threads' lines aren't there. */
export class DoingNotReady extends Error {
  constructor() {
    super("The working threads' lines aren't ready on this server: their database change (migration 0056) hasn't run yet. The page shows the latest staff line instead.");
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

async function ready<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    // undefined_table, undefined_column
    if (["42P01", "42703"].includes(pgCode(e) ?? "")) throw new DoingNotReady();
    throw e;
  }
}

async function rows<T>(db: Db, q: SQL): Promise<T[]> {
  return ((await db.execute(q)) as unknown as { rows: T[] }).rows;
}

const iso = (v: unknown): string | null => (v === null || v === undefined ? null : (v instanceof Date ? v : new Date(String(v))).toISOString());
const ids = (list: readonly number[]) => sql.join(list.map((n) => sql`${n}`), sql`, `);
/** today, as the muse tool's ledger counts days: UTC */
const TODAY = sql`(now() at time zone 'utc')::date`;

type Row = { thread_id: number; hash: string; seen_hash: string | null; tried_at: Date; outcome: DoingOutcome; why: string | null; line: string | null; line_hash: string | null; made_at: Date | null };

/** A row with the material the refresher last saw (`seenHash`): Muse's line is current while it is the line's. */
export type StoredDoing = DoingRow & { seenHash: string | null };

const rowOf = (r: Row): StoredDoing => ({
  threadId: r.thread_id,
  hash: r.hash,
  seenHash: r.seen_hash,
  line: r.line,
  lineHash: r.line_hash,
  madeAt: iso(r.made_at),
  triedAt: iso(r.tried_at)!,
  outcome: r.outcome,
  why: r.why,
});

/** These threads' rows, by thread. */
export async function doingRows(db: Db, threadIds: readonly number[]): Promise<Map<number, StoredDoing>> {
  if (!threadIds.length) return new Map();
  return ready(async () => new Map((await rows<Row>(db, sql`select * from chief_doing where thread_id in (${ids(threadIds)})`)).map((r) => [r.thread_id, rowOf(r)])));
}

/** The material as the refresher sees it now, for the threads that have a row (written only when it changed). */
export async function noteSeen(db: Db, threadId: number, hash: string): Promise<void> {
  await ready(() => db.execute(sql`update chief_doing set seen_hash = ${hash} where thread_id = ${threadId} and seen_hash is distinct from ${hash}`));
}

/**
 * This process asks about a thread now: its row says "asking" with this material, by the database's clock, unless
 * another admin asked about it less than 3 minutes ago (or is asking). False: leave it.
 */
export async function claimDoing(db: Db, threadId: number, hash: string): Promise<boolean> {
  const gap = `${Math.round((DOING.perThreadMs - 10_000) / 1000)} seconds`;
  return ready(
    async () =>
      (
        await rows<{ thread_id: number }>(
          db,
          sql`insert into chief_doing (thread_id, hash, seen_hash, tried_at, outcome) values (${threadId}, ${hash}, ${hash}, now(), 'asking')
              on conflict (thread_id) do update set hash = excluded.hash, seen_hash = excluded.hash, tried_at = now(), outcome = 'asking', why = null, updated_at = now()
              where chief_doing.tried_at < now() - ${gap}::interval
              returning thread_id`,
        )
      ).length > 0,
  );
}

/** One more call today, counted before it is made: the day's count after it, or null at the cap (nothing counted). */
export async function reserveCall(db: Db, daily: number): Promise<number | null> {
  if (daily <= 0) return null;
  return ready(async () => {
    const [r] = await rows<{ calls: number }>(
      db,
      sql`insert into chief_doing_days (day, calls) values (${TODAY}, 1)
          on conflict (day) do update set calls = chief_doing_days.calls + 1 where chief_doing_days.calls < ${daily}
          returning calls`,
    );
    return r ? Number(r.calls) : null;
  });
}

/** The calls made today, all admins together. */
export async function callsToday(db: Db): Promise<{ calls: number; tokensIn: number; tokensOut: number }> {
  return ready(async () => {
    const [r] = await rows<{ calls: number; tokens_in: string; tokens_out: string }>(db, sql`select calls, tokens_in, tokens_out from chief_doing_days where day = ${TODAY}`);
    return { calls: Number(r?.calls ?? 0), tokensIn: Number(r?.tokens_in ?? 0), tokensOut: Number(r?.tokens_out ?? 0) };
  });
}

/**
 * How a call went: its outcome and why; a line that passed the check with the material it was written from (the
 * row's `hash`, set when it was claimed); the tokens muse said it used, added to the day.
 */
export async function recordDoing(db: Db, threadId: number, r: { outcome: Exclude<DoingOutcome, "asking">; why?: string | null; line?: string | null; tokensIn?: number | null; tokensOut?: number | null }): Promise<void> {
  const line = r.outcome === "ok" && r.line ? r.line.slice(0, DOING.maxChars) : null;
  await ready(async () => {
    await db.execute(
      line
        ? sql`update chief_doing set outcome = 'ok', why = null, line = ${line}, line_hash = hash, made_at = now(), updated_at = now() where thread_id = ${threadId}`
        : sql`update chief_doing set outcome = ${r.outcome}, why = ${r.why ? r.why.slice(0, 200) : null}, updated_at = now() where thread_id = ${threadId}`,
    );
    if (r.tokensIn || r.tokensOut)
      await db.execute(sql`update chief_doing_days set tokens_in = tokens_in + ${Math.max(0, r.tokensIn ?? 0)}, tokens_out = tokens_out + ${Math.max(0, r.tokensOut ?? 0)} where day = ${TODAY}`);
  });
}

/** The chief's latest messages in a thread (its own words, never a person's), oldest first: the material's last part. */
export async function chiefLatest(db: Db, threadId: number, n = DOING.cut.chiefMessages): Promise<string[]> {
  return ready(async () =>
    (await rows<{ body: string }>(db, sql`select body from chief_messages where thread_id = ${threadId} and author = 'chief' and kind = 'text' order by id desc limit ${n}`)).map((r) => r.body).reverse(),
  );
}
