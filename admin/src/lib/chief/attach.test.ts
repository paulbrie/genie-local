// The attachments' disk, sweeper and API (attach-disk.ts, attach-sweep.ts, attach-api.ts), on a store of their own in a
// temporary folder and records in memory: the CLI's copy taken at attach time (the original deleted after still
// serves), refusals leaving nothing behind, paths only ever made from ids, a person's upload in parts, who may read
// what, Range, the headers, files that are no picture or video (kept .bin, only ever downloaded), and the sweeper.
// The SQL is attach-store.test.ts's.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import type { Viewer } from "./api";
import { attachApi, attachmentHeaders, type AttachApiStore } from "./attach-api";
import { ATTACH_LIMITS, FILE_MIME, newAttachmentId, type Evictable } from "./attach-core";
import { AttachRefusal, attachRootOf, copyIn, ensureStore, probe, removeFiles, storedPath, type StoredFile } from "./attach-disk";
import { HEIC, HTML_AS_PNG, jpeg, mp4, png, SVG_AS_PNG, webm } from "./attach-samples";
import type { Attachment } from "./attach-store";
import { EVICTED_WHY, makeRoom, sweepAttachments, type RoomStore } from "./attach-sweep";

const GiB = 1024 ** 3;
const PAUL: Viewer = { subject: "user:paul@x.test", userId: 1, name: "Paul", admin: true };
const IOANA: Viewer = { subject: "user:ioana@x.test", userId: 2, name: "Ioana", admin: false };
const plenty = async () => 100 * GiB;

let tmp: string;
before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "chief-attach-"));
});
after(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

let n = 0;
async function freshRoot(): Promise<string> {
  const root = path.join(tmp, `store-${++n}`);
  await ensureStore(root, ["/opt/project"]);
  return root;
}
async function writeSrc(name: string, bytes: Uint8Array): Promise<string> {
  const dir = path.join(tmp, `src-${++n}`);
  await fs.mkdir(dir);
  const p = path.join(dir, name);
  await fs.writeFile(p, bytes);
  return p;
}
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

describe("the store's paths: ids only", () => {
  it("<root>/<id>.<ext> for an id and an extension of ours; anything else throws", () => {
    const id = newAttachmentId();
    assert.equal(storedPath("/s", id, "png"), `/s/${id}.png`);
    const hostile = ["../etc/passwd", `${id}/../x`, "ca_aaaaaaaaaaaaaaaaaaaa/../../x", "..", "", "ca_..", "%2e%2e%2f", `../${id}`, `${id}\0`];
    for (const bad of hostile) assert.throws(() => storedPath("/s", bad, "png"), /not an attachment's id/, bad);
    for (const ext of ["sh", "html", "svg", "png/../../x", "", "PNG"]) assert.throws(() => storedPath("/s", id, ext), /not an attachment's extension/, ext);
    // whatever is asked, a path that is made is right inside the store
    for (let i = 0; i < 200; i++) assert.equal(path.dirname(storedPath("/srv/store", newAttachmentId(), "mp4")), "/srv/store");
  });

  it("the store is ~/.local/share/spiridush/chief-attachments unless CHIEF_ATTACHMENTS_DIR; never in the repository, 0700", async () => {
    assert.equal(attachRootOf({}, "/home/g"), "/home/g/.local/share/spiridush/chief-attachments");
    assert.equal(attachRootOf({ CHIEF_ATTACHMENTS_DIR: "/srv/a" }, "/home/g"), "/srv/a");
    await assert.rejects(ensureStore("/opt/project/admin/attachments", ["/opt/project"]));
    await assert.rejects(ensureStore("/opt", ["/opt/project"]));
    const root = await freshRoot();
    assert.equal((await fs.stat(root)).mode & 0o777, 0o700);
  });
});

describe("the CLI's copy (copyIn)", () => {
  it("copies at attach time: 0600, its type and size from its bytes; the original deleted later, the copy stays", async () => {
    const root = await freshRoot();
    const bytes = png(1280, 800, 4096);
    const src = await writeSrc("map before.png", bytes);
    const f = await copyIn(root, src, { free: plenty });
    assert.equal(f.mime, "image/png");
    assert.equal(f.label, "map before.png");
    assert.deepEqual([f.width, f.height], [1280, 800]);
    assert.equal(f.sha256, sha(bytes));
    assert.equal(f.path, storedPath(root, f.id, "png"));
    assert.equal((await fs.stat(f.path)).mode & 0o777, 0o600);
    await fs.rm(src);
    assert.deepEqual(new Uint8Array(await fs.readFile(f.path)), bytes);
  });

  it("a video: its size and duration from its movie box, even at the file's end", async () => {
    const root = await freshRoot();
    const f = await copyIn(root, await writeSrc("clip.mov", mp4(1920, 1080, 9, { brand: "qt  ", pad: 300_000, rotate: true })), { free: plenty });
    assert.equal(f.mime, "video/quicktime");
    assert.deepEqual([f.width, f.height, f.durationMs], [1080, 1920, 9000]);
    const w = await copyIn(root, await writeSrc("w.webm", webm(640, 360, 4500)), { free: plenty });
    assert.deepEqual([w.mime, w.width, w.height, w.durationMs], ["video/webm", 640, 360, 4500]);
  });

  it("refuses the empty, a folder, a missing file: nothing left in the store", async () => {
    const root = await freshRoot();
    const refused = async (src: string, status: number, words: RegExp) => {
      await assert.rejects(copyIn(root, src, { free: plenty }), (e: unknown) => e instanceof AttachRefusal && e.status === status && words.test(e.message));
    };
    await refused(await writeSrc("empty.png", new Uint8Array(0)), 400, /empty/);
    await refused(tmp, 400, /isn't a file/);
    await refused(path.join(tmp, "nope.png"), 404, /no file/);
    assert.deepEqual(await fs.readdir(root), []);
  });

  it("anything not a picture or a video is a file: HTML or SVG named .png, a PDF, a script; kept .bin, never under its name", async () => {
    const root = await freshRoot();
    const cases = [
      ["fake.png", HTML_AS_PNG, /HTML/],
      ["evil.png", SVG_AS_PNG, /SVG picture, which can carry script, is never shown/],
      ["IMG_0001.heic", HEIC, /HEIC/],
      ["invoice.pdf", new TextEncoder().encode("%PDF-1.7\n1 0 obj\n"), null],
      ["run.sh", new TextEncoder().encode("#!/bin/sh\nrm -rf ~\n"), null],
    ] as const;
    for (const [name, bytes, note] of cases) {
      const f = await copyIn(root, await writeSrc(name, bytes), { free: plenty });
      assert.deepEqual([f.kind, f.mime, f.ext, f.label, f.width, f.height, f.durationMs], ["file", FILE_MIME, "bin", name, null, null, null], name);
      assert.equal(f.path, storedPath(root, f.id, "bin"));
      assert.equal((await fs.stat(f.path)).mode & 0o777, 0o600);
      assert.equal(f.sha256, sha(bytes));
      if (note) assert.match(f.note ?? "", note);
      else assert.equal(f.note, null);
    }
    assert.ok((await fs.readdir(root)).every((n) => n.endsWith(".bin")), "never the sender's extension");
  });

  it("a file over 200 MiB is refused after the copy (a video may be 500 MiB), and the copy removed", async () => {
    const root = await freshRoot();
    const src = await writeSrc("dump.tar", new TextEncoder().encode("not a picture"));
    await fs.truncate(src, ATTACH_LIMITS.fileBytes + 1);
    await assert.rejects(copyIn(root, src, { free: plenty }), (e: unknown) => e instanceof AttachRefusal && e.status === 413 && /200 MiB/.test(e.message));
    assert.deepEqual(await fs.readdir(root), []);
  });

  it("a picture over 25 MiB is refused after the copy, and the copy removed", async () => {
    const root = await freshRoot();
    const src = await writeSrc("huge.png", png(8000, 8000));
    await fs.truncate(src, ATTACH_LIMITS.imageBytes + 1);
    await assert.rejects(copyIn(root, src, { free: plenty }), (e: unknown) => e instanceof AttachRefusal && e.status === 413 && /25 MiB/.test(e.message));
    assert.deepEqual(await fs.readdir(root), []);
  });

  it("keeps the disk's floor: short of space, refused before copying", async () => {
    const root = await freshRoot();
    const src = await writeSrc("a.jpg", jpeg(10, 10));
    await assert.rejects(copyIn(root, src, { free: async () => ATTACH_LIMITS.freeFloorBytes }), (e: unknown) => e instanceof AttachRefusal && e.status === 507);
    assert.deepEqual(await fs.readdir(root), []);
  });

  it("probe never follows a link in the store", async () => {
    const root = await freshRoot();
    const target = await writeSrc("t.png", png(2, 2));
    const id = newAttachmentId();
    await fs.symlink(target, storedPath(root, id, "png"));
    await assert.rejects(probe(storedPath(root, id, "png")), /ELOOP|symbolic/i);
  });
});

// ─── The sweeper and room ───────────────────────────────────────────────────

class FakeRoom implements RoomStore {
  kept = 0;
  old: Evictable[] = [];
  removed = new Map<string, string>();
  lost: { publicId: string; why: string }[] = [];
  live = new Set<string>();
  async keptBytes() {
    return this.kept;
  }
  async evictable() {
    return this.old.filter((o) => !this.removed.has(o.id));
  }
  async markRemoved(ids: readonly string[], why: string) {
    for (const id of ids) {
      this.removed.set(id, why);
      this.live.delete(id);
      const o = this.old.find((x) => x.id === id);
      if (o) this.kept -= o.size;
    }
    return ids.length;
  }
  async orphans() {
    return this.lost;
  }
  async liveIds(ids: readonly string[]) {
    return new Set(ids.filter((id) => this.live.has(id)));
  }
}

describe("the sweeper and room in the store", () => {
  const now = new Date("2026-12-18T12:00:00Z");
  const put = async (root: string, id: string, ext: string, ageMs: number) => {
    const p = storedPath(root, id, ext);
    await fs.writeFile(p, "x");
    const t = new Date(now.getTime() - ageMs);
    await fs.utimes(p, t, t);
    return p;
  };
  const exists = (p: string) => fs.lstat(p).then(() => true, () => false);

  it("removes uploads never sent, and files with no live record after an hour; leaves the rest", async () => {
    const root = await freshRoot();
    const room = new FakeRoom();
    const [orphan, stray, young, live] = [newAttachmentId(), newAttachmentId(), newAttachmentId(), newAttachmentId()];
    room.lost = [{ publicId: orphan, why: "never sent with a message" }];
    room.live = new Set([orphan, live]);
    const files = {
      orphan: await put(root, orphan, "upload", 2 * 86_400_000),
      stray: await put(root, stray, "part", 2 * 3_600_000),
      young: await put(root, young, "part", 60_000),
      live: await put(root, live, "jpg", 400 * 86_400_000),
    };
    await fs.writeFile(path.join(root, "notes.txt"), "not ours");
    const r = await sweepAttachments(room, root, now);
    assert.deepEqual(r, { orphans: [orphan], strays: [stray], evicted: [] });
    assert.equal(room.removed.get(orphan), "never sent with a message");
    assert.deepEqual(await Promise.all(Object.values(files).map(exists)), [false, false, true, true]);
    assert.ok(await exists(path.join(root, "notes.txt")), "a file not named as ours is never touched");
  });

  it("over the cap: the oldest past 90 days go (record and file); younger ones never", async () => {
    const root = await freshRoot();
    const room = new FakeRoom();
    const day = 86_400_000;
    const [a, b, c] = [newAttachmentId(), newAttachmentId(), newAttachmentId()];
    room.old = [
      { id: a, size: 6 * GiB, messageAt: new Date(now.getTime() - 300 * day) },
      { id: b, size: 6 * GiB, messageAt: new Date(now.getTime() - 120 * day) },
      { id: c, size: 6 * GiB, messageAt: new Date(now.getTime() - 10 * day) },
    ];
    room.kept = 18 * GiB;
    room.live = new Set([a, b, c]);
    for (const id of [a, b, c]) await put(root, id, "mp4", 0);
    const r = await makeRoom(room, root, 3 * GiB, now);
    assert.deepEqual(r, { ok: true, removed: [a] });
    assert.equal(room.removed.get(a), EVICTED_WHY);
    assert.ok(!(await exists(storedPath(root, a, "mp4"))));
    const no = await makeRoom(room, root, 15 * GiB, now);
    assert.ok(!no.ok && /older than 90 days/.test(no.why), JSON.stringify(no));
    assert.ok(!room.removed.has(b), "refused: nothing removed for it");
    assert.ok(await exists(storedPath(root, c, "mp4")));
  });
});

// ─── The API ────────────────────────────────────────────────────────────────

class FakeStore implements AttachApiStore {
  rows = new Map<string, Attachment>();
  gets: string[] = [];
  seq = 0;
  room: { ok: true } | { ok: false; why: string } = { ok: true };
  async createUpload(input: { publicId: string; label: string; size: number; partSize: number; partsTotal: number; by: Viewer }) {
    const a: Attachment = {
      id: ++this.seq,
      publicId: input.publicId,
      messageId: null,
      position: 0,
      origin: "user",
      bySubject: input.by.subject,
      byUserId: input.by.userId,
      byName: input.by.name,
      byAdmin: input.by.admin,
      label: input.label,
      kind: null,
      mime: null,
      ext: null,
      size: input.size,
      sha256: null,
      width: null,
      height: null,
      durationMs: null,
      state: "uploading",
      partSize: input.partSize,
      partsTotal: input.partsTotal,
      parts: [],
      removedWhy: null,
      createdAt: new Date(),
      readyAt: null,
      removedAt: null,
    };
    this.rows.set(a.publicId, a);
    return a;
  }
  async get(id: string) {
    this.gets.push(id);
    return this.rows.get(id) ?? null;
  }
  async addPart(id: string, n: number) {
    const a = this.rows.get(id)!;
    if (!a.parts.includes(n)) a.parts.push(n);
    return [...a.parts];
  }
  async markReady(id: string, f: StoredFile) {
    const a = this.rows.get(id);
    if (!a || a.state !== "uploading") return null;
    Object.assign(a, { state: "ready", kind: f.kind, mime: f.mime, ext: f.ext, sha256: f.sha256, width: f.width, height: f.height, durationMs: f.durationMs, readyAt: new Date() });
    return a;
  }
  async markRemoved(ids: readonly string[], why: string) {
    for (const id of ids) {
      const a = this.rows.get(id);
      if (a) Object.assign(a, { state: "removed", removedWhy: why });
    }
    return ids.length;
  }
  async openUploads(subject: string) {
    return [...this.rows.values()].filter((a) => a.bySubject === subject && a.state === "uploading").length;
  }
  async uploadsSince(subject: string) {
    return [...this.rows.values()].filter((a) => a.bySubject === subject).length;
  }
  async makeRoom() {
    return this.room;
  }
  files = true;
  async filesReady() {
    return this.files;
  }
  /** a chief's attachment, copied in by the CLI */
  chief(f: StoredFile, messageId: number): Attachment {
    const a: Attachment = { ...this.blank(f.id), messageId, origin: "chief", label: f.label, kind: f.kind, mime: f.mime, ext: f.ext, size: f.size, sha256: f.sha256, width: f.width, height: f.height, state: "ready" };
    this.rows.set(a.publicId, a);
    return a;
  }
  private blank(publicId: string): Attachment {
    return { id: ++this.seq, publicId, messageId: null, position: 0, origin: "user", bySubject: null, byUserId: null, byName: null, byAdmin: null, label: "", kind: null, mime: null, ext: null, size: 0, sha256: null, width: null, height: null, durationMs: null, state: "uploading", partSize: null, partsTotal: null, parts: [], removedWhy: null, createdAt: new Date(), readyAt: null, removedAt: null };
  }
}

const B = "http://x.test/api/chief/attachments";
const PART = 64 * 1024;

describe("the attachments' API", () => {
  let store: FakeStore;
  let root: string;
  let api: ReturnType<typeof attachApi>;
  const as = (who: Viewer | null, init: RequestInit = {}) => {
    const h = new Headers(init.headers);
    if (who) h.set("x-who", who.subject);
    return { ...init, headers: h };
  };
  const req = (url: string, who: Viewer | null, init: RequestInit = {}) => new Request(url, as(who, init));

  beforeEach(async () => {
    store = new FakeStore();
    root = await freshRoot();
    api = attachApi({
      store,
      who: async (r) => [PAUL, IOANA].find((v) => v.subject === r.headers.get("x-who")) ?? null,
      root: async () => root,
      free: plenty,
      partBytes: PART,
    });
  });

  /** A person's whole upload: announced, its parts sent (in the order given), completed. */
  async function upload(who: Viewer, name: string, bytes: Uint8Array, order?: number[]) {
    const r = await api.create(req(B, who, { method: "POST", body: JSON.stringify({ name, size: bytes.length }) }));
    const j = (await r.json()) as { id: string; parts: number; partSize: number; error?: string };
    if (r.status !== 201) return { status: r.status, error: j.error, id: null as string | null };
    for (const i of order ?? Array.from({ length: j.parts }, (_, k) => k)) {
      const pr = await api.part(req(`${B}/${j.id}/parts/${i}`, who, { method: "PUT", body: new Uint8Array(bytes.subarray(i * j.partSize, (i + 1) * j.partSize)) }), j.id, String(i));
      if (pr.status !== 200) return { status: pr.status, error: ((await pr.json()) as { error: string }).error, id: j.id };
    }
    const c = await api.complete(req(`${B}/${j.id}/complete`, who, { method: "POST" }), j.id);
    const cj = (await c.json()) as { attachment?: { id: string; mime: string; width: number | null; height: number | null }; error?: string };
    return { status: c.status, error: cj.error, id: j.id, attachment: cj.attachment };
  }

  it("signed out: nothing, not even whether an id exists", async () => {
    for (const r of [
      await api.create(req(B, null, { method: "POST", body: "{}" })),
      await api.part(req(`${B}/x/parts/0`, null, { method: "PUT", body: "x" }), "ca_aaaaaaaaaaaaaaaaaaaa", "0"),
      await api.complete(req(`${B}/x/complete`, null, { method: "POST" }), "ca_aaaaaaaaaaaaaaaaaaaa"),
      await api.remove(req(`${B}/x`, null, { method: "DELETE" }), "ca_aaaaaaaaaaaaaaaaaaaa"),
      await api.serve(req(`${B}/x`, null), "ca_aaaaaaaaaaaaaaaaaaaa"),
    ])
      assert.equal(r.status, 401);
    assert.deepEqual(store.gets, []);
  });

  it("a member uploads a video in parts, in any order; its type, size and length from its bytes", async () => {
    const bytes = mp4(1280, 720, 6, { pad: 3 * PART });
    const r = await upload(IOANA, "drag test.mp4", bytes, [3, 0, 2, 1]);
    assert.equal(r.status, 200, r.error);
    assert.deepEqual([r.attachment?.mime, r.attachment?.width, r.attachment?.height], ["video/mp4", 1280, 720]);
    const a = store.rows.get(r.id!)!;
    assert.equal(a.sha256, sha(bytes));
    assert.equal(a.label, "drag test.mp4");
    assert.deepEqual(await fs.readdir(root), [`${r.id}.mp4`]);
  });

  it("HTML or SVG named .png is kept as a file at its first part and served only as a download, whatever ?download says", async () => {
    for (const [name, bytes, saved] of [
      ["fake.png", HTML_AS_PNG, "fake.png"],
      ["evil.png", SVG_AS_PNG, "evil.png"],
      ["page.html", HTML_AS_PNG, "page.html"],
    ] as const) {
      const r = await upload(PAUL, name, bytes);
      assert.equal(r.status, 200, r.error);
      assert.deepEqual([r.attachment?.mime, r.attachment?.width], [FILE_MIME, null]);
      const a = store.rows.get(r.id!)!;
      assert.deepEqual([a.kind, a.mime, a.ext, a.label], ["file", FILE_MIME, "bin", name]);
      assert.ok(await fs.stat(storedPath(root, r.id!, "bin")));
      a.messageId = 40;
      for (const url of [`${B}/${r.id}`, `${B}/${r.id}?download=0`, `${B}/${r.id}?download=1`]) {
        const res = await api.serve(req(url, IOANA), r.id!);
        assert.equal(res.status, 200);
        const h = res.headers;
        assert.equal(h.get("content-type"), "application/octet-stream", url);
        assert.equal(h.get("content-disposition"), `attachment; filename="${saved}"`, url);
        assert.equal(h.get("x-content-type-options"), "nosniff");
        assert.equal(h.get("content-security-policy"), "default-src 'none'; sandbox");
        assert.equal(h.get("cross-origin-resource-policy"), "same-origin");
        assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
      }
    }
    assert.ok((await fs.readdir(root)).every((n) => n.endsWith(".bin")));
  });

  it("a file's limit is said at its first part (200 MiB); a database before migration 0049 refuses it there, pictures still go", async () => {
    const pdf = new TextEncoder().encode("%PDF-1.7\n");
    const r = await api.create(req(B, PAUL, { method: "POST", body: JSON.stringify({ name: "big.pdf", size: ATTACH_LIMITS.fileBytes + 1 }) }));
    assert.equal(r.status, 201, "announced under 500 MiB: its kind isn't known yet");
    const { id } = (await r.json()) as { id: string };
    const p0 = await api.part(req(`${B}/${id}/parts/0`, PAUL, { method: "PUT", body: new Uint8Array(PART).fill(0x41).map((x, i) => pdf[i] ?? x) }), id, "0");
    assert.equal(p0.status, 413);
    assert.match(((await p0.json()) as { error: string }).error, /a file \(not a picture or a video\) is 200 MiB at most/);
    assert.equal(store.rows.get(id)!.state, "removed");
    store.files = false;
    const no = await upload(IOANA, "notes.txt", new TextEncoder().encode("hello"));
    assert.equal(no.status, 415);
    assert.match(no.error ?? "", /migration 0049.*Pictures and videos work/);
    assert.equal(store.rows.get(no.id!)!.state, "removed");
    const yes = await upload(IOANA, "shot.png", png(10, 10));
    assert.equal(yes.status, 200, yes.error);
    assert.deepEqual(await fs.readdir(root), [`${yes.id}.png`]);
  });

  it("the limits: a picture over 25 MiB refused at its first part, a file over 500 MiB at once, parts of their exact length", async () => {
    const big = await api.create(req(B, PAUL, { method: "POST", body: JSON.stringify({ name: "x.mp4", size: ATTACH_LIMITS.videoBytes + 1 }) }));
    assert.equal(big.status, 413);
    const r = await api.create(req(B, PAUL, { method: "POST", body: JSON.stringify({ name: "x.png", size: ATTACH_LIMITS.imageBytes + 1 }) }));
    const { id } = (await r.json()) as { id: string };
    const first = png(9000, 9000, PART - 33);
    const short = await api.part(req(`${B}/${id}/parts/0`, PAUL, { method: "PUT", body: new Uint8Array(first.subarray(0, 100)) }), id, "0");
    assert.equal(short.status, 400);
    const p0 = await api.part(req(`${B}/${id}/parts/0`, PAUL, { method: "PUT", body: new Uint8Array(first) }), id, "0");
    assert.equal(p0.status, 413);
    assert.match(((await p0.json()) as { error: string }).error, /a picture is 25 MiB at most/);
    const outside = await api.part(req(`${B}/${id}/parts/99999`, PAUL, { method: "PUT", body: "x" }), id, "99999");
    assert.equal(outside.status, 409, "dropped already");
    const bad = await api.create(req(B, PAUL, { method: "POST", body: "not json" }));
    assert.equal(bad.status, 400);
    store.room = { ok: false, why: "the chat's attachments take 20 GiB" };
    const full = await api.create(req(B, PAUL, { method: "POST", body: JSON.stringify({ name: "x.png", size: 10 }) }));
    assert.equal(full.status, 507);
  });

  it("complete says which parts are missing; another's upload is a 404; DELETE drops one's own unsent upload", async () => {
    const bytes = png(10, 10, 2 * PART);
    const r = await api.create(req(B, PAUL, { method: "POST", body: JSON.stringify({ name: "p.png", size: bytes.length }) }));
    const { id } = (await r.json()) as { id: string };
    await api.part(req(`${B}/${id}/parts/0`, PAUL, { method: "PUT", body: new Uint8Array(bytes.subarray(0, PART)) }), id, "0");
    const c = await api.complete(req(`${B}/${id}/complete`, PAUL, { method: "POST" }), id);
    assert.equal(c.status, 409);
    assert.deepEqual(((await c.json()) as { missing: number[] }).missing, [1, 2]);
    for (const res of [
      await api.part(req(`${B}/${id}/parts/1`, IOANA, { method: "PUT", body: new Uint8Array(bytes.subarray(PART, 2 * PART)) }), id, "1"),
      await api.complete(req(`${B}/${id}/complete`, IOANA, { method: "POST" }), id),
      await api.remove(req(`${B}/${id}`, IOANA, { method: "DELETE" }), id),
      await api.serve(req(`${B}/${id}`, IOANA), id),
    ])
      assert.equal(res.status, 404);
    const d = await api.remove(req(`${B}/${id}`, PAUL, { method: "DELETE" }), id);
    assert.equal(d.status, 200);
    assert.deepEqual(await fs.readdir(root), []);
  });

  it("an upload not sent is its sender's only; once its message is sent, everyone signed in reads it, members too", async () => {
    const bytes = jpeg(900, 1100);
    const r = await upload(PAUL, "after.jpg", bytes);
    assert.equal(r.status, 200);
    assert.equal((await api.serve(req(`${B}/${r.id}`, PAUL), r.id!)).status, 200);
    assert.equal((await api.serve(req(`${B}/${r.id}`, IOANA), r.id!)).status, 404);
    store.rows.get(r.id!)!.messageId = 12;
    const res = await api.serve(req(`${B}/${r.id}`, IOANA), r.id!);
    assert.equal(res.status, 200);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
    assert.equal((await api.remove(req(`${B}/${r.id}`, PAUL, { method: "DELETE" }), r.id!)).status, 409, "sent: it stays with its message");
  });

  it("the chief's copy serves after the original is deleted; headers: detected type, nosniff, a sandbox, private, inline under a made name", async () => {
    const bytes = mp4(640, 360, 8, { pad: 5000 });
    const src = await writeSrc("undo repro.mp4", bytes);
    const f = await copyIn(root, src, { free: plenty });
    store.chief(f, 13);
    await fs.rm(src);
    const res = await api.serve(req(`${B}/${f.id}`, IOANA), f.id);
    assert.equal(res.status, 200);
    const h = res.headers;
    assert.equal(h.get("content-type"), "video/mp4");
    assert.equal(h.get("x-content-type-options"), "nosniff");
    assert.equal(h.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.match(h.get("cache-control") ?? "", /^private/);
    assert.equal(h.get("content-disposition"), `inline; filename="attachment-${f.id}.mp4"`);
    assert.equal(h.get("accept-ranges"), "bytes");
    assert.equal(h.get("content-length"), String(bytes.length));
    assert.equal(sha(new Uint8Array(await res.arrayBuffer())), sha(bytes));
    const dl = await api.serve(req(`${B}/${f.id}?download=1`, PAUL), f.id);
    assert.equal(dl.headers.get("content-disposition"), 'attachment; filename="undo-repro.mp4"');
    const head = await api.serve(req(`${B}/${f.id}`, PAUL, { method: "HEAD" }), f.id);
    assert.equal(head.status, 200);
    assert.equal((await head.arrayBuffer()).byteLength, 0);
  });

  it("Range: the start, the middle, the end (suffix), an invalid one 416, several the whole", async () => {
    const bytes = mp4(640, 360, 8, { pad: 10_000 });
    const f = await copyIn(root, await writeSrc("v.mp4", bytes), { free: plenty });
    store.chief(f, 1);
    const size = bytes.length;
    const ask = async (range: string) => api.serve(req(`${B}/${f.id}`, PAUL, { headers: { range } }), f.id);
    for (const [range, start, end] of [
      ["bytes=0-99", 0, 99],
      ["bytes=4000-5999", 4000, 5999],
      ["bytes=-500", size - 500, size - 1],
      [`bytes=${size - 10}-`, size - 10, size - 1],
    ] as const) {
      const r = await ask(range);
      assert.equal(r.status, 206, range);
      assert.equal(r.headers.get("content-range"), `bytes ${start}-${end}/${size}`);
      assert.equal(r.headers.get("content-length"), String(end - start + 1));
      assert.deepEqual(new Uint8Array(await r.arrayBuffer()), bytes.subarray(start, end + 1));
    }
    for (const range of [`bytes=${size}-`, "bytes=50-10", "bytes=x-y"]) {
      const r = await ask(range);
      assert.equal(r.status, 416, range);
      assert.equal(r.headers.get("content-range"), `bytes */${size}`);
    }
    const multi = await ask("bytes=0-1,5-6");
    assert.equal(multi.status, 200);
    assert.equal((await multi.arrayBuffer()).byteLength, size);
  });

  it("ids only: anything else is a 404 without a lookup; an unknown id 404; a file gone 404 and marked removed", async () => {
    for (const bad of ["../../etc/passwd", "..%2F..%2Fetc%2Fpasswd", "ca_aaaaaaaaaaaaaaaaaaaa/../../x", "ca_AAAAAAAAAAAAAAAAAAAA", ""]) {
      const r = await api.serve(req(`${B}/x`, PAUL), bad);
      assert.equal(r.status, 404, bad);
    }
    assert.deepEqual(store.gets, []);
    assert.equal((await api.serve(req(`${B}/x`, PAUL), newAttachmentId())).status, 404);
    const f = await copyIn(root, await writeSrc("gone.png", png(4, 4)), { free: plenty });
    store.chief(f, 3);
    await removeFiles(root, f.id);
    assert.equal((await api.serve(req(`${B}/x`, PAUL), f.id)).status, 404);
    assert.equal(store.rows.get(f.id)!.state, "removed");
  });

  it("a record's type, not its stored extension, makes the path and the name", () => {
    const h = attachmentHeaders({ publicId: "ca_aaaaaaaaaaaaaaaaaaaa", label: "x.html", sha256: null, mime: "image/png" }, true);
    assert.equal(h["content-type"], "image/png");
    assert.equal(h["content-disposition"], 'attachment; filename="x.png"');
  });

  it("a file's headers: always octet-stream and attachment under its label made safe, never inline, download or not", () => {
    for (const download of [false, true]) {
      const h = attachmentHeaders({ publicId: "ca_aaaaaaaaaaaaaaaaaaaa", label: 'report "final".html', sha256: "b".repeat(64), mime: FILE_MIME }, download);
      assert.equal(h["content-type"], "application/octet-stream");
      assert.equal(h["content-disposition"], 'attachment; filename="report-final.html"');
      assert.equal(h["x-content-type-options"], "nosniff");
      assert.equal(h["content-security-policy"], "default-src 'none'; sandbox");
      assert.equal(h.etag, `"${"b".repeat(64)}"`);
    }
  });

  it("a record that doesn't hold together is never served (a file recorded as a picture, a picture as a file)", async () => {
    const f = await copyIn(root, await writeSrc("page.png", HTML_AS_PNG), { free: plenty });
    const a = store.chief(f, 7);
    for (const lie of [{ kind: "image", mime: FILE_MIME, ext: "bin" }, { kind: "file", mime: "text/html", ext: "bin" }, { kind: "file", mime: "image/png", ext: "bin" }] as const) {
      Object.assign(a, lie);
      assert.equal((await api.serve(req(`${B}/${f.id}`, PAUL), f.id)).status, 404, JSON.stringify(lie));
      assert.equal(a.state, "ready", "refused by its record: nothing looked up on disk");
    }
    Object.assign(a, { kind: "file", mime: FILE_MIME, ext: "bin" });
    const ok = await api.serve(req(`${B}/${f.id}`, PAUL, { headers: { range: "bytes=0-9" } }), f.id);
    assert.equal(ok.status, 206, "a download resumes by range");
    assert.equal(ok.headers.get("content-type"), "application/octet-stream");
    assert.match(ok.headers.get("content-disposition") ?? "", /^attachment; filename="page\.png"$/);
  });
});
