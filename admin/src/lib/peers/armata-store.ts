// The Armata bridge's database half (armata-store.test.ts runs it on a throwaway Postgres): a key's Armata grant, set by
// the CLI (scripts/peer.mts), and the bridge's activity (`armata_events`: battles started and failures, per key and
// worker, never a body; the last 2,000 kept), the shape of the frontier bridge's (frontier-store.ts). Migration 0051
// (additive): peer_keys.armata_grant and armata_events, neither declared in schema.ts: before it, setting a grant or
// recording says "not ready" (PeerNotReady("0051")) and the bridge's routes answer 503. The db is handed in.

import { sql } from "drizzle-orm";

import type { ArmataGrant } from "./armata-core";
import type { FrontierEvent, FrontierEventRow } from "./frontier-store";
import { date, KEY_COLUMNS, keyOf, ready, rows, type Db, type KeyRow, type PeerKey } from "./store";

/** The activity kept, at most (the oldest go first). */
export const ARMATA_EVENTS_KEPT = 2000;

/** Whether migration 0051 ran: the grant's column and the activity's table. */
export async function armataDbState(db: Db): Promise<{ grants: boolean; events: boolean }> {
  return ready(async () => {
    const [r] = await rows<{ grants: boolean; events: boolean }>(
      db,
      sql`select exists (select 1 from information_schema.columns where table_schema = current_schema() and table_name = 'peer_keys' and column_name = 'armata_grant') as grants,
                 to_regclass('armata_events') is not null as events`,
    );
    return { grants: r.grants, events: r.events };
  });
}

/**
 * A name's live key's Armata grant (null: none, which is nothing). Returns the key after, or null for no live key;
 * PeerNotReady("0051") before that migration. The scope is apart (store.ts' setScope).
 */
export async function setArmataGrant(db: Db, name: string, grant: ArmataGrant | null): Promise<PeerKey | null> {
  return ready(async () => {
    const [r] = await rows<KeyRow>(
      db,
      sql`update peer_keys as k set armata_grant = ${grant === null ? null : JSON.stringify(grant)}::jsonb where k.name = ${name} and k.revoked_at is null returning ${KEY_COLUMNS}`,
    );
    return r ? keyOf(r) : null;
  }, "0051");
}

/** Note it (and keep the last ARMATA_EVENTS_KEPT); PeerNotReady before 0051. */
export async function recordArmataEvent(db: Db, e: FrontierEvent): Promise<void> {
  await ready(async () => {
    const [r] = await rows<{ id: string }>(
      db,
      sql`insert into armata_events (key_id, key_name, server, op, status, code, ms)
          values (${e.keyId}, ${e.keyName?.slice(0, 40) ?? null}, ${e.server?.slice(0, 40) ?? null}, ${e.op.slice(0, 40)}, ${e.status}, ${e.code?.slice(0, 60) ?? null}, ${e.ms})
          returning id`,
    );
    // (every 50th: the trim is one indexed delete)
    if (Number(r.id) % 50 === 0) await db.execute(sql`delete from armata_events where id <= ${Number(r.id) - ARMATA_EVENTS_KEPT}`);
  }, "0051");
}

/** The latest first, `limit` at most. */
export async function recentArmataEvents(db: Db, limit = 200): Promise<FrontierEventRow[]> {
  return ready(async () => {
    const list = await rows<{ id: string; at: Date; key_id: number | null; key_name: string | null; server: string | null; op: string; status: number | null; code: string | null; ms: number | null }>(
      db,
      sql`select id, at, key_id, key_name, server, op, status, code, ms from armata_events order by id desc limit ${Math.max(1, Math.min(1000, limit))}`,
    );
    return list.map((r) => ({ id: Number(r.id), at: date(r.at)!, keyId: r.key_id, keyName: r.key_name, server: r.server, op: r.op, status: r.status, code: r.code, ms: r.ms }));
  }, "0051");
}
