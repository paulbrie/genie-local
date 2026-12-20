// The working threads' lines in the database (doing-store.ts), on a throwaway Postgres: CHIEF_DOING_TEST_DATABASE_URL,
// migrated (all of drizzle/), and CHIEF_DOING_PRE_DATABASE_URL, migrated up to 0055 only (a build live before 0056).
// Skipped without them. Never point them at a database that matters: the tests delete what they find. Two admins
// asking at once (the claim, by the database's clock), the day's cap, a line kept and its material, the chief's latest
// messages; and before 0056, "not ready" in words.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "../../db/schema";
import { callsToday, chiefLatest, claimDoing, doingRows, DoingNotReady, noteSeen, recordDoing, reserveCall } from "./doing-store";
import type { Db } from "./store";

const URL = process.env.CHIEF_DOING_TEST_DATABASE_URL;
const PRE = process.env.CHIEF_DOING_PRE_DATABASE_URL;

describe("the working threads' lines in the database", { skip: !URL && "no CHIEF_DOING_TEST_DATABASE_URL" }, () => {
  let pool: Pool;
  let db: Db;
  let thread = 0;
  const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as T[];

  before(() => {
    pool = new Pool({ connectionString: URL, max: 6 });
    db = drizzle(pool, { schema }) as unknown as Db;
  });
  after(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await q("delete from chief_doing_days");
    await q("delete from chief_messages");
    await q("delete from chief_threads");
    [{ id: thread }] = await q<{ id: number }>("insert into chief_threads (title, origin) values ('Robotic arm in 3D', 'chief') returning id");
  });

  it("claims a thread for one admin at a time, by the database's clock, and again 3 minutes on", async () => {
    const both = await Promise.all([claimDoing(db, thread, "h1"), claimDoing(db, thread, "h1")]);
    assert.deepEqual(both.sort(), [false, true]);
    assert.equal(await claimDoing(db, thread, "h2"), false);
    await q("update chief_doing set tried_at = now() - interval '171 seconds' where thread_id = $1", [thread]);
    assert.equal(await claimDoing(db, thread, "h2"), true);
    const r = (await doingRows(db, [thread])).get(thread)!;
    assert.deepEqual([r.hash, r.seenHash, r.outcome, r.line], ["h2", "h2", "asking", null]);
  });

  it("keeps Muse's line with the material it was written from; a failure keeps the line it had", async () => {
    await claimDoing(db, thread, "h1");
    await recordDoing(db, thread, { outcome: "ok", line: "Training stage 3 on seed 2", tokensIn: 500, tokensOut: 40 });
    let r = (await doingRows(db, [thread])).get(thread)!;
    assert.deepEqual([r.outcome, r.line, r.lineHash, r.why], ["ok", "Training stage 3 on seed 2", "h1", null]);
    assert.ok(r.madeAt);
    await noteSeen(db, thread, "h2");
    await q("update chief_doing set tried_at = now() - interval '4 minutes' where thread_id = $1", [thread]);
    await claimDoing(db, thread, "h2");
    await recordDoing(db, thread, { outcome: "invalid", why: "markdown" });
    r = (await doingRows(db, [thread])).get(thread)!;
    assert.deepEqual([r.outcome, r.why, r.line, r.lineHash, r.hash, r.seenHash], ["invalid", "markdown", "Training stage 3 on seed 2", "h1", "h2", "h2"]);
    // (the database keeps a line to 90 characters whatever is handed in)
    await recordDoing(db, thread, { outcome: "ok", line: "x".repeat(120) });
    assert.equal((await doingRows(db, [thread])).get(thread)!.line!.length, 90);
    // (a thread deleted takes its row)
    await q("delete from chief_threads where id = $1", [thread]);
    assert.equal((await doingRows(db, [thread])).size, 0);
  });

  it("counts the day's calls under the cap, all admins together, with their tokens", async () => {
    const got = await Promise.all(Array.from({ length: 5 }, () => reserveCall(db, 3)));
    assert.deepEqual(got.filter((x) => x !== null).sort(), [1, 2, 3]);
    assert.equal(got.filter((x) => x === null).length, 2);
    assert.equal(await reserveCall(db, 0), null);
    await claimDoing(db, thread, "h1");
    await recordDoing(db, thread, { outcome: "ok", line: "Training stage 3", tokensIn: 500, tokensOut: 40 });
    await recordDoing(db, thread, { outcome: "failed", why: "the pod is down", tokensIn: 7, tokensOut: 0 });
    assert.deepEqual(await callsToday(db), { calls: 3, tokensIn: 507, tokensOut: 40 });
  });

  it("gives the chief's latest messages in a thread, its own words only, oldest first", async () => {
    for (const [author, body] of [
      ["chief", "one"],
      ["user", "a person's words"],
      ["chief", "two"],
      ["chief", "three"],
    ])
      await q("insert into chief_messages (thread_id, author, kind, body) values ($1, $2, 'text', $3)", [thread, author, body]);
    await q("insert into chief_messages (thread_id, author, kind, body) values ($1, 'system', 'event', 'Staff x is running')", [thread]);
    assert.deepEqual(await chiefLatest(db, thread), ["two", "three"]);
  });
});

describe("before migration 0056", { skip: !PRE && "no CHIEF_DOING_PRE_DATABASE_URL" }, () => {
  let pool: Pool;
  let db: Db;
  before(() => {
    pool = new Pool({ connectionString: PRE, max: 2 });
    db = drizzle(pool, { schema }) as unknown as Db;
  });
  after(async () => {
    await pool.end();
  });

  it("says it isn't ready, in words, for every read and write", async () => {
    for (const f of [() => doingRows(db, [1]), () => claimDoing(db, 1, "h"), () => reserveCall(db, 3), () => callsToday(db), () => recordDoing(db, 1, { outcome: "failed" }), () => noteSeen(db, 1, "h")])
      await assert.rejects(f(), (e) => e instanceof DoingNotReady && /migration 0056/.test(e.message));
  });
});
