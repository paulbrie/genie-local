// The attachments' records (attach-store.ts) on a throwaway Postgres: CHIEF_ATTACH_TEST_DATABASE_URL, migrated (all of
// drizzle/), CHIEF_ATTACH_TEST_PRE_DATABASE_URL, migrated up to 0047 only (a build live before 0048), and
// CHIEF_ATTACH_TEST_PRE49_DATABASE_URL, migrated up to 0048 only (files not ready). Skipped without them. Never point
// them at a database that matters: the tests delete what they find. A database of their own: chat-store.test.ts runs
// at the same time and empties the chat's tables.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "../../db/schema";
import { newAttachmentId } from "./attach-core";
import type { StoredFile } from "./attach-disk";
import {
  addPart,
  AttachNotReady,
  attachmentsOfMessages,
  attachmentView,
  createUpload,
  evictable,
  FilesNotReady,
  filesReady,
  getAttachment,
  keptBytes,
  liveIds,
  markRemoved,
  markUploadReady,
  orphans,
} from "./attach-store";
import { ChatError, listStream, postChiefMessage, postUserMessage, type Writer } from "./chat-store";
import type { Db } from "./store";

const URL = process.env.CHIEF_ATTACH_TEST_DATABASE_URL;
const PRE = process.env.CHIEF_ATTACH_TEST_PRE_DATABASE_URL;
const PRE49 = process.env.CHIEF_ATTACH_TEST_PRE49_DATABASE_URL;

const PAUL: Writer = { subject: "user:paul@attach.test", userId: null, name: "Paul", admin: true };
const IOANA: Writer = { subject: "user:ioana@attach.test", userId: null, name: "Ioana", admin: false };

const stored = (over: Partial<StoredFile> = {}): StoredFile => ({
  id: newAttachmentId(),
  path: "/s/x.png",
  label: "shot.png",
  mime: "image/png",
  kind: "image",
  ext: "png",
  size: 1000,
  sha256: "a".repeat(64),
  width: 1280,
  height: 800,
  durationMs: null,
  ...over,
});

/** A file that is no picture or video, as the store keeps it. */
const fileOf = (label: string): Partial<StoredFile> => ({ label, mime: "application/octet-stream", kind: "file", ext: "bin", width: null, height: null, path: "/s/x.bin" });

describe("chief attachments' database", { skip: !URL && "no CHIEF_ATTACH_TEST_DATABASE_URL" }, () => {
  let pool: Pool;
  let db: Db;
  const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as T[];

  /** A person's upload, complete: announced, its one part counted, ready. */
  async function ready(by: Writer, over: Partial<StoredFile> = {}) {
    const f = stored(over);
    await createUpload(db, { publicId: f.id, label: f.label, size: f.size, partSize: 4096, partsTotal: 1, by });
    assert.deepEqual(await addPart(db, f.id, 0), [0]);
    await markUploadReady(db, f.id, f);
    return f.id;
  }

  before(() => {
    pool = new Pool({ connectionString: URL, max: 4 });
    db = drizzle(pool, { schema });
  });
  beforeEach(async () => {
    await q("delete from chief_attachments; delete from chief_messages; delete from chief_threads");
  });
  after(async () => {
    await pool?.end();
  });

  it("a person's uploads go with their message, in order; the page and the CLI read them", async () => {
    const [a, b] = [await ready(IOANA), await ready(IOANA, { mime: "video/mp4", kind: "video", ext: "mp4", label: "clip.mp4", durationMs: 8000 })];
    const m = await postUserMessage(db, { threadId: null, body: "", attachments: [b, a] }, IOANA);
    const got = (await attachmentsOfMessages(db, [m.message.id])).get(m.message.id)!;
    assert.deepEqual(
      got.map((x) => [x.publicId, x.position, x.state, x.origin, x.byName]),
      [
        [b, 0, "ready", "user", "Ioana"],
        [a, 1, "ready", "user", "Ioana"],
      ],
    );
    assert.equal(attachmentView(got[0]).durationMs, 8000);
    assert.equal((await listStream(db, null)).messages[0].body, "");
  });

  it("only one's own, ready and unsent: else 409 and no message kept", async () => {
    const paulsOwn = await ready(PAUL);
    const pending = stored();
    await createUpload(db, { publicId: pending.id, label: "p.png", size: 10, partSize: 4096, partsTotal: 1, by: IOANA });
    for (const id of [paulsOwn, pending.id, newAttachmentId()]) {
      await assert.rejects(postUserMessage(db, { threadId: null, body: "look", attachments: [id] }, IOANA), (e) => e instanceof ChatError && e.status === 409);
    }
    assert.equal((await listStream(db, null)).messages.length, 0, "the message went with the refusal");
    const mine = await ready(IOANA);
    await postUserMessage(db, { threadId: null, body: "one", attachments: [mine] }, IOANA);
    await assert.rejects(postUserMessage(db, { threadId: null, body: "again", attachments: [mine] }, IOANA), (e) => e instanceof ChatError && e.status === 409);
  });

  it("the chief's, copied in by the CLI, are kept with its message", async () => {
    const files = [stored({ label: "before.png" }), stored({ label: "after.jpg", mime: "image/jpeg", ext: "jpg" })];
    const r = await postChiefMessage(db, { threadId: null, body: "", attachments: files });
    const got = (await attachmentsOfMessages(db, [r.message.id])).get(r.message.id)!;
    assert.deepEqual(
      got.map((x) => [x.label, x.origin, x.state, x.mime, x.sha256]),
      files.map((f) => [f.label, "chief", "ready", f.mime, f.sha256]),
    );
  });

  it("orphans, room, live ids: what the sweeper asks", async () => {
    const unsent = await ready(IOANA);
    const half = stored();
    await createUpload(db, { publicId: half.id, label: "h.png", size: 10, partSize: 4096, partsTotal: 1, by: IOANA });
    const fresh = await ready(IOANA);
    await q("update chief_attachments set created_at = now() - interval '2 days' where public_id = any($1)", [[unsent, half.id]]);
    assert.deepEqual((await orphans(db)).map((o) => [o.publicId, o.why]).sort(), [
      [unsent, "never sent with a message"],
      [half.id, "never completed"],
    ].sort());
    const r = await postChiefMessage(db, { threadId: null, body: "old", attachments: [stored({ size: 5000 })] });
    await q("update chief_messages set created_at = now() - interval '100 days' where id = $1", [r.message.id]);
    const ev = await evictable(db);
    assert.equal(ev.length, 1);
    assert.equal(ev[0].size, 5000);
    assert.equal(await keptBytes(db), 1000 + 10 + 1000 + 5000);
    assert.equal(await markRemoved(db, [unsent], "never sent with a message"), 1);
    assert.deepEqual([...(await liveIds(db, [unsent, fresh, half.id]))].sort(), [fresh, half.id].sort());
    const gone = await getAttachment(db, unsent);
    assert.deepEqual([gone?.state, gone?.removedWhy], ["removed", "never sent with a message"]);
    assert.equal(await keptBytes(db), 10 + 1000 + 5000);
  });

  it("the table refuses what isn't an id, a type or a state of ours", async () => {
    await assert.rejects(q("insert into chief_attachments (public_id, origin, label, size) values ('../x', 'user', 'x', 1)"));
    await assert.rejects(q("insert into chief_attachments (public_id, origin, label, size, ext) values ($1, 'user', 'x', 1, 'html')", [newAttachmentId()]));
    await assert.rejects(q("insert into chief_attachments (public_id, origin, label, size, state) values ($1, 'user', 'x', 1, 'ready')", [newAttachmentId()]));
    // a file is octet-stream and .bin, and .bin is a file's only
    await assert.rejects(q("insert into chief_attachments (public_id, origin, label, size, kind, mime, ext) values ($1, 'user', 'x', 1, 'file', 'text/html', 'bin')", [newAttachmentId()]));
    await assert.rejects(q("insert into chief_attachments (public_id, origin, label, size, kind, mime, ext) values ($1, 'user', 'x', 1, 'file', 'application/octet-stream', 'png')", [newAttachmentId()]));
    await assert.rejects(q("insert into chief_attachments (public_id, origin, label, size, kind, mime, ext) values ($1, 'user', 'x', 1, 'image', 'image/png', 'bin')", [newAttachmentId()]));
  });

  it("files (migration 0049): a person's and the chief's, kept as kind file, octet-stream, .bin", async () => {
    assert.equal(await filesReady(db), true);
    const mine = await ready(IOANA, fileOf("invoice.pdf"));
    const m = await postUserMessage(db, { threadId: null, body: "the invoice", attachments: [mine] }, IOANA);
    const r = await postChiefMessage(db, { threadId: null, body: "", attachments: [stored(fileOf("report.html"))] });
    const got = await attachmentsOfMessages(db, [m.message.id, r.message.id]);
    assert.deepEqual(
      [...got.values()].flat().map((x) => [x.label, x.kind, x.mime, x.ext, x.origin, x.state]),
      [
        ["invoice.pdf", "file", "application/octet-stream", "bin", "user", "ready"],
        ["report.html", "file", "application/octet-stream", "bin", "chief", "ready"],
      ],
    );
    assert.deepEqual([attachmentView(got.get(m.message.id)![0]).kind, attachmentView(got.get(m.message.id)![0]).mime], ["file", "application/octet-stream"]);
  });
});

describe("chief attachments before migration 0049", { skip: !PRE49 && "no CHIEF_ATTACH_TEST_PRE49_DATABASE_URL" }, () => {
  let pool: Pool;
  let db: Db;
  before(() => {
    pool = new Pool({ connectionString: PRE49, max: 2 });
    db = drizzle(pool, { schema });
  });
  after(async () => {
    await pool.query("delete from chief_attachments; delete from chief_messages");
    await pool?.end();
  });

  it("pictures and videos work; a file is refused as not ready, and nothing is kept of the chief's message", async () => {
    assert.equal(await filesReady(db), false);
    const f = stored();
    await createUpload(db, { publicId: f.id, label: f.label, size: f.size, partSize: 4096, partsTotal: 1, by: PAUL });
    await addPart(db, f.id, 0);
    assert.equal((await markUploadReady(db, f.id, f))?.state, "ready");
    await postUserMessage(db, { threadId: null, body: "a picture", attachments: [f.id] }, PAUL);
    const doc = stored(fileOf("notes.txt"));
    await createUpload(db, { publicId: doc.id, label: doc.label, size: doc.size, partSize: 4096, partsTotal: 1, by: PAUL });
    await addPart(db, doc.id, 0);
    await assert.rejects(markUploadReady(db, doc.id, doc), (e) => e instanceof FilesNotReady && /migration 0049/.test(e.message));
    const before = (await pool.query("select count(*)::int as n from chief_messages")).rows[0].n;
    await assert.rejects(postChiefMessage(db, { threadId: null, body: "here", attachments: [stored(fileOf("x.zip"))] }), (e) => e instanceof FilesNotReady);
    assert.equal((await pool.query("select count(*)::int as n from chief_messages")).rows[0].n, before, "the message went with the refusal");
  });
});

describe("chief attachments before migration 0048", { skip: !PRE && "no CHIEF_ATTACH_TEST_PRE_DATABASE_URL" }, () => {
  let pool: Pool;
  let db: Db;
  before(() => {
    pool = new Pool({ connectionString: PRE, max: 2 });
    db = drizzle(pool, { schema });
  });
  after(async () => {
    await pool.query("delete from chief_messages");
    await pool?.end();
  });

  it("messages without attachments work as before; anything about attachments says not ready", async () => {
    const m = await postUserMessage(db, { threadId: null, body: "hello" }, PAUL);
    assert.equal(m.message.body, "hello");
    await postChiefMessage(db, { threadId: null, body: "hi" });
    await assert.rejects(attachmentsOfMessages(db, [m.message.id]), (e) => e instanceof AttachNotReady && /0048/.test(e.message));
    await assert.rejects(postUserMessage(db, { threadId: null, body: "x", attachments: [newAttachmentId()] }, PAUL), (e) => e instanceof AttachNotReady);
  });
});
