// The scan lock on a throwaway Postgres: RENAME_TEST_DATABASE_URL (skipped without it).
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { Pool } from "pg";

import { SCAN_LOCK_KEY, ScanBusy, tryScanLock, withScanLock } from "./scan-lock";

const URL = process.env.RENAME_TEST_DATABASE_URL;
const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
};
const tick = (ms = 80) => new Promise((r) => setTimeout(r, ms));

describe("the scan lock", { skip: !URL && "no RENAME_TEST_DATABASE_URL" }, () => {
  let pool: Pool;
  let other: Pool; // another process's pool
  before(() => {
    pool = new Pool({ connectionString: URL, max: 5 });
    other = new Pool({ connectionString: URL, max: 2 });
  });
  after(async () => {
    await pool.end();
    await other.end();
  });

  it("a rename refuses, in words, while a scan is running; and goes ahead after", async () => {
    const g = gate();
    const scan = withScanLock(pool, () => g.p);
    await tick();
    await assert.rejects(() => tryScanLock(pool, async () => "renamed"), (e: Error) => e instanceof ScanBusy && /scan of the projects is running/.test(e.message));
    g.open();
    await scan;
    assert.equal(await tryScanLock(pool, async () => "renamed"), "renamed");
  });

  it("a scan waits while a rename runs, and starts when it is done", async () => {
    const g = gate();
    const log: string[] = [];
    const rename = tryScanLock(pool, async () => {
      log.push("rename starts");
      await g.p;
      log.push("rename ends");
    });
    await tick();
    const scan = withScanLock(pool, async () => void log.push("scan starts"));
    await tick();
    assert.deepEqual(log, ["rename starts"], "the scan has not started");
    g.open();
    await Promise.all([rename, scan]);
    assert.deepEqual(log, ["rename starts", "rename ends", "scan starts"]);
  });

  it("scans don't overlap each other", async () => {
    const log: string[] = [];
    const g = gate();
    const a = withScanLock(pool, async () => (log.push("a in"), await g.p, log.push("a out")));
    const b = withScanLock(pool, async () => (log.push("b in"), log.push("b out")));
    await tick();
    assert.deepEqual(log, ["a in"]);
    g.open();
    await Promise.all([a, b]);
    assert.deepEqual(log, ["a in", "a out", "b in", "b out"]);
  });

  it("another process holding it (the dev admin's scan): the rename refuses, a scan waits for its release", async () => {
    const c = await other.connect();
    await c.query("select pg_advisory_lock($1)", [SCAN_LOCK_KEY]);
    try {
      await assert.rejects(() => tryScanLock(pool, async () => 1), ScanBusy);
      let ran = false;
      const scan = withScanLock(pool, async () => void (ran = true));
      await tick(150);
      assert.equal(ran, false, "the scan waits");
      await c.query("select pg_advisory_unlock($1)", [SCAN_LOCK_KEY]);
      await scan;
      assert.equal(ran, true);
    } finally {
      c.release();
    }
  });

  it("the rename holds it across processes: a scan elsewhere waits for it", async () => {
    const g = gate();
    const rename = tryScanLock(pool, () => g.p);
    await tick();
    const c = await other.connect();
    try {
      assert.equal((await c.query("select pg_try_advisory_lock($1) as ok", [SCAN_LOCK_KEY])).rows[0].ok, false);
      g.open();
      await rename;
      assert.equal((await c.query("select pg_try_advisory_lock($1) as ok", [SCAN_LOCK_KEY])).rows[0].ok, true, "released at the end");
      await c.query("select pg_advisory_unlock($1)", [SCAN_LOCK_KEY]);
    } finally {
      c.release();
    }
  });

  it("is let go when the work throws, and the error is the work's", async () => {
    await assert.rejects(() => withScanLock(pool, async () => { throw new Error("scan broke"); }), /scan broke/);
    await assert.rejects(() => tryScanLock(pool, async () => { throw new Error("rename broke"); }), /rename broke/);
    assert.equal(await tryScanLock(pool, async () => "free"), "free");
  });
});
