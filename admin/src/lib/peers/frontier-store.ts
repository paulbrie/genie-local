// The Frontier page's database half (store.test.ts runs it on a throwaway Postgres): keys made, changed and granted
// from the page (by id, a live key only), and the bridge's activity (`frontier_events`: sessions made and ended and
// failures, per key and worker, never a body; the last 2,000 kept). Migration 0045 (additive): peer_keys.frontier_grant
// and frontier_events, neither declared in schema.ts (as allowed_from): before it a grant or the activity says "not
// ready" (PeerNotReady("0045")) and the bridge records nothing, working as before. The db is handed in, as store.ts'.

import { sql } from "drizzle-orm";

import { NAME_RE, newKey, parseAllowEntry, PEER_LIMITS } from "./core";
import type { FrontierGrant } from "./frontier-core";
import { date, KEY_COLUMNS, keyOf, PeerError, pgCode, ready, rows, type Db, type KeyRow, type PeerKey } from "./store";

/** The activity kept, at most (the oldest go first). */
export const EVENTS_KEPT = 2000;

/** What the database has of the Frontier page's needs: allowed addresses (0043), grants and the activity (0045). */
export type FrontierDbState = { allowed: boolean; grants: boolean; events: boolean };

export async function frontierDbState(db: Db): Promise<FrontierDbState> {
  return ready(async () => {
    const [r] = await rows<{ allowed: boolean; grants: boolean; events: boolean }>(
      db,
      sql`select exists (select 1 from information_schema.columns where table_schema = current_schema() and table_name = 'peer_keys' and column_name = 'allowed_from') as allowed,
                 exists (select 1 from information_schema.columns where table_schema = current_schema() and table_name = 'peer_keys' and column_name = 'frontier_grant') as grants,
                 to_regclass('frontier_events') is not null as events,
                 -- (peer_keys itself: 0042, else PeerNotReady)
                 (select count(*) from peer_keys) >= 0 as keys`,
    );
    return { allowed: r.allowed, grants: r.grants, events: r.events };
  });
}

/** Allowed addresses as typed (one per entry), checked and in one spelling, or why not. */
export function allowedList(entries: readonly string[]): string[] | { error: string } {
  const out: string[] = [];
  for (const raw of entries) {
    if (!raw.trim()) continue;
    const p = parseAllowEntry(raw);
    if ("error" in p) return p;
    if (!out.includes(p.entry)) out.push(p.entry);
  }
  if (out.length > PEER_LIMITS.allowEntries) return { error: `${PEER_LIMITS.allowEntries} addresses or ranges at most: use a range.` };
  return out;
}

export type NewFrontierKey = { name: string; note: string | null; expiresAt: Date | null; allowedFrom: string[]; grant: FrontierGrant; by: string };

/**
 * A new key with the frontier scope, its allowed addresses and its grant, in one transaction: the key itself returned
 * once, only its hash kept. A name a live key has is refused.
 */
export async function createFrontierKey(db: Db, input: NewFrontierKey, make: () => ReturnType<typeof newKey> = () => newKey()): Promise<{ key: string; row: PeerKey }> {
  if (!NAME_RE.test(input.name)) throw new PeerError("A key's name is 2 to 32 of a-z, 0-9 and -.");
  return ready(async () => {
    for (let tries = 0; ; tries++) {
      const made = make();
      try {
        return await db.transaction(async (tx) => {
          const t = tx as unknown as Db;
          const [r] = await rows<KeyRow>(
            t,
            sql`insert into peer_keys as k (public_id, key_hash, name, note, expires_at, created_by, scopes, allowed_from, frontier_grant)
                values (${made.publicId}, ${made.hash}, ${input.name}, ${input.note?.trim().slice(0, 500) || null}, ${input.expiresAt}, ${input.by},
                        array['frontier']::text[], ${toTextArray(input.allowedFrom)}::text[], ${JSON.stringify(input.grant)}::jsonb)
                returning ${KEY_COLUMNS}`,
          );
          return { key: made.key, row: keyOf(r) };
        });
      } catch (e) {
        if (pgCode(e) !== "23505") throw e;
        const live = await rows<{ id: number }>(db, sql`select id from peer_keys where name = ${input.name} and revoked_at is null`);
        if (live.length) throw new PeerError(`"${input.name}" has a live key already: pick another name, or revoke that one first.`);
        if (tries >= 3) throw e;
      }
    }
  }, "0045");
}

/** A Postgres text[] literal for a list of checked addresses (parseAllowEntry's spelling: no quotes, commas or braces). */
const toTextArray = (list: readonly string[]) => `{${list.map((a) => `"${a.replace(/["\\]/g, "")}"`).join(",")}}`;

export type KeyChange =
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "revoke" }
  | { kind: "scope"; on: boolean; grant?: FrontierGrant }
  | { kind: "allowed"; list: string[] }
  | { kind: "grant"; grant: FrontierGrant };

/**
 * A change to a live key, by id: paused, resumed, revoked, the frontier scope given (with the grant it starts with
 * when it has none) or taken off (its grant kept, for when it comes back), its allowed addresses, its grant. Returns
 * the key after, or null when it isn't live (revoked, or no such key). Allowed addresses need 0043, a grant 0045.
 */
export async function changeKey(db: Db, id: number, c: KeyChange): Promise<PeerKey | null> {
  const set = (() => {
    switch (c.kind) {
      case "pause":
        return sql`paused = true`;
      case "resume":
        return sql`paused = false`;
      case "revoke":
        return sql`revoked_at = now()`;
      case "scope":
        return c.on
          ? sql`scopes = case when 'frontier' = any(scopes) then scopes else array_append(scopes, 'frontier') end,
                frontier_grant = coalesce(frontier_grant, ${c.grant ? JSON.stringify(c.grant) : null}::jsonb)`
          : sql`scopes = array_remove(scopes, 'frontier')`;
      case "allowed":
        return sql`allowed_from = ${toTextArray(c.list)}::text[]`;
      case "grant":
        return sql`frontier_grant = ${JSON.stringify(c.grant)}::jsonb`;
    }
  })();
  const migration = c.kind === "allowed" ? "0043" : c.kind === "grant" || (c.kind === "scope" && c.on) ? "0045" : undefined;
  return ready(async () => {
    const [r] = await rows<KeyRow>(db, sql`update peer_keys as k set ${set} where k.id = ${id} and k.revoked_at is null returning ${KEY_COLUMNS}`);
    return r ? keyOf(r) : null;
  }, migration);
}

// ─── The bridge's activity ──────────────────────────────────────────────────

/** One thing the bridge did or failed at: never a body, never an address, a session's id or a certificate detail. */
export type FrontierEvent = { keyId: number | null; keyName: string | null; server: string | null; op: string; status: number | null; code: string | null; ms: number | null };
export type FrontierEventRow = FrontierEvent & { id: number; at: Date };

/** Note it (and keep the last EVENTS_KEPT); PeerNotReady before 0045. */
export async function recordFrontierEvent(db: Db, e: FrontierEvent): Promise<void> {
  await ready(async () => {
    const [r] = await rows<{ id: string }>(
      db,
      sql`insert into frontier_events (key_id, key_name, server, op, status, code, ms)
          values (${e.keyId}, ${e.keyName?.slice(0, 40) ?? null}, ${e.server?.slice(0, 40) ?? null}, ${e.op.slice(0, 40)}, ${e.status}, ${e.code?.slice(0, 60) ?? null}, ${e.ms})
          returning id`,
    );
    // (every 50th: the trim is one indexed delete)
    if (Number(r.id) % 50 === 0) await db.execute(sql`delete from frontier_events where id <= ${Number(r.id) - EVENTS_KEPT}`);
  }, "0045");
}

/** The latest first, `limit` at most. */
export async function recentFrontierEvents(db: Db, limit = 200): Promise<FrontierEventRow[]> {
  return ready(async () => {
    const list = await rows<{ id: string; at: Date; key_id: number | null; key_name: string | null; server: string | null; op: string; status: number | null; code: string | null; ms: number | null }>(
      db,
      sql`select id, at, key_id, key_name, server, op, status, code, ms from frontier_events order by id desc limit ${Math.max(1, Math.min(1000, limit))}`,
    );
    return list.map((r) => ({ id: Number(r.id), at: date(r.at)!, keyId: r.key_id, keyName: r.key_name, server: r.server, op: r.op, status: r.status, code: r.code, ms: r.ms }));
  }, "0045");
}
