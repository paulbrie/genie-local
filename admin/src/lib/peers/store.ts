// Peers, the database (store.test.ts runs it on a throwaway Postgres): keys, threads, the limits counted from the
// thread itself, and the claim on telling the chief. No "server-only" import and the db handed in, so the tests and the
// CLI (scripts/peer.mts) give their own; the app's is in ./index.ts. SQL rather than Drizzle's selects, as
// mail-requests' store: everything throws PeerNotReady while migration 0042 hasn't run (a build live before it), which
// the API answers with 503. A key's allowed addresses (`allowed_from`, migration 0043), its frontier grant
// (`frontier_grant`, migration 0045) and its Armata grant (`armata_grant`, 0051), none declared in schema.ts, are read
// through to_jsonb(k), which names no column: before 0043 a key has no allowed addresses (any address, as before),
// before 0045 no frontier grant (everything the scope gives, as before), before 0051 no Armata grant (nothing), and
// only setting them says "not ready".

import { sql, type SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import type * as schema from "../../db/schema";
import { isPeerScope, messageRetryAfter, NAME_RE, newKey, parseAllowEntry, PEER_LIMITS, PEER_SCOPES, type SentCounts } from "./core";

export type Db = NodePgDatabase<typeof schema>;

/** The migration hasn't run: the tables (0042) or the allowed addresses' column (0043) aren't there. */
export class PeerNotReady extends Error {
  constructor(migration = "0042") {
    super(`Peers aren't ready on this server: its database change (migration ${migration}) hasn't run yet.`);
  }
}

/** Something the CLI was asked that can't be done, in words. */
export class PeerError extends Error {}

/** Postgres's error code, through Drizzle's wrapping. */
export function pgCode(e: unknown): string | undefined {
  let x = e as { code?: unknown; cause?: unknown } | undefined;
  for (let i = 0; i < 4 && x; i++) {
    if (typeof x.code === "string" && /^[0-9A-Z]{5}$/.test(x.code)) return x.code;
    x = x.cause as typeof x;
  }
  return undefined;
}

export async function ready<T>(f: () => Promise<T>, migration?: string): Promise<T> {
  try {
    return await f();
  } catch (e) {
    // undefined_table, undefined_column
    if (["42P01", "42703"].includes(pgCode(e) ?? "")) throw new PeerNotReady(migration);
    throw e;
  }
}

export async function rows<T>(db: Db, q: SQL): Promise<T[]> {
  return ((await db.execute(q)) as unknown as { rows: T[] }).rows;
}

export const date = (v: unknown): Date | null => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(String(v)));

// ─── Keys ───────────────────────────────────────────────────────────────────

export type PeerKey = {
  id: number;
  publicId: string;
  keyHash: string;
  name: string;
  note: string | null;
  scopes: string[];
  createdBy: string | null;
  createdAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  paused: boolean;
  nudgedAt: Date | null;
  nudgeError: string | null;
  /** the addresses and ranges it may be used from (core.ts' parseAllowEntry); empty: any */
  allowedFrom: string[];
  /** which workers and calls the frontier scope gives it, as stored (frontier-core.ts' parseGrant reads it); null: all */
  frontierGrant: unknown;
  /** which Armata workers and calls the armata scope gives it, as stored (armata-core.ts' parseArmataGrant); null: none */
  armataGrant?: unknown;
};

export type KeyRow = {
  id: number;
  public_id: string;
  key_hash: string;
  name: string;
  note: string | null;
  scopes: string[] | null;
  created_by: string | null;
  created_at: Date;
  expires_at: Date | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
  paused: boolean;
  nudged_at: Date | null;
  nudge_error: string | null;
  allowed_from: unknown;
  frontier_grant: unknown;
  armata_grant?: unknown;
};

// (allowed_from, frontier_grant and armata_grant through the row as JSON: null before 0043, 0045 and 0051, rather than an error)
export const KEY_COLUMNS = sql.raw(
  "k.id, k.public_id, k.key_hash, k.name, k.note, k.scopes, k.created_by, k.created_at, k.expires_at, k.revoked_at, k.last_used_at, k.paused, k.nudged_at, k.nudge_error, to_jsonb(k) -> 'allowed_from' as allowed_from, to_jsonb(k) -> 'frontier_grant' as frontier_grant, to_jsonb(k) -> 'armata_grant' as armata_grant",
);

export const keyOf = (r: KeyRow): PeerKey => ({
  id: r.id,
  publicId: r.public_id,
  keyHash: r.key_hash,
  name: r.name,
  note: r.note,
  scopes: r.scopes ?? [],
  createdBy: r.created_by,
  createdAt: date(r.created_at)!,
  expiresAt: date(r.expires_at),
  revokedAt: date(r.revoked_at),
  lastUsedAt: date(r.last_used_at),
  paused: r.paused,
  nudgedAt: date(r.nudged_at),
  nudgeError: r.nudge_error,
  allowedFrom: Array.isArray(r.allowed_from) ? r.allowed_from.filter((a): a is string => typeof a === "string") : [],
  frontierGrant: r.frontier_grant ?? null,
  armataGrant: r.armata_grant ?? null,
});

/** A key by the id in it (`spk_<id>_…`): the caller compares the hash. */
export async function keyByPublicId(db: Db, publicId: string): Promise<PeerKey | null> {
  return ready(async () => {
    const [r] = await rows<KeyRow>(db, sql`select ${KEY_COLUMNS} from peer_keys k where k.public_id = ${publicId}`);
    return r ? keyOf(r) : null;
  });
}

/** The live key of that name (not revoked), else the latest revoked one, or null. */
export async function keyByName(db: Db, name: string): Promise<PeerKey | null> {
  return ready(async () => {
    const [r] = await rows<KeyRow>(db, sql`select ${KEY_COLUMNS} from peer_keys k where k.name = ${name} order by (k.revoked_at is null) desc, k.id desc limit 1`);
    return r ? keyOf(r) : null;
  });
}

/** A new key for a peer: the key itself returned once, only its hash kept. A name a live key has is refused. */
export async function createKey(
  db: Db,
  input: { name: string; note?: string | null; expiresAt?: Date | null; by?: string | null },
  make: () => ReturnType<typeof newKey> = () => newKey(),
): Promise<{ key: string; row: PeerKey }> {
  if (!NAME_RE.test(input.name)) throw new PeerError("A peer's name is 2 to 32 of a-z, 0-9 and -.");
  return ready(async () => {
    for (let tries = 0; ; tries++) {
      const made = make();
      try {
        const [r] = await rows<KeyRow>(
          db,
          sql`insert into peer_keys as k (public_id, key_hash, name, note, expires_at, created_by)
              values (${made.publicId}, ${made.hash}, ${input.name}, ${input.note?.trim().slice(0, 500) || null}, ${input.expiresAt ?? null}, ${input.by ?? null})
              returning ${KEY_COLUMNS}`,
        );
        return { key: made.key, row: keyOf(r) };
      } catch (e) {
        if (pgCode(e) !== "23505") throw e;
        const live = await rows<{ id: number }>(db, sql`select id from peer_keys where name = ${input.name} and revoked_at is null`);
        if (live.length) throw new PeerError(`"${input.name}" has a live key already: revoke it first (its thread stays).`);
        // (an id drawn twice: 1 in 10^12)
        if (tries >= 3) throw e;
      }
    }
  });
}

/** Revoke a name's live key: refused from then on, its thread kept. */
export async function revokeKey(db: Db, name: string): Promise<boolean> {
  return ready(async () => (await rows(db, sql`update peer_keys set revoked_at = now() where name = ${name} and revoked_at is null returning id`)).length > 0);
}

/** Pause or resume a name's live key: a paused key gets 401 and its messages aren't told to the chief. */
export async function setPaused(db: Db, name: string, paused: boolean): Promise<boolean> {
  return ready(async () => (await rows(db, sql`update peer_keys set paused = ${paused} where name = ${name} and revoked_at is null returning id`)).length > 0);
}

/** Give a name's live key a scope, or take it off. Returns its scopes after, or null for no live key. */
export async function setScope(db: Db, name: string, scope: string, on: boolean): Promise<string[] | null> {
  if (!isPeerScope(scope)) throw new PeerError(`No scope "${scope}": there are only ${PEER_SCOPES.slice(0, -1).join(", ")} and ${PEER_SCOPES.at(-1)}.`);
  return ready(async () => {
    const [r] = await rows<{ scopes: string[] }>(
      db,
      on
        ? sql`update peer_keys set scopes = case when ${scope} = any(scopes) then scopes else array_append(scopes, ${scope}) end where name = ${name} and revoked_at is null returning scopes`
        : sql`update peer_keys set scopes = array_remove(scopes, ${scope}) where name = ${name} and revoked_at is null returning scopes`,
    );
    return r ? r.scopes : null;
  });
}

/**
 * Add an address or range to a name's live key's allowed ones, or take it off (as parseAllowEntry spells it). Returns
 * the list after, or null for no live key; PeerNotReady("0043") before that migration.
 */
export async function setAllowed(db: Db, name: string, entry: string, on: boolean): Promise<string[] | null> {
  const p = parseAllowEntry(entry);
  if ("error" in p) throw new PeerError(p.error);
  return ready(async () => {
    const [r] = await rows<{ allowed_from: string[] }>(
      db,
      on
        ? sql`update peer_keys set allowed_from = case when ${p.entry} = any(allowed_from) then allowed_from else array_append(allowed_from, ${p.entry}) end
              where name = ${name} and revoked_at is null and (${p.entry} = any(allowed_from) or cardinality(allowed_from) < ${PEER_LIMITS.allowEntries})
              returning allowed_from`
        : sql`update peer_keys set allowed_from = array_remove(allowed_from, ${p.entry}) where name = ${name} and revoked_at is null returning allowed_from`,
    );
    if (r) return r.allowed_from;
    if (on && (await keyByName(db, name))?.revokedAt === null) throw new PeerError(`"${name}" has ${PEER_LIMITS.allowEntries} allowed addresses already: use a range, or take one off.`);
    return null;
  }, "0043");
}

/** Note that a key was used: at most one write a minute. */
export async function touchKey(db: Db, id: number): Promise<void> {
  await ready(() => db.execute(sql`update peer_keys set last_used_at = now() where id = ${id} and (last_used_at is null or last_used_at < now() - interval '1 minute')`));
}

export type KeyListing = PeerKey & { messages: number; pending: number; unanswered: number; lastAt: Date | null };

/** Every key, live first, with its thread's counts: messages, not told to the chief yet, unanswered. */
export async function listKeys(db: Db): Promise<KeyListing[]> {
  return ready(async () => {
    const list = await rows<KeyRow & { messages: number; pending: number; unanswered: number; last_at: Date | null }>(
      db,
      sql`select ${KEY_COLUMNS},
            (select count(*)::int from peer_messages m where m.key_id = k.id) as messages,
            (select count(*)::int from peer_messages m where m.key_id = k.id and m.author = 'peer' and m.delivered_at is null) as pending,
            (select count(*)::int from peer_messages m where m.key_id = k.id and m.author = 'peer'
               and m.id > coalesce((select max(c.id) from peer_messages c where c.key_id = k.id and c.author = 'chief'), 0)) as unanswered,
            (select max(m.created_at) from peer_messages m where m.key_id = k.id) as last_at
          from peer_keys k order by (k.revoked_at is null) desc, k.name, k.id desc`,
    );
    return list.map((r) => ({ ...keyOf(r), messages: r.messages, pending: r.pending, unanswered: r.unanswered, lastAt: date(r.last_at) }));
  });
}

// ─── Messages ───────────────────────────────────────────────────────────────

export type PeerMessage = {
  id: number;
  keyId: number;
  author: "peer" | "chief";
  body: string;
  idempotencyKey: string | null;
  deliveredAt: Date | null;
  readAt: Date | null;
  createdAt: Date;
};

type MessageRow = { id: number; key_id: number; author: string; body: string; idempotency_key: string | null; delivered_at: Date | null; read_at: Date | null; created_at: Date };

const MESSAGE_COLUMNS = sql.raw("m.id, m.key_id, m.author, m.body, m.idempotency_key, m.delivered_at, m.read_at, m.created_at");

const messageOf = (r: MessageRow): PeerMessage => ({
  id: r.id,
  keyId: r.key_id,
  author: r.author === "chief" ? "chief" : "peer",
  body: r.body,
  idempotencyKey: r.idempotency_key,
  deliveredAt: date(r.delivered_at),
  readAt: date(r.read_at),
  createdAt: date(r.created_at)!,
});

export type PostResult = { kind: "posted"; message: PeerMessage } | { kind: "repeated"; message: PeerMessage } | { kind: "limited"; retryAfter: number };

/**
 * A peer's message to the chief. The same idempotency key again returns the first message (not counted); otherwise
 * 20 an hour and 100 a day, counted from the thread under a lock per key, so two at once can't both pass the last slot.
 */
export async function postPeerMessage(db: Db, keyId: number, body: string, idempotencyKey: string | null, now = () => new Date()): Promise<PostResult> {
  return ready(() =>
    db.transaction(async (tx) => {
      const t = tx as unknown as Db;
      await t.execute(sql`select pg_advisory_xact_lock(hashtext('peer_messages'), ${keyId})`);
      if (idempotencyKey) {
        const [had] = await rows<MessageRow>(t, sql`select ${MESSAGE_COLUMNS} from peer_messages m where m.key_id = ${keyId} and m.idempotency_key = ${idempotencyKey}`);
        if (had) return { kind: "repeated" as const, message: messageOf(had) };
      }
      const [c] = await rows<{ hour: number; day: number; oldest_hour: Date | null; oldest_day: Date | null }>(
        t,
        sql`select count(*) filter (where created_at > now() - interval '1 hour')::int as hour,
                   count(*)::int as day,
                   min(created_at) filter (where created_at > now() - interval '1 hour') as oldest_hour,
                   min(created_at) as oldest_day
            from peer_messages where key_id = ${keyId} and author = 'peer' and created_at > now() - interval '1 day'`,
      );
      const counts: SentCounts = { hour: c.hour, day: c.day, oldestHour: date(c.oldest_hour), oldestDay: date(c.oldest_day) };
      const wait = messageRetryAfter(counts, now());
      if (wait !== null) return { kind: "limited" as const, retryAfter: wait };
      const [r] = await rows<MessageRow>(
        t,
        sql`insert into peer_messages as m (key_id, author, body, idempotency_key) values (${keyId}, 'peer', ${body}, ${idempotencyKey}) returning ${MESSAGE_COLUMNS}`,
      );
      return { kind: "posted" as const, message: messageOf(r) };
    }),
  );
}

/**
 * A key's thread as its peer reads it: the messages after `after`, oldest first (else the latest page). The chief's
 * messages it gets are marked read (the peer has them), in this answer too.
 */
export async function peerThread(db: Db, keyId: number, after?: number): Promise<PeerMessage[]> {
  return ready(async () => {
    const page = PEER_LIMITS.threadPage;
    const list =
      after !== undefined
        ? await rows<MessageRow>(db, sql`select ${MESSAGE_COLUMNS} from peer_messages m where m.key_id = ${keyId} and m.id > ${after} order by m.id limit ${page}`)
        : (await rows<MessageRow>(db, sql`select ${MESSAGE_COLUMNS} from peer_messages m where m.key_id = ${keyId} order by m.id desc limit ${page}`)).reverse();
    const unread = list.filter((r) => r.author === "chief" && !r.read_at).map((r) => r.id);
    if (unread.length) {
      const marked = await rows<{ id: number; read_at: Date }>(
        db,
        sql`update peer_messages set read_at = now() where key_id = ${keyId} and author = 'chief' and read_at is null and id in (${sql.join(unread.map((id) => sql`${id}`), sql`, `)}) returning id, read_at`,
      );
      const at = new Map(marked.map((m) => [m.id, m.read_at]));
      for (const r of list) if (at.has(r.id)) r.read_at = at.get(r.id)!;
    }
    return list.map(messageOf);
  });
}

// ─── The chief's side (the CLI) ─────────────────────────────────────────────

export type InboxItem = PeerMessage & { name: string; keyState: "live" | "paused" | "revoked" | "expired" };

const keyStateSql = sql.raw(
  "case when k.revoked_at is not null then 'revoked' when k.expires_at is not null and k.expires_at <= now() then 'expired' when k.paused then 'paused' else 'live' end",
);

/** The peers' messages not answered yet (after the chief's last message in their thread), oldest first. */
export async function inbox(db: Db): Promise<InboxItem[]> {
  return ready(async () => {
    const list = await rows<MessageRow & { name: string; key_state: InboxItem["keyState"] }>(
      db,
      sql`select ${MESSAGE_COLUMNS}, k.name, ${keyStateSql} as key_state
          from peer_messages m join peer_keys k on k.id = m.key_id
          where m.author = 'peer' and m.id > coalesce((select max(c.id) from peer_messages c where c.key_id = m.key_id and c.author = 'chief'), 0)
          order by m.id limit 500`,
    );
    return list.map((r) => ({ ...messageOf(r), name: r.name, keyState: r.key_state }));
  });
}

/**
 * Peers' messages for the chief to read, marked read: by id, or a name's unread ones (its live key's, else its
 * latest). Only peers' messages: the chief's own are `thread`'s.
 */
export async function readForChief(db: Db, what: { ids: number[] } | { name: string }): Promise<(PeerMessage & { name: string })[]> {
  return ready(async () => {
    let where: SQL;
    if ("ids" in what) {
      if (!what.ids.length) return [];
      where = sql`m.id in (${sql.join(what.ids.map((id) => sql`${id}`), sql`, `)})`;
    } else {
      const key = await keyByName(db, what.name);
      if (!key) throw new PeerError(`No peer named "${what.name}".`);
      where = sql`m.key_id = ${key.id} and m.read_at is null`;
    }
    const list = await rows<MessageRow & { name: string }>(
      db,
      sql`update peer_messages m set read_at = coalesce(m.read_at, now()) from peer_keys k
          where k.id = m.key_id and m.author = 'peer' and ${where}
          returning ${MESSAGE_COLUMNS}, k.name`,
    );
    return list.map((r) => ({ ...messageOf(r), name: r.name })).sort((a, b) => a.id - b.id);
  });
}

/** The chief's answer to a peer, by name: its live key's thread (a revoked key is refused). Checked by the caller. */
export async function replyToPeer(db: Db, name: string, body: string): Promise<PeerMessage> {
  return ready(async () => {
    const key = await keyByName(db, name);
    if (!key) throw new PeerError(`No peer named "${name}".`);
    if (key.revokedAt) throw new PeerError(`"${name}"'s key is revoked: nothing can reach it.`);
    const [r] = await rows<MessageRow>(
      db,
      sql`insert into peer_messages as m (key_id, author, body, delivered_at) values (${key.id}, 'chief', ${body}, now()) returning ${MESSAGE_COLUMNS}`,
    );
    return messageOf(r);
  });
}

/** A name's thread (its live key's, else its latest), the latest `limit`, oldest first. */
export async function threadByName(db: Db, name: string, limit = 30): Promise<{ key: PeerKey; messages: PeerMessage[] }> {
  return ready(async () => {
    const key = await keyByName(db, name);
    if (!key) throw new PeerError(`No peer named "${name}".`);
    const list = await rows<MessageRow>(db, sql`select ${MESSAGE_COLUMNS} from peer_messages m where m.key_id = ${key.id} order by m.id desc limit ${Math.max(1, Math.min(500, limit))}`);
    return { key, messages: list.reverse().map(messageOf) };
  });
}

// ─── Telling the chief ──────────────────────────────────────────────────────

/** How long a claim on telling the chief about a key's messages holds (typing takes a few seconds). */
export const NUDGE_CLAIM_MS = 60_000;

export type Pending = { keyId: number; name: string; ids: number[] };

/**
 * The live keys (not revoked, paused or expired) with messages the chief wasn't told of, whose last line is 2 minutes
 * old or more, and that nobody is telling now.
 */
export async function duePending(db: Db): Promise<Pending[]> {
  return ready(async () => {
    const list = await rows<{ key_id: number; name: string; ids: number[] }>(
      db,
      sql`select k.id as key_id, k.name, array_agg(m.id order by m.id) as ids
          from peer_messages m join peer_keys k on k.id = m.key_id
          where m.author = 'peer' and m.delivered_at is null
            and k.revoked_at is null and not k.paused and (k.expires_at is null or k.expires_at > now())
            and (k.nudged_at is null or k.nudged_at <= now() - ${`${PEER_LIMITS.nudgeEveryMs} milliseconds`}::interval)
            and (k.nudge_until is null or k.nudge_until < now())
          group by k.id, k.name order by min(m.id) limit 50`,
    );
    return list.map((r) => ({ keyId: r.key_id, name: r.name, ids: r.ids.map(Number) }));
  });
}

/** Claim telling the chief about a key's messages: by the database's clock, so two admins never both type it. */
export async function claimNudge(db: Db, keyId: number): Promise<boolean> {
  return ready(
    async () =>
      (
        await rows(
          db,
          sql`update peer_keys set nudge_until = now() + ${`${NUDGE_CLAIM_MS} milliseconds`}::interval
              where id = ${keyId} and (nudge_until is null or nudge_until < now())
                and (nudged_at is null or nudged_at <= now() - ${`${PEER_LIMITS.nudgeEveryMs} milliseconds`}::interval)
              returning id`,
        )
      ).length > 0,
  );
}

/** The line was typed: those messages are delivered, and the next line waits 2 minutes. */
export async function nudgeDone(db: Db, keyId: number, ids: number[]): Promise<void> {
  await ready(() =>
    db.transaction(async (tx) => {
      const t = tx as unknown as Db;
      if (ids.length) {
        await t.execute(sql`update peer_messages set delivered_at = now() where key_id = ${keyId} and delivered_at is null and id in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`);
      }
      await t.execute(sql`update peer_keys set nudged_at = now(), nudge_until = null, nudge_error = null where id = ${keyId}`);
    }),
  );
}

/** It couldn't be typed (no chief, a prompt on its screen): free to try again at the next sweep, the reason kept. */
export async function nudgeFailed(db: Db, keyId: number, why: string): Promise<void> {
  await ready(() => db.execute(sql`update peer_keys set nudge_until = null, nudge_error = ${why.slice(0, 300)} where id = ${keyId}`));
}
