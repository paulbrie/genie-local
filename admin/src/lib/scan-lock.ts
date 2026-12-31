// One lock between the scan and the project rename (T-147). A scan reads every folder first (seconds: git runs in
// each), then upserts and prunes by what it read; a rename that commits in between makes the scan insert an empty
// project under the old name and archive the renamed one, tickets and all (and getArchivedSlugs then hides it from
// every later scan). So scanAndPersist (collect, persist, prune), rescanProject and the rename (checks, rows, folder)
// never overlap:
//   - in this process: a promise chain on globalThis (each route is its own bundle, as the other singletons here);
//   - across processes (the dev admin shares the database): a Postgres advisory lock, `pg_advisory_lock` by the scan
//     (it waits), `pg_try_advisory_lock` by the rename (it refuses with ScanBusy), on one dedicated connection held
//     for the whole run and released in a finally (a connection that dies lets go of it too).
// No "server-only" and the pool handed in, so scan-lock.test.ts runs it on a throwaway Postgres.

import type { Pool, PoolClient } from "pg";

/** The advisory lock's key (arbitrary, fixed: "T-147"). */
export const SCAN_LOCK_KEY = 147_000_001;

/** A scan holds the lock, so the rename can't go ahead now. */
export class ScanBusy extends Error {
  constructor() {
    super("A scan of the projects is running (the dashboard's Rescan, or the dev admin's): try again in a few seconds.");
  }
}

type State = { tail: Promise<void>; held: number };
const g = globalThis as unknown as { __scanLock?: State };
const state = (): State => (g.__scanLock ??= { tail: Promise.resolve(), held: 0 });

async function unlock(client: PoolClient): Promise<void> {
  try {
    await client.query("select pg_advisory_unlock($1)", [SCAN_LOCK_KEY]);
    client.release();
  } catch (e) {
    client.release(e instanceof Error ? e : new Error(String(e))); // the connection is dropped, and with it the lock
  }
}

/** Runs `fn` holding the lock; waits for whoever has it. For scans. */
export async function withScanLock<T>(pool: Pool, fn: () => Promise<T>): Promise<T> {
  const s = state();
  s.held++;
  const prev = s.tail;
  let done!: () => void;
  s.tail = new Promise<void>((r) => (done = r));
  try {
    await prev;
    const client = await pool.connect();
    try {
      await client.query("select pg_advisory_lock($1)", [SCAN_LOCK_KEY]);
    } catch (e) {
      client.release(e instanceof Error ? e : new Error(String(e)));
      throw e;
    }
    try {
      return await fn();
    } finally {
      await unlock(client);
    }
  } finally {
    s.held--;
    done();
  }
}

/** Runs `fn` holding the lock, or throws ScanBusy at once when a scan (here or elsewhere) has it or is waiting for it. For the rename. */
export async function tryScanLock<T>(pool: Pool, fn: () => Promise<T>): Promise<T> {
  const s = state();
  if (s.held > 0) throw new ScanBusy();
  s.held++;
  const prev = s.tail; // (settled: nobody held it)
  let done!: () => void;
  s.tail = new Promise<void>((r) => (done = r));
  try {
    await prev;
    const client = await pool.connect();
    let ok = false;
    try {
      ok = (await client.query("select pg_try_advisory_lock($1) as ok", [SCAN_LOCK_KEY])).rows[0]?.ok === true;
    } catch (e) {
      client.release(e instanceof Error ? e : new Error(String(e)));
      throw e;
    }
    if (!ok) {
      client.release();
      throw new ScanBusy();
    }
    try {
      return await fn();
    } finally {
      await unlock(client);
    }
  } finally {
    s.held--;
    done();
  }
}
