// The Chief of Staff page's attachments, the database (attach-store.test.ts on a throwaway Postgres): one row per
// attachment in chief_attachments (migration 0048; files that are no picture or video, kind 'file', from 0049), SQL
// with the db handed in as chat-store.ts, AttachNotReady while 0048 hasn't run and FilesNotReady for a file while 0049
// hasn't. A row never holds a path: the file is <store>/<public_id>.<ext> (attach-disk.ts).
// The chief's attachments are written with its message (insertChiefAttachments, in chat-store's transaction); a
// person's arrive first as uploads and are claimed by their message (claimUploads, the same way).

import { sql, type SQL } from "drizzle-orm";

import { ATTACH_LIMITS, type AttachKind, type AttachMime, type AttachmentView, type Evictable } from "./attach-core";
import type { StoredFile } from "./attach-disk";
import { ChatError, type Writer } from "./chat-store";
import { ChiefNotReady, type Db } from "./store";

/** Migration 0048 hasn't run: there's no attachments' table. A ChiefNotReady, so the chat's catches hold. */
export class AttachNotReady extends ChiefNotReady {
  constructor() {
    super();
    this.message = "Attachments in the Chief of Staff's chat aren't ready on this server: their database change (migration 0048) hasn't run yet.";
  }
}

/**
 * Migration 0049 hasn't run: the table takes pictures and videos only. They work as before; a file that is no picture
 * or video is refused with this. A ChiefNotReady, so the chat's catches hold.
 */
export class FilesNotReady extends ChiefNotReady {
  constructor() {
    super();
    this.message = "Files other than pictures and videos aren't ready on this server yet: their database change (migration 0049) hasn't run. Pictures and videos work.";
  }
}

/** The Postgres error's code and constraint, through the wrappers drizzle puts around it. */
function pgError(e: unknown): { code?: string; constraint?: string } {
  let x = e as { code?: unknown; constraint?: unknown; cause?: unknown } | undefined;
  for (let i = 0; i < 4 && x; i++) {
    if (typeof x.code === "string" && /^[0-9A-Z]{5}$/.test(x.code)) return { code: x.code, constraint: typeof x.constraint === "string" ? x.constraint : undefined };
    x = x.cause as typeof x;
  }
  return {};
}

async function ready<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    const { code, constraint } = pgError(e);
    if (code === "42P01" || code === "42703") throw new AttachNotReady();
    // (a file on a database before 0049: its checks name pictures' and videos' kinds and extensions only)
    if (code === "23514" && (constraint === "chief_attachments_kind" || constraint === "chief_attachments_ext")) throw new FilesNotReady();
    throw e;
  }
}

async function rows<T>(db: Db, q: SQL): Promise<T[]> {
  return ((await db.execute(q)) as unknown as { rows: T[] }).rows;
}

const date = (v: unknown): Date | null => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(String(v)));

export type AttachState = "uploading" | "ready" | "removed";

export type Attachment = {
  id: number;
  publicId: string;
  messageId: number | null;
  position: number;
  origin: "chief" | "user";
  bySubject: string | null;
  byUserId: number | null;
  byName: string | null;
  byAdmin: boolean | null;
  label: string;
  kind: AttachKind | null;
  mime: AttachMime | null;
  ext: string | null;
  size: number;
  sha256: string | null;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  state: AttachState;
  partSize: number | null;
  partsTotal: number | null;
  parts: number[];
  removedWhy: string | null;
  createdAt: Date;
  readyAt: Date | null;
  removedAt: Date | null;
};

type Row = {
  id: number;
  public_id: string;
  message_id: number | null;
  position: number;
  origin: "chief" | "user";
  by_subject: string | null;
  by_user_id: number | null;
  by_name: string | null;
  by_admin: boolean | null;
  label: string;
  kind: AttachKind | null;
  mime: AttachMime | null;
  ext: string | null;
  size: string | number;
  sha256: string | null;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  state: AttachState;
  part_size: number | null;
  parts_total: number | null;
  parts: number[] | null;
  removed_why: string | null;
  created_at: Date;
  ready_at: Date | null;
  removed_at: Date | null;
};

const attachmentOf = (r: Row): Attachment => ({
  id: r.id,
  publicId: r.public_id,
  messageId: r.message_id,
  position: r.position,
  origin: r.origin,
  bySubject: r.by_subject,
  byUserId: r.by_user_id,
  byName: r.by_name,
  byAdmin: r.by_admin,
  label: r.label,
  kind: r.kind,
  mime: r.mime,
  ext: r.ext,
  size: Number(r.size),
  sha256: r.sha256,
  width: r.width,
  height: r.height,
  durationMs: r.duration_ms,
  state: r.state,
  partSize: r.part_size,
  partsTotal: r.parts_total,
  parts: (r.parts ?? []).map(Number),
  removedWhy: r.removed_why,
  createdAt: date(r.created_at)!,
  readyAt: date(r.ready_at),
  removedAt: date(r.removed_at),
});

/** As the page shows it (an upload under way isn't shown in a message: only ready and removed ones are). */
export const attachmentView = (a: Attachment): AttachmentView => ({
  id: a.publicId,
  kind: a.kind ?? "image",
  mime: a.mime ?? "image/png",
  label: a.label,
  size: a.size,
  width: a.width,
  height: a.height,
  durationMs: a.durationMs,
  state: a.state === "ready" ? "ready" : "removed",
});

/**
 * Whether this database takes files that are no picture or video (migration 0049): its check on the kind names 'file'
 * (or there is none). AttachNotReady before 0048.
 */
export async function filesReady(db: Db): Promise<boolean> {
  return ready(async () => {
    const [r] = await rows<{ def: string }>(
      db,
      sql`select pg_get_constraintdef(c.oid) as def from pg_constraint c where c.conrelid = 'chief_attachments'::regclass and c.conname = 'chief_attachments_kind'`,
    );
    return !r || r.def.includes("'file'");
  });
}

// ─── The chief's, with its message ──────────────────────────────────────────

/** The chief's attachments, copied into the store already, recorded with its message (in the caller's transaction). */
export async function insertChiefAttachments(t: Db, messageId: number, files: readonly StoredFile[]): Promise<void> {
  for (const [i, f] of files.entries()) {
    await ready(() =>
      t.execute(
        sql`insert into chief_attachments (public_id, message_id, position, origin, label, kind, mime, ext, size, sha256, width, height, duration_ms, state, ready_at)
            values (${f.id}, ${messageId}, ${i}, 'chief', ${f.label}, ${f.kind}, ${f.mime}, ${f.ext}, ${f.size}, ${f.sha256}, ${f.width}, ${f.height}, ${f.durationMs}, 'ready', now())`,
      ),
    );
  }
}

// ─── A person's uploads ─────────────────────────────────────────────────────

export async function createUpload(db: Db, input: { publicId: string; label: string; size: number; partSize: number; partsTotal: number; by: Writer }): Promise<Attachment> {
  return ready(async () => {
    const [r] = await rows<Row>(
      db,
      sql`insert into chief_attachments (public_id, origin, by_subject, by_user_id, by_name, by_admin, label, size, part_size, parts_total, state)
          values (${input.publicId}, 'user', ${input.by.subject}, ${input.by.userId}, ${input.by.name}, ${input.by.admin}, ${input.label}, ${input.size}, ${input.partSize}, ${input.partsTotal}, 'uploading')
          returning *`,
    );
    return attachmentOf(r);
  });
}

export async function getAttachment(db: Db, publicId: string): Promise<Attachment | null> {
  return ready(async () => {
    const [r] = await rows<Row>(db, sql`select * from chief_attachments where public_id = ${publicId}`);
    return r ? attachmentOf(r) : null;
  });
}

/** Part `n` arrived (again is the same): the parts received, in order. Only while uploading. */
export async function addPart(db: Db, publicId: string, n: number): Promise<number[]> {
  return ready(async () => {
    const [r] = await rows<{ parts: number[] }>(
      db,
      sql`update chief_attachments set parts = (select array_agg(distinct x order by x) from unnest(parts || ${n}::int) as x)
          where public_id = ${publicId} and state = 'uploading' returning parts`,
    );
    if (!r) throw new ChatError("That upload isn't under way any more.", 409);
    return (r.parts ?? []).map(Number);
  });
}

/** The upload checked and in the store: ready, with what its bytes are. Null when it wasn't uploading. */
export async function markUploadReady(db: Db, publicId: string, f: StoredFile): Promise<Attachment | null> {
  return ready(async () => {
    const [r] = await rows<Row>(
      db,
      sql`update chief_attachments set state = 'ready', ready_at = now(), kind = ${f.kind}, mime = ${f.mime}, ext = ${f.ext}, sha256 = ${f.sha256},
            width = ${f.width}, height = ${f.height}, duration_ms = ${f.durationMs}, size = ${f.size}
          where public_id = ${publicId} and state = 'uploading' returning *`,
    );
    return r ? attachmentOf(r) : null;
  });
}

/**
 * A person's message takes their uploads (in the caller's transaction): each must be theirs, ready, and not sent with
 * another message; else nothing is taken and the message isn't kept (a ChatError, 409).
 */
export async function claimUploads(t: Db, messageId: number, ids: readonly string[], subject: string): Promise<void> {
  for (const [i, id] of [...new Set(ids)].entries()) {
    const taken = await ready(() =>
      rows(
        t,
        sql`update chief_attachments set message_id = ${messageId}, position = ${i}
            where public_id = ${id} and by_subject = ${subject} and origin = 'user' and state = 'ready' and message_id is null returning id`,
      ),
    );
    if (!taken.length) throw new ChatError("An attachment isn't ready, isn't yours or was sent already: send the message again without it, or attach it anew.", 409);
  }
}

/** Uploads this person has under way (the limit of ATTACH_LIMITS.openUploadsPerPerson). */
export async function openUploads(db: Db, subject: string): Promise<number> {
  return ready(async () => (await rows<{ n: number }>(db, sql`select count(*)::int as n from chief_attachments where origin = 'user' and by_subject = ${subject} and state = 'uploading'`))[0].n);
}

/** Uploads this person started in the last `ms`. */
export async function uploadsSince(db: Db, subject: string, ms: number): Promise<number> {
  return ready(
    async () =>
      (await rows<{ n: number }>(db, sql`select count(*)::int as n from chief_attachments where origin = 'user' and by_subject = ${subject} and created_at > now() - ${`${ms} milliseconds`}::interval`))[0].n,
  );
}

/** Marks these removed (their files are the caller's to remove), saying why. */
export async function markRemoved(db: Db, publicIds: readonly string[], why: string): Promise<number> {
  if (!publicIds.length) return 0;
  return ready(
    async () =>
      (
        await rows(
          db,
          sql`update chief_attachments set state = 'removed', removed_at = now(), removed_why = ${why}, parts = '{}'
              where state <> 'removed' and public_id in (${sql.join(
                publicIds.map((x) => sql`${x}`),
                sql`, `,
              )}) returning id`,
        )
      ).length,
  );
}

// ─── Reading them with their messages ───────────────────────────────────────

/** The attachments of these messages, in their order (ready and removed ones). */
export async function attachmentsOfMessages(db: Db, messageIds: readonly number[]): Promise<Map<number, Attachment[]>> {
  const out = new Map<number, Attachment[]>();
  if (!messageIds.length) return out;
  const list = await ready(() =>
    rows<Row>(
      db,
      sql`select * from chief_attachments where state <> 'uploading' and message_id in (${sql.join(
        messageIds.map((n) => sql`${n}`),
        sql`, `,
      )}) order by message_id, position, id`,
    ),
  );
  for (const r of list) {
    const a = attachmentOf(r);
    out.set(a.messageId!, [...(out.get(a.messageId!) ?? []), a]);
  }
  return out;
}

// ─── Room and the sweeper ───────────────────────────────────────────────────

/** Bytes the store keeps (ready, and uploads under way at their announced size). */
export async function keptBytes(db: Db): Promise<number> {
  return ready(async () => Number((await rows<{ n: string | number }>(db, sql`select coalesce(sum(size), 0) as n from chief_attachments where state <> 'removed'`))[0].n));
}

/** The attachments that may be removed to make room: ready, of messages older than 90 days, the oldest first. */
export async function evictable(db: Db, limit = 2000): Promise<(Evictable & { ext: string })[]> {
  return ready(async () =>
    (
      await rows<{ public_id: string; size: string | number; ext: string; at: Date }>(
        db,
        sql`select a.public_id, a.size, a.ext, m.created_at as at from chief_attachments a join chief_messages m on m.id = a.message_id
            where a.state = 'ready' and m.created_at < now() - ${`${ATTACH_LIMITS.evictAfterDays} days`}::interval
            order by m.created_at, a.id limit ${limit}`,
      )
    ).map((r) => ({ id: r.public_id, size: Number(r.size), ext: r.ext, messageAt: date(r.at)! })),
  );
}

/** What the sweeper removes: uploads never completed, and completed ones never sent with a message, after 24 h. */
export async function orphans(db: Db, ms: number = ATTACH_LIMITS.orphanMs): Promise<{ publicId: string; why: string }[]> {
  return ready(async () =>
    (
      await rows<{ public_id: string; state: AttachState }>(
        db,
        sql`select public_id, state from chief_attachments where origin = 'user' and message_id is null and state <> 'removed'
            and created_at < now() - ${`${ms} milliseconds`}::interval order by id limit 500`,
      )
    ).map((r) => ({ publicId: r.public_id, why: r.state === "uploading" ? "never completed" : "never sent with a message" })),
  );
}

/** Which of these ids have a record that isn't removed (the sweeper leaves their files alone). */
export async function liveIds(db: Db, publicIds: readonly string[]): Promise<Set<string>> {
  if (!publicIds.length) return new Set();
  return ready(
    async () =>
      new Set(
        (
          await rows<{ public_id: string }>(
            db,
            sql`select public_id from chief_attachments where state <> 'removed' and public_id in (${sql.join(
              publicIds.map((x) => sql`${x}`),
              sql`, `,
            )})`,
          )
        ).map((r) => r.public_id),
      ),
  );
}
