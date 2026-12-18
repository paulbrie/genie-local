// Agent to Agent, the database for the owner's page (threads.test.ts runs it on a throwaway Postgres): every key with
// its thread's counts, a thread in pages, what changed since, a search in one thread, the timeline across threads, and
// the badge's count. Read only (pausing and revoking are store.ts's). The db handed in, as store.ts; SQL only, and
// PeerNotReady while migration 0042 hasn't run. Every body leaves here neutralised: a peer's with sanitiseBody (what
// the CLI's `read` prints), the chief's with the same control, hidden and bidi characters gone (cleanText).

import { sql, type SQL } from "drizzle-orm";

import { cleanLine, cleanText } from "../mail-requests/core";
import { PEER_LIMITS, sanitiseBody } from "./core";
import { PeerNotReady, type Db } from "./store";
import { PAGE_LIMITS, type ActivityItem, type AgentRow, type AgentState, type MessageView } from "./threads-view";

/** Postgres's error code, through Drizzle's wrapping (as store.ts). */
function pgCode(e: unknown): string | undefined {
  let x = e as { code?: unknown; cause?: unknown } | undefined;
  for (let i = 0; i < 4 && x; i++) {
    if (typeof x.code === "string" && /^[0-9A-Z]{5}$/.test(x.code)) return x.code;
    x = x.cause as typeof x;
  }
  return undefined;
}

async function rows<T>(db: Db, q: SQL): Promise<T[]> {
  try {
    return ((await db.execute(q)) as unknown as { rows: T[] }).rows;
  } catch (e) {
    // undefined_table, undefined_column
    if (["42P01", "42703"].includes(pgCode(e) ?? "")) throw new PeerNotReady();
    throw e;
  }
}

const iso = (v: unknown): string | null => (v === null || v === undefined ? null : (v instanceof Date ? v : new Date(String(v))).toISOString());

/** A body as the page shows it: a peer's as the chief reads it (sanitiseBody), the chief's with controls and hidden characters gone. */
export function displayText(author: string, body: string): string {
  return author === "chief" ? cleanText(body, PEER_LIMITS.bodyChars + 100) : sanitiseBody(body);
}

/** The last message of a thread, on one line, for the list. */
export const previewOf = (author: string, body: string) => cleanLine(displayText(author, body), 140);

const STATE_SQL = sql.raw(
  "case when k.revoked_at is not null then 'revoked' when k.expires_at is not null and k.expires_at <= now() then 'expired' when k.paused then 'paused' else 'live' end",
);

// ─── The agents ─────────────────────────────────────────────────────────────

type AgentSqlRow = {
  id: number;
  name: string;
  note: string | null;
  scopes: string[] | null;
  created_at: Date;
  expires_at: Date | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
  nudged_at: Date | null;
  nudge_error: string | null;
  state: AgentState;
  messages: number;
  from_peer: number;
  from_chief: number;
  not_told: number;
  unread: number;
  unanswered: number;
  last_at: Date | null;
  last_author: string | null;
  last_body: string | null;
};

const agentOf = (r: AgentSqlRow): AgentRow => ({
  id: r.id,
  name: r.name,
  note: r.note,
  state: r.state,
  scopes: r.scopes ?? [],
  createdAt: iso(r.created_at)!,
  expiresAt: iso(r.expires_at),
  revokedAt: iso(r.revoked_at),
  lastUsedAt: iso(r.last_used_at),
  messages: r.messages,
  fromPeer: r.from_peer,
  fromChief: r.from_chief,
  unanswered: r.unanswered,
  notTold: r.not_told,
  unread: r.unread,
  lastAt: iso(r.last_at),
  lastAuthor: r.last_author === "chief" ? "chief" : r.last_author === "peer" ? "peer" : null,
  lastPreview: r.last_body === null || r.last_author === null ? null : previewOf(r.last_author, r.last_body),
  waiting: r.not_told > 0 ? r.nudge_error : null,
  nudgedAt: iso(r.nudged_at),
});

/** The keys with their threads' counts (one key: `where`), those waiting for an answer first, then by latest activity. */
function agentsQuery(where: SQL): SQL {
  return sql`with a as (
      select k.id, k.name, k.note, k.scopes, k.created_at, k.expires_at, k.revoked_at, k.last_used_at, k.nudged_at, k.nudge_error,
        ${STATE_SQL} as state,
        coalesce(s.messages, 0) as messages, coalesce(s.from_peer, 0) as from_peer, coalesce(s.from_chief, 0) as from_chief,
        coalesce(s.not_told, 0) as not_told, coalesce(s.unread, 0) as unread,
        (select count(*)::int from peer_messages u where u.key_id = k.id and u.author = 'peer' and u.id > coalesce(s.last_chief, 0)) as unanswered,
        s.last_at, l.author as last_author, l.body as last_body
      from peer_keys k
      left join lateral (
        select count(*)::int as messages,
          (count(*) filter (where m.author = 'peer'))::int as from_peer,
          (count(*) filter (where m.author = 'chief'))::int as from_chief,
          (count(*) filter (where m.author = 'peer' and m.delivered_at is null))::int as not_told,
          (count(*) filter (where m.author = 'peer' and m.read_at is null))::int as unread,
          max(m.id) filter (where m.author = 'chief') as last_chief,
          max(m.created_at) as last_at
        from peer_messages m where m.key_id = k.id
      ) s on true
      left join lateral (select m.author, left(m.body, 600) as body from peer_messages m where m.key_id = k.id order by m.id desc limit 1) l on true
      where ${where}
    )
    select * from a
    order by (a.unanswered > 0 and a.state <> 'revoked') desc, coalesce(a.last_at, a.created_at) desc, a.id desc`;
}

/** Every key, one row each: waiting for an answer first (a revoked key's can't be answered), then the latest activity. */
export async function agents(db: Db): Promise<AgentRow[]> {
  return (await rows<AgentSqlRow>(db, agentsQuery(sql`true`))).map(agentOf);
}

/** One key's row, or null. */
export async function agentById(db: Db, id: number): Promise<AgentRow | null> {
  const [r] = await rows<AgentSqlRow>(db, agentsQuery(sql`k.id = ${id}`));
  return r ? agentOf(r) : null;
}

/** The sidebar's badge: the peers' messages with no answer yet, in threads that can still be answered (not revoked). */
export async function unansweredTotal(db: Db): Promise<number> {
  const [r] = await rows<{ n: number }>(
    db,
    sql`select count(*)::int as n from peer_messages m join peer_keys k on k.id = m.key_id
        where k.revoked_at is null and m.author = 'peer'
          and m.id > coalesce((select max(c.id) from peer_messages c where c.key_id = m.key_id and c.author = 'chief'), 0)`,
  );
  return r?.n ?? 0;
}

// ─── A thread ───────────────────────────────────────────────────────────────

type MessageSqlRow = {
  id: number;
  key_id: number;
  author: string;
  body: string;
  idempotency_key: string | null;
  delivered_at: Date | null;
  read_at: Date | null;
  created_at: Date;
  chars: number;
  bytes: number;
  answer_id: number | null;
  answer_at: Date | null;
};

/** The columns a message is shown with: its sizes as received, and for a peer's, the chief's first message after it. */
const MESSAGE_SQL = sql.raw(`m.id, m.key_id, m.author, m.body, m.idempotency_key, m.delivered_at, m.read_at, m.created_at,
  char_length(m.body) as chars, octet_length(m.body) as bytes, a.id as answer_id, a.created_at as answer_at`);
const ANSWER_JOIN = sql.raw(
  "left join lateral (select c.id, c.created_at from peer_messages c where m.author = 'peer' and c.key_id = m.key_id and c.author = 'chief' and c.id > m.id order by c.id limit 1) a on true",
);

/** A row as the page gets it, its body neutralised. */
export function messageViewOf(r: MessageSqlRow): MessageView {
  const author = r.author === "chief" ? "chief" : "peer";
  return {
    id: r.id,
    keyId: r.key_id,
    author,
    text: displayText(author, r.body),
    at: iso(r.created_at)!,
    toldAt: iso(r.delivered_at),
    readAt: iso(r.read_at),
    answeredBy: r.answer_id === null || r.answer_id === undefined ? null : { id: r.answer_id, at: iso(r.answer_at)! },
    chars: Number(r.chars),
    bytes: Number(r.bytes),
    idempotencyKey: r.idempotency_key,
  };
}

/** A page's size: `n` if given (1 to `max`), else `def`. */
const clampLimit = (n: number | undefined, def: number, max: number) => Math.max(1, Math.min(max, Math.floor(n ?? def)));

/** A page of a thread, oldest first: the latest messages, or those before `before`; and whether older ones are left. */
export async function threadPage(db: Db, keyId: number, opts: { before?: number; limit?: number } = {}): Promise<{ messages: MessageView[]; hasOlder: boolean }> {
  const limit = clampLimit(opts.limit, PAGE_LIMITS.threadPage, PAGE_LIMITS.threadPage * 4);
  const before = opts.before !== undefined ? sql`and m.id < ${opts.before}` : sql``;
  const list = await rows<MessageSqlRow>(
    db,
    sql`select ${MESSAGE_SQL} from peer_messages m ${ANSWER_JOIN} where m.key_id = ${keyId} ${before} order by m.id desc limit ${limit + 1}`,
  );
  return { messages: list.slice(0, limit).reverse().map(messageViewOf), hasOlder: list.length > limit };
}

/** A poll: the messages from `from` on (new ones, and older ones whose state may have changed), the latest 300, oldest first. */
export async function threadSince(db: Db, keyId: number, from: number): Promise<MessageView[]> {
  const list = await rows<MessageSqlRow>(
    db,
    sql`select ${MESSAGE_SQL} from peer_messages m ${ANSWER_JOIN} where m.key_id = ${keyId} and m.id >= ${from} order by m.id desc limit ${PAGE_LIMITS.sincePage}`,
  );
  return list.reverse().map(messageViewOf);
}

/** A thread's messages holding `q` (any case, as written), the latest 100, oldest first, and how many in all. */
export async function searchThread(db: Db, keyId: number, q: string): Promise<{ matches: MessageView[]; total: number }> {
  const needle = q.slice(0, PAGE_LIMITS.searchChars);
  const list = await rows<MessageSqlRow & { total: number }>(
    db,
    sql`select ${MESSAGE_SQL}, count(*) over ()::int as total from peer_messages m ${ANSWER_JOIN}
        where m.key_id = ${keyId} and strpos(lower(m.body), lower(${needle})) > 0
        order by m.id desc limit ${PAGE_LIMITS.searchMatches}`,
  );
  return { matches: list.reverse().map(messageViewOf), total: list[0]?.total ?? 0 };
}

// ─── Across threads ─────────────────────────────────────────────────────────

/**
 * The latest messages of every thread, both ways, newest first; one key's (`keyId`) or only the peers' messages with
 * no answer yet (`unanswered`); `before` for the page after.
 */
export async function activity(db: Db, opts: { keyId?: number; unanswered?: boolean; before?: number; limit?: number } = {}): Promise<{ items: ActivityItem[]; hasMore: boolean }> {
  const limit = clampLimit(opts.limit, PAGE_LIMITS.activityPage, PAGE_LIMITS.activityPage * 4);
  const where: SQL[] = [sql`true`];
  if (opts.keyId !== undefined) where.push(sql`m.key_id = ${opts.keyId}`);
  if (opts.before !== undefined) where.push(sql`m.id < ${opts.before}`);
  if (opts.unanswered) {
    where.push(sql`m.author = 'peer' and not exists (select 1 from peer_messages c where c.key_id = m.key_id and c.author = 'chief' and c.id > m.id)`);
  }
  const list = await rows<MessageSqlRow & { name: string; state: AgentState }>(
    db,
    sql`select ${MESSAGE_SQL}, k.name, ${STATE_SQL} as state
        from peer_messages m join peer_keys k on k.id = m.key_id ${ANSWER_JOIN}
        where ${sql.join(where, sql` and `)}
        order by m.id desc limit ${limit + 1}`,
  );
  return { items: list.slice(0, limit).map((r) => ({ ...messageViewOf(r), name: r.name, state: r.state })), hasMore: list.length > limit };
}
