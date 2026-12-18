// Peers, file transfers in the database (files-store.test.ts runs it on a throwaway Postgres): the transfers, their
// parts, the quotas counted under one lock, the states the sweeper moves them through, and the claim on telling the
// chief. No "server-only" import and the db handed in, as store.ts, so the tests and the CLI (scripts/peer-files.mts)
// give their own; the app's is in ./files-app.ts. SQL only, nothing declared in schema.ts: everything throws
// PeerNotReady("0046") while that migration hasn't run (a build live before it), which the API answers with 503.

import { sql, type SQL } from "drizzle-orm";

import { FILE_LIMITS, KEPT_STATES, OPEN_STATES, partsOf, quotaRefusal, REASONS, SENDING_STATES, type Announce, type FileState, type PeerFile, type Refusal } from "./files-core";
import { PeerError, PeerNotReady, type Db } from "./store";

const MIGRATION = "0046";

/** Postgres's error code, through Drizzle's wrapping. */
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
    if (["42P01", "42703"].includes(pgCode(e) ?? "")) throw new PeerNotReady(MIGRATION);
    throw e;
  }
}

async function rows<T>(db: Db, q: SQL): Promise<T[]> {
  return ((await db.execute(q)) as unknown as { rows: T[] }).rows;
}

const date = (v: unknown): Date | null => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(String(v)));
const states = (list: readonly FileState[]) => sql.join(list.map((s) => sql`${s}`), sql`, `);
const ms = (n: number) => `${n} milliseconds`;

type FileRow = {
  id: number;
  transfer_id: string;
  key_id: number;
  label: string;
  note: string | null;
  size: string | number;
  sha256: string;
  sha256_computed: string | null;
  part_size: number;
  parts_total: number;
  parts: number[] | null;
  state: FileState;
  reason: string | null;
  dir: string | null;
  created_at: Date;
  updated_at: Date;
  expires_at: Date;
  received_at: Date | null;
  verify_until: Date | null;
  accepted_at: Date | null;
  accepted_by: string | null;
  accepted_to: string | null;
  ended_at: Date | null;
  removed_at: Date | null;
  told_at: Date | null;
};

const COLUMNS = sql.raw(
  "f.id, f.transfer_id, f.key_id, f.label, f.note, f.size, f.sha256, f.sha256_computed, f.part_size, f.parts_total, f.parts, f.state, f.reason, f.dir, f.created_at, f.updated_at, f.expires_at, f.received_at, f.verify_until, f.accepted_at, f.accepted_by, f.accepted_to, f.ended_at, f.removed_at, f.told_at",
);

const fileOf = (r: FileRow): PeerFile => ({
  id: r.id,
  publicId: r.transfer_id,
  keyId: r.key_id,
  label: r.label,
  note: r.note,
  size: Number(r.size),
  sha256: r.sha256,
  sha256Computed: r.sha256_computed,
  partSize: r.part_size,
  partsTotal: r.parts_total,
  parts: (r.parts ?? []).map(Number).sort((a, b) => a - b),
  state: r.state,
  reason: r.reason,
  dir: r.dir,
  createdAt: date(r.created_at)!,
  updatedAt: date(r.updated_at)!,
  expiresAt: date(r.expires_at)!,
  receivedAt: date(r.received_at),
  verifyUntil: date(r.verify_until),
  acceptedAt: date(r.accepted_at),
  acceptedBy: r.accepted_by,
  acceptedTo: r.accepted_to,
  endedAt: date(r.ended_at),
  removedAt: date(r.removed_at),
  toldAt: date(r.told_at),
});

// ─── The peer's side (the API) ──────────────────────────────────────────────

export type AnnounceResult = { kind: "announced"; file: PeerFile } | { kind: "refused"; refusal: Refusal };

/**
 * A new transfer, if the key's open transfers and the bytes kept (the key's and everyone's) allow it, counted under
 * one lock so two at once can't both take the last room. `prepare` makes its folder and empty file inside the
 * transaction: if it throws, nothing is recorded.
 */
export async function announceFile(
  db: Db,
  keyId: number,
  a: Announce,
  publicId: string,
  dirOf: (publicId: string) => string,
  prepare: (dir: string) => Promise<void>,
): Promise<AnnounceResult> {
  return ready(() =>
    db.transaction(async (tx) => {
      const t = tx as unknown as Db;
      await t.execute(sql`select pg_advisory_xact_lock(hashtext('peer_files'))`);
      const [u] = await rows<{ open_for_key: number; kept_for_key: string | null; kept_all: string | null }>(
        t,
        sql`select count(*) filter (where key_id = ${keyId} and state in (${states(OPEN_STATES)}))::int as open_for_key,
                   coalesce(sum(size) filter (where key_id = ${keyId}), 0) as kept_for_key,
                   coalesce(sum(size), 0) as kept_all
            from peer_files where state in (${states(KEPT_STATES)})`,
      );
      const refusal = quotaRefusal({ openForKey: u.open_for_key, keptForKey: Number(u.kept_for_key ?? 0), keptAll: Number(u.kept_all ?? 0) }, a.size);
      if (refusal) return { kind: "refused" as const, refusal };
      const dir = dirOf(publicId);
      const [r] = await rows<FileRow>(
        t,
        sql`insert into peer_files as f (transfer_id, key_id, label, note, size, sha256, part_size, parts_total, dir, expires_at)
            values (${publicId}, ${keyId}, ${a.label}, ${a.note}, ${a.size}, ${a.sha256}, ${a.partSize}, ${partsOf(a.size, a.partSize)}, ${dir},
                    now() + ${ms(FILE_LIMITS.unfinishedMs)}::interval)
            returning ${COLUMNS}`,
      );
      await prepare(dir);
      return { kind: "announced" as const, file: fileOf(r) };
    }),
  );
}

/** One of the key's transfers by its id: another key's is null (a 404). */
export async function fileOfKey(db: Db, keyId: number, publicId: string): Promise<PeerFile | null> {
  return ready(async () => {
    const [r] = await rows<FileRow>(db, sql`select ${COLUMNS} from peer_files f where f.transfer_id = ${publicId} and f.key_id = ${keyId}`);
    return r ? fileOf(r) : null;
  });
}

/** The key's transfers, latest first. */
export async function filesOfKey(db: Db, keyId: number, limit: number = FILE_LIMITS.listPage): Promise<PeerFile[]> {
  return ready(async () => (await rows<FileRow>(db, sql`select ${COLUMNS} from peer_files f where f.key_id = ${keyId} order by f.id desc limit ${limit}`)).map(fileOf));
}

/** Part `n` was written: noted (once), the transfer uploading. Null when it no longer takes parts (gone, being checked). */
export async function recordPart(db: Db, id: number, n: number): Promise<PeerFile | null> {
  return ready(async () => {
    const [r] = await rows<FileRow>(
      db,
      sql`update peer_files f set parts = case when ${n}::int = any(f.parts) then f.parts else array_append(f.parts, ${n}::int) end,
                 state = 'uploading', updated_at = now()
          where f.id = ${id} and f.state in (${states(SENDING_STATES)}) and ${n}::int >= 0 and ${n}::int < f.parts_total
          returning ${COLUMNS}`,
    );
    return r ? fileOf(r) : null;
  });
}

/** Claim the check: every part there and still taking parts. Null when another took it, or it isn't complete. */
export async function claimVerify(db: Db, id: number): Promise<PeerFile | null> {
  return ready(async () => {
    const [r] = await rows<FileRow>(
      db,
      sql`update peer_files f set state = 'verifying', verify_until = now() + ${ms(FILE_LIMITS.verifyClaimMs)}::interval, updated_at = now()
          where f.id = ${id} and f.state in (${states(SENDING_STATES)}) and cardinality(f.parts) = f.parts_total
          returning ${COLUMNS}`,
    );
    return r ? fileOf(r) : null;
  });
}

/** A check given up (parts still being written, an error): uploading again, to be completed again. */
export async function releaseVerify(db: Db, id: number): Promise<void> {
  await ready(() => db.execute(sql`update peer_files set state = 'uploading', verify_until = null, updated_at = now() where id = ${id} and state = 'verifying'`));
}

export type VerifyOutcome ={ state: "received"; computed: string } | { state: "rejected"; computed: string | null; reason: string };

/** The check's end: received (the file kept), or rejected with the reason (its bytes discarded by the caller). */
export async function finishVerify(db: Db, id: number, o: VerifyOutcome): Promise<PeerFile | null> {
  return ready(async () => {
    const [r] = await rows<FileRow>(
      db,
      o.state === "received"
        ? sql`update peer_files f set state = 'received', sha256_computed = ${o.computed}, received_at = now(), verify_until = null, updated_at = now()
              where f.id = ${id} and f.state = 'verifying' returning ${COLUMNS}`
        : sql`update peer_files f set state = 'rejected', sha256_computed = ${o.computed}, reason = ${o.reason}, verify_until = null, ended_at = now(), updated_at = now()
              where f.id = ${id} and f.state = 'verifying' returning ${COLUMNS}`,
    );
    return r ? fileOf(r) : null;
  });
}

/** The peer drops one of its transfers not yet accepted nor being checked. Null when it can't (the caller says why). */
export async function peerDeleteFile(db: Db, keyId: number, publicId: string): Promise<PeerFile | null> {
  return ready(async () => {
    const [r] = await rows<FileRow>(
      db,
      sql`update peer_files f set state = 'deleted', reason = ${REASONS.deletedByPeer}, ended_at = now(), updated_at = now()
          where f.transfer_id = ${publicId} and f.key_id = ${keyId} and f.state in ('announced', 'uploading', 'received')
          returning ${COLUMNS}`,
    );
    return r ? fileOf(r) : null;
  });
}

/** Its bytes are gone from quarantine. */
export async function markRemoved(db: Db, id: number): Promise<void> {
  await ready(() => db.execute(sql`update peer_files set removed_at = now() where id = ${id} and removed_at is null`));
}

// ─── The sweeper ────────────────────────────────────────────────────────────

/** Unfinished past their 24 hours: now expired (their bytes for the caller to remove). */
export async function expireUnfinished(db: Db): Promise<PeerFile[]> {
  return ready(async () =>
    (
      await rows<FileRow>(
        db,
        sql`update peer_files f set state = 'expired', reason = ${REASONS.expired}, ended_at = now(), updated_at = now()
            where f.state in (${states(SENDING_STATES)}) and f.expires_at <= now() returning ${COLUMNS}`,
      )
    ).map(fileOf),
  );
}

/** Checks that never ended (the admin restarted in one): back to uploading, every part there, to be completed again. */
export async function releaseStuckVerify(db: Db): Promise<number> {
  return ready(async () => (await rows(db, sql`update peer_files set state = 'uploading', verify_until = null, updated_at = now() where state = 'verifying' and verify_until <= now() returning id`)).length);
}

/** Received 30 days ago and nobody accepted them: now deleted, saying so (their bytes for the caller to remove). */
export async function dropUnaccepted(db: Db): Promise<PeerFile[]> {
  return ready(async () =>
    (
      await rows<FileRow>(
        db,
        sql`update peer_files f set state = 'deleted', reason = ${REASONS.unaccepted}, ended_at = now(), updated_at = now()
            where f.state = 'received' and f.received_at <= now() - ${ms(FILE_LIMITS.unacceptedMs)}::interval returning ${COLUMNS}`,
      )
    ).map(fileOf),
  );
}

/** Ended transfers whose bytes are still to be removed (a removal that failed is tried again). */
export async function leftovers(db: Db): Promise<PeerFile[]> {
  return ready(async () =>
    (await rows<FileRow>(db, sql`select ${COLUMNS} from peer_files f where f.state in ('accepted', 'rejected', 'expired', 'deleted') and f.removed_at is null and f.dir is not null order by f.id limit 200`)).map(fileOf),
  );
}

// ─── Telling the chief ──────────────────────────────────────────────────────

/** How long a claim on telling the chief about a key's files holds. */
export const FILE_NUDGE_CLAIM_MS = 60_000;

export type FilesToTell = { keyId: number; name: string; ids: number[] };

/**
 * The live keys (not revoked, paused or expired) with received files the chief wasn't told of, whose last line is 2
 * minutes old or more, and that nobody is telling now.
 */
export async function dueToTell(db: Db): Promise<FilesToTell[]> {
  return ready(async () => {
    const list = await rows<{ key_id: number; name: string; ids: number[] }>(
      db,
      sql`select k.id as key_id, k.name, array_agg(f.id order by f.id) as ids
          from peer_files f join peer_keys k on k.id = f.key_id left join peer_file_delivery d on d.key_id = k.id
          where f.state = 'received' and f.told_at is null
            and k.revoked_at is null and not k.paused and (k.expires_at is null or k.expires_at > now())
            and (d.nudged_at is null or d.nudged_at <= now() - ${ms(FILE_LIMITS.nudgeEveryMs)}::interval)
            and (d.nudge_until is null or d.nudge_until < now())
          group by k.id, k.name order by min(f.id) limit 50`,
    );
    return list.map((r) => ({ keyId: r.key_id, name: r.name, ids: r.ids.map(Number) }));
  });
}

/** Claim telling the chief about a key's files: by the database's clock, so two admins never both type it. */
export async function claimFileNudge(db: Db, keyId: number): Promise<boolean> {
  return ready(async () => {
    await db.execute(sql`insert into peer_file_delivery (key_id) values (${keyId}) on conflict (key_id) do nothing`);
    return (
      (
        await rows(
          db,
          sql`update peer_file_delivery set nudge_until = now() + ${ms(FILE_NUDGE_CLAIM_MS)}::interval
              where key_id = ${keyId} and (nudge_until is null or nudge_until < now())
                and (nudged_at is null or nudged_at <= now() - ${ms(FILE_LIMITS.nudgeEveryMs)}::interval)
              returning key_id`,
        )
      ).length > 0
    );
  });
}

/** The line was typed: those files are told, and the next line waits 2 minutes. */
export async function fileNudgeDone(db: Db, keyId: number, ids: number[]): Promise<void> {
  await ready(() =>
    db.transaction(async (tx) => {
      const t = tx as unknown as Db;
      if (ids.length) await t.execute(sql`update peer_files set told_at = now() where key_id = ${keyId} and told_at is null and id in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`);
      await t.execute(sql`update peer_file_delivery set nudged_at = now(), nudge_until = null, nudge_error = null where key_id = ${keyId}`);
    }),
  );
}

/** It couldn't be typed (no chief, a prompt on its screen): free to try again at the next sweep, the reason kept. */
export async function fileNudgeFailed(db: Db, keyId: number, why: string): Promise<void> {
  await ready(() => db.execute(sql`update peer_file_delivery set nudge_until = null, nudge_error = ${why.slice(0, 300)} where key_id = ${keyId}`));
}

// ─── The chief's side (the CLI) ─────────────────────────────────────────────

export type ChiefFile = PeerFile & { name: string; keyState: "live" | "paused" | "revoked" | "expired" };

const keyStateSql = sql.raw(
  "case when k.revoked_at is not null then 'revoked' when k.expires_at is not null and k.expires_at <= now() then 'expired' when k.paused then 'paused' else 'live' end",
);

/** Transfers with their peer's name: those not ended (received first), or all of them with `all`, the latest 200. */
export async function listForChief(db: Db, all = false): Promise<ChiefFile[]> {
  return ready(async () => {
    const list = await rows<FileRow & { name: string; key_state: ChiefFile["keyState"] }>(
      db,
      sql`select ${COLUMNS}, k.name, ${keyStateSql} as key_state from peer_files f join peer_keys k on k.id = f.key_id
          ${all ? sql`` : sql`where f.state in (${states(KEPT_STATES)})`}
          order by (f.state = 'received') desc, f.id desc limit 200`,
    );
    return list.map((r) => ({ ...fileOf(r), name: r.name, keyState: r.key_state }));
  });
}

/** One transfer by its number (#12) or its id (pf_…), with its peer's name. */
export async function fileForChief(db: Db, ref: string): Promise<ChiefFile | null> {
  const t = ref.trim().replace(/^#/, "");
  const where = /^\d{1,10}$/.test(t) ? sql`f.id = ${Number(t)}` : /^pf_[a-z2-7]{20}$/.test(t) ? sql`f.transfer_id = ${t}` : null;
  if (!where) throw new PeerError(`"${ref.slice(0, 40)}" is neither a file's number nor its id (pf_…).`);
  return ready(async () => {
    const [r] = await rows<FileRow & { name: string; key_state: ChiefFile["keyState"] }>(
      db,
      sql`select ${COLUMNS}, k.name, ${keyStateSql} as key_state from peer_files f join peer_keys k on k.id = f.key_id where ${where}`,
    );
    return r ? { ...fileOf(r), name: r.name, keyState: r.key_state } : null;
  });
}

/** Accepted: copied to `to` by `by`. Null when it wasn't `received` any more (deleted or swept meanwhile). */
export async function markAccepted(db: Db, id: number, by: string, to: string): Promise<PeerFile | null> {
  return ready(async () => {
    const [r] = await rows<FileRow>(
      db,
      sql`update peer_files f set state = 'accepted', accepted_at = now(), accepted_by = ${by}, accepted_to = ${to}, ended_at = now(), updated_at = now()
          where f.id = ${id} and f.state = 'received' returning ${COLUMNS}`,
    );
    return r ? fileOf(r) : null;
  });
}

/** The API's and the sweeper's store (files.ts' PeerFilesStore, files-sweep.ts' PeerFilesSweepStore) on a db. */
export function filesStoreOn(db: Db) {
  return {
    announce: (keyId: number, a: Announce, publicId: string, dirOf: (publicId: string) => string, prepare: (dir: string) => Promise<void>) => announceFile(db, keyId, a, publicId, dirOf, prepare),
    fileOf: (keyId: number, publicId: string) => fileOfKey(db, keyId, publicId),
    filesOf: (keyId: number) => filesOfKey(db, keyId),
    recordPart: (id: number, n: number) => recordPart(db, id, n),
    claimVerify: (id: number) => claimVerify(db, id),
    releaseVerify: (id: number) => releaseVerify(db, id),
    finishVerify: (id: number, o: VerifyOutcome) => finishVerify(db, id, o),
    peerDelete: (keyId: number, publicId: string) => peerDeleteFile(db, keyId, publicId),
    markRemoved: (id: number) => markRemoved(db, id),
    expireUnfinished: () => expireUnfinished(db),
    releaseStuck: () => releaseStuckVerify(db),
    dropUnaccepted: () => dropUnaccepted(db),
    leftovers: () => leftovers(db),
    dueToTell: () => dueToTell(db),
    claimTell: (keyId: number) => claimFileNudge(db, keyId),
    told: (keyId: number, ids: number[]) => fileNudgeDone(db, keyId, ids),
    tellFailed: (keyId: number, why: string) => fileNudgeFailed(db, keyId, why),
  };
}

/**
 * Rejected (`reject`, the chief's words as the reason, checked by the caller) or deleted (`delete`) by this server:
 * from any state but accepted or ended. Null when it can't.
 */
export async function chiefEnd(db: Db, id: number, how: { state: "rejected"; why: string } | { state: "deleted" }): Promise<PeerFile | null> {
  const reason = how.state === "rejected" ? REASONS.rejectedHere(how.why) : REASONS.deletedHere;
  return ready(async () => {
    const [r] = await rows<FileRow>(
      db,
      sql`update peer_files f set state = ${how.state}, reason = ${reason}, verify_until = null, ended_at = now(), updated_at = now()
          where f.id = ${id} and f.state in (${states(KEPT_STATES)}) returning ${COLUMNS}`,
    );
    return r ? fileOf(r) : null;
  });
}
