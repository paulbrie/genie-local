// The Armata bridge's database half, on a throwaway Postgres: ARMATA_TEST_DATABASE_URL, migrated (all of drizzle/), and
// ARMATA_TEST_PRE_DATABASE_URL, migrated up to 0050 only (this build on a database before 0051). Skipped without them.
// Never point them at a database that matters: the tests delete what they find.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "../../db/schema";
import { RateLimiter } from "../portal/core";
import { peerApi } from "./api";
import { armataApi } from "./armata";
import { parseArmataGrant } from "./armata-core";
import { ARMATA_EVENTS_KEPT, armataDbState, recentArmataEvents, recordArmataEvent, setArmataGrant } from "./armata-store";
import { FrontierJobs } from "./frontier-jobs";
import { createKey, keyByPublicId, listKeys, PeerNotReady, peerThread, postPeerMessage, revokeKey, setScope, touchKey, type Db } from "./store";

const URL = process.env.ARMATA_TEST_DATABASE_URL;
const PRE = process.env.ARMATA_TEST_PRE_DATABASE_URL;

const routes = (db: Db) => {
  const store = { keyByPublicId: (p: string) => keyByPublicId(db, p), touchKey: (id: number) => touchKey(db, id), postPeerMessage: (k: number, b: string, i: string | null) => postPeerMessage(db, k, b, i), peerThread: (k: number, a?: number) => peerThread(db, k, a) };
  const limiters = { reads: new RateLimiter(), badAuth: new RateLimiter() };
  return {
    peers: peerApi({ store, limiters, basePath: "/admin", armataBattleMinutes: async () => null }),
    armata: armataApi({ store, limiters, basePath: "/admin", armataLimiter: new RateLimiter(), jobs: new FrontierJobs({ secret: Buffer.alloc(32, 1) }), ready: async () => (await armataDbState(db)).grants, dir: () => "/nonexistent-armata-test-dir", log: () => {} }),
  };
};
const ask = (key: string, path = "/api/peer/armata/t1/v1/status") => new Request(`http://localhost${path}`, { headers: { "x-api-key": key } });

describe("the Armata bridge's database", { skip: !URL && "no ARMATA_TEST_DATABASE_URL" }, () => {
  let pool: Pool;
  let db: Db;
  const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as T[];
  before(() => {
    pool = new Pool({ connectionString: URL, max: 4 });
    db = drizzle(pool, { schema });
  });
  after(async () => {
    await pool?.end();
  });
  beforeEach(async () => {
    await q("delete from armata_events; delete from peer_messages; delete from peer_keys");
  });

  it("0051 ran: the grant's column and the activity's table", async () => {
    assert.deepEqual(await armataDbState(db), { grants: true, events: true });
  });

  it("a grant set by name on a live key, read back through the key the API finds; none is null (nothing); the scope apart", async () => {
    const { row } = await createKey(db, { name: "ana" });
    assert.equal(row.armataGrant, null);
    assert.deepEqual(await setScope(db, "ana", "armata", true), ["armata"]);
    const g = { workers: ["t1"], calls: "status" as const };
    assert.deepEqual((await setArmataGrant(db, "ana", g))?.armataGrant, g);
    assert.deepEqual(parseArmataGrant((await keyByPublicId(db, row.publicId))?.armataGrant), g);
    assert.deepEqual((await listKeys(db)).map((k) => [k.name, k.scopes, k.armataGrant, k.frontierGrant]), [["ana", ["armata"], g, null]]);
    assert.equal((await setArmataGrant(db, "ana", null))?.armataGrant, null);
    assert.equal(await setArmataGrant(db, "nobody", g), null);
    await revokeKey(db, "ana");
    assert.equal(await setArmataGrant(db, "ana", g), null);
  });

  it("the routes on it: a key with the scope and no grant gets nothing (not configured here: 503 before any worker); without the scope 403", async () => {
    const { key } = await createKey(db, { name: "bea" });
    const r = routes(db);
    assert.equal((await r.armata.call(ask(key), "t1", "status")).status, 403);
    await setScope(db, "bea", "armata", true);
    const res = await r.armata.call(ask(key), "t1", "status");
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, "not_configured");
    const about = await (await r.peers.about(ask(key, "/api/peer"))).json();
    assert.deepEqual(about.armata.grant, { workers: "none", calls: "status only" });
  });

  it("the activity: rows without bodies, latest first, trimmed past 2,000, a key's name kept after it goes; the frontier bridge's shape", async () => {
    const { row } = await createKey(db, { name: "ana" });
    await recordArmataEvent(db, { keyId: row.id, keyName: "ana", server: "t1", op: "battle (async)", status: null, code: "started", ms: null });
    await recordArmataEvent(db, { keyId: row.id, keyName: "ana", server: "t1", op: "battle (async)", status: 504, code: "upstream_timeout", ms: 1800000 });
    assert.deepEqual(
      (await recentArmataEvents(db)).map((e) => [e.keyName, e.server, e.op, e.status, e.code, e.ms]),
      [
        ["ana", "t1", "battle (async)", 504, "upstream_timeout", 1800000],
        ["ana", "t1", "battle (async)", null, "started", null],
      ],
    );
    const cols = async (t: string) => (await q<{ column_name: string; data_type: string }>("select column_name, data_type from information_schema.columns where table_name = $1 order by ordinal_position", [t])).map((c) => `${c.column_name}:${c.data_type}`);
    assert.deepEqual(await cols("armata_events"), await cols("frontier_events"));
    await q("delete from peer_keys where id = $1", [row.id]);
    assert.deepEqual((await recentArmataEvents(db)).map((e) => [e.keyId, e.keyName]), [[null, "ana"], [null, "ana"]]);
    await q("insert into armata_events (id, op) values (50, 'old'), (99, 'old')");
    await q("select setval(pg_get_serial_sequence('armata_events', 'id'), $1)", [ARMATA_EVENTS_KEPT + 99]);
    await recordArmataEvent(db, { keyId: null, keyName: null, server: null, op: "status", status: 502, code: null, ms: 1 });
    assert.deepEqual((await recentArmataEvents(db, 1000)).filter((e) => e.op === "old").map((e) => e.id), []);
  });
});

describe("the Armata bridge on a database before 0051", { skip: !PRE && "no ARMATA_TEST_PRE_DATABASE_URL" }, () => {
  let pool: Pool;
  let db: Db;
  before(async () => {
    pool = new Pool({ connectionString: PRE, max: 4 });
    db = drizzle(pool, { schema });
    await pool.query("delete from peer_messages; delete from peer_keys");
  });
  after(async () => {
    await pool?.end();
  });

  it("keys as before, no grant read; the route 503 not_ready; a grant or the activity say not ready, naming 0051; GET /api/peer answers", async () => {
    assert.deepEqual(await armataDbState(db), { grants: false, events: false });
    const { key, row } = await createKey(db, { name: "ana" });
    assert.deepEqual(await setScope(db, "ana", "armata", true), ["armata"]);
    const k = await keyByPublicId(db, row.publicId);
    assert.deepEqual([k?.armataGrant, k?.frontierGrant, k?.scopes], [null, null, ["armata"]]);
    const n51 = (e: Error) => e instanceof PeerNotReady && /0051/.test(e.message);
    await assert.rejects(setArmataGrant(db, "ana", { workers: ["t1"], calls: "status" }), n51);
    await assert.rejects(recordArmataEvent(db, { keyId: row.id, keyName: "ana", server: "t1", op: "status", status: 502, code: null, ms: 1 }), n51);
    await assert.rejects(recentArmataEvents(db), n51);
    const r = routes(db);
    for (const res of [await r.armata.call(ask(key), "t1", "status"), await r.armata.pool(ask(key, "/api/peer/armata")), await r.armata.job(ask(key), "t1", "battle", "fj_x")]) {
      assert.equal(res.status, 503);
      assert.equal((await res.json()).error.code, "not_ready");
    }
    const about = await r.peers.about(ask(key, "/api/peer"));
    assert.equal(about.status, 200);
    assert.deepEqual((await about.json()).armata.grant, { workers: "none", calls: "status only" });
  });
});
