// The Chief of Staff page's attachments, the API (attach-api.test.ts): a person's picture, video or other file sent in
// parts, and every attachment's bytes served by its id. Who: anyone signed in (members too), as the chat itself; an
// upload is its sender's until their message takes it (another's is 404 until then), and an attachment of a message is
// everyone's who reads the chat. Nothing is ever read from a path a request names: an id (ATTACHMENT_ID_RE) and its
// record's detected type make the file's path (attach-disk.ts storedPath). What is served can't run: a picture or a
// video as its detected type, nosniff, a sandboxing CSP, inline under a generated name; any other file (HTML and SVG
// among them) always as application/octet-stream and `attachment`, whatever is asked: saved, never shown. Routes:
// src/app/api/chief/attachments.
//
//   POST   /api/chief/attachments                 {name, size} → 201 {id, partSize, parts}
//   PUT    /api/chief/attachments/<id>/parts/<n>  the raw bytes of part n (exact length; part 0 is type-checked at once)
//   POST   /api/chief/attachments/<id>/complete   → 200 {attachment} once the size, the type and its limit hold
//   DELETE /api/chief/attachments/<id>            the sender drops an upload not sent with a message
//   GET    /api/chief/attachments/<id>            the bytes (Range: one range → 206), ?download=1 to save it (a file: always)

import { promises as fs } from "node:fs";

import { NextResponse } from "next/server";

import type { Viewer } from "./api";
import {
  ATTACH_LIMITS,
  ATTACH_MAX_BYTES,
  ATTACHMENT_ID_RE,
  attachLabel,
  detectAttachment,
  downloadName,
  FILE_MIME,
  fileDownloadName,
  formatBytes,
  LIMITS_WORDS,
  MEDIA,
  newAttachmentId,
  type AttachMime,
  parseRange,
  recordType,
  sizeRefusal,
} from "./attach-core";
import { AttachRefusal, fileStream, finishUpload, prepareUpload, removeFiles, storedPath, writeUploadPart, type StoredFile } from "./attach-disk";
import { attachmentView, FilesNotReady, type Attachment } from "./attach-store";
import { ChatError } from "./chat-store";
import { ChiefNotReady } from "./store";

export type AttachApiStore = {
  createUpload(input: { publicId: string; label: string; size: number; partSize: number; partsTotal: number; by: Viewer }): Promise<Attachment>;
  get(publicId: string): Promise<Attachment | null>;
  addPart(publicId: string, n: number): Promise<number[]>;
  markReady(publicId: string, f: StoredFile): Promise<Attachment | null>;
  markRemoved(publicIds: readonly string[], why: string): Promise<number>;
  openUploads(subject: string): Promise<number>;
  uploadsSince(subject: string, ms: number): Promise<number>;
  /** room for `incoming` bytes (attach-sweep.ts makeRoom), or why not */
  makeRoom(incoming: number): Promise<{ ok: true } | { ok: false; why: string }>;
  /** whether the database takes files that are no picture or video (migration 0049; attach-store.ts filesReady) */
  filesReady(): Promise<boolean>;
};

export type AttachApiDeps = {
  store: AttachApiStore;
  who(req: Request): Promise<Viewer | null>;
  /** the store's folder, made if missing (attach-disk.ts ensureStore) */
  root(): Promise<string>;
  free(p: string): Promise<number>;
  partBytes: number;
};

const NO_STORE = { "cache-control": "no-store" };
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => NextResponse.json(body, { status, headers: { ...NO_STORE, ...headers } });
const fail = (status: number, message: string, headers: Record<string, string> = {}) => json(status, { error: message }, headers);
const NOT_FOUND = "No such attachment.";

/**
 * The headers of every attachment's bytes: nothing served here is sniffed into something else or allowed to run. A
 * picture's or a video's type and name's extension are those detected from its bytes (MEDIA), nothing else. A file
 * that is no picture or video is application/octet-stream and `attachment` under its label made safe, whatever
 * `download` says: the browser saves it, never shows, renders or previews it (an HTML or SVG file included).
 */
export function attachmentHeaders(a: Pick<Attachment, "publicId" | "label" | "sha256"> & { mime: AttachMime }, download: boolean): Record<string, string> {
  const file = a.mime === FILE_MIME;
  const ext = file ? null : MEDIA[a.mime as Exclude<AttachMime, typeof FILE_MIME>].ext;
  const name = file ? fileDownloadName(a.label) : download ? downloadName(a.label, ext!) : `attachment-${a.publicId}.${ext}`;
  return {
    "content-type": file ? FILE_MIME : a.mime,
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "cross-origin-resource-policy": "same-origin",
    "content-disposition": `${file || download ? "attachment" : "inline"}; filename="${name}"`,
    "cache-control": "private, max-age=86400",
    "accept-ranges": "bytes",
    ...(a.sha256 ? { etag: `"${a.sha256}"` } : {}),
  };
}

/** A request's body as bytes, at most `max`: null past it, whatever Content-Length said. */
async function cappedBytes(req: Request, max: number): Promise<Uint8Array | null> {
  const said = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(said) && said > max) return null;
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  return Buffer.concat(parts);
}

/** Part `n`'s length of an upload of `size` in parts of `partSize`. */
const partLength = (size: number, partSize: number, n: number) => Math.min(partSize, size - n * partSize);

const missingOf = (total: number, have: readonly number[]) => {
  const s = new Set(have);
  return Array.from({ length: total }, (_, i) => i).filter((i) => !s.has(i));
};

function refusal(e: unknown): NextResponse {
  if (e instanceof AttachRefusal) return fail(e.status, `Not attached: ${e.message}.`);
  if (e instanceof ChatError) return fail(e.status, e.message);
  if (e instanceof ChiefNotReady) return fail(503, e.message);
  throw e;
}

export function attachApi(d: AttachApiDeps) {
  /** The sender's own upload, or null (another's, unknown, or not an id: the same 404). */
  const ownUpload = async (me: Viewer, id: string): Promise<Attachment | null> => {
    if (!ATTACHMENT_ID_RE.test(id)) return null;
    const a = await d.store.get(id);
    return a && a.origin === "user" && a.bySubject === me.subject ? a : null;
  };

  /** Drop an upload: its record removed, its files gone. */
  const drop = async (id: string, why: string) => {
    await d.store.markRemoved([id], why);
    await removeFiles(await d.root(), id);
  };

  return {
    /** POST {name, size}: an upload begins. Its type is checked from part 0's bytes, and again whole at the end. */
    async create(req: Request): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      const bytes = await cappedBytes(req, ATTACH_LIMITS.createBytes);
      if (!bytes) return fail(413, "Too much at once.");
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
      } catch {
        return fail(400, 'Send JSON: {"name": "…", "size": <bytes>}.');
      }
      if (typeof body.name !== "string") return fail(400, '"name" is the file\'s name (kept as a label).');
      const size = body.size;
      if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1) return fail(400, '"size" is the file\'s size in bytes.');
      if (size > ATTACH_MAX_BYTES) return fail(413, `Not attached: ${LIMITS_WORDS}; this is ${formatBytes(size)}.`);
      try {
        if ((await d.store.openUploads(me.subject)) >= ATTACH_LIMITS.openUploadsPerPerson) return fail(429, `${ATTACH_LIMITS.openUploadsPerPerson} uploads at once is the most: send or remove some first.`);
        if ((await d.store.uploadsSince(me.subject, 3_600_000)) >= ATTACH_LIMITS.uploadsPerHour) return fail(429, `${ATTACH_LIMITS.uploadsPerHour} uploads an hour is the most: wait a little.`);
        const root = await d.root();
        if ((await d.free(root)) - size < ATTACH_LIMITS.freeFloorBytes) return fail(507, "Not attached: this server is short of disk space for attachments now.");
        const room = await d.store.makeRoom(size);
        if (!room.ok) return fail(507, `Not attached: ${room.why}.`);
        const id = newAttachmentId();
        await prepareUpload(root, id);
        const partsTotal = Math.ceil(size / d.partBytes);
        await d.store.createUpload({ publicId: id, label: attachLabel(body.name), size, partSize: d.partBytes, partsTotal, by: me });
        return json(201, { id, partSize: d.partBytes, parts: partsTotal, limits: { imageBytes: ATTACH_LIMITS.imageBytes, videoBytes: ATTACH_LIMITS.videoBytes, fileBytes: ATTACH_LIMITS.fileBytes } });
      } catch (e) {
        return refusal(e);
      }
    },

    /** PUT the raw bytes of part n: its exact length; part 0 says at once whether it is a picture, a video or a file. */
    async part(req: Request, id: string, nText: string): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      try {
        const a = await ownUpload(me, id);
        if (!a) return fail(404, NOT_FOUND);
        if (a.state !== "uploading" || !a.partSize || !a.partsTotal) return fail(409, a.state === "ready" ? "That upload is complete." : "That upload was dropped: attach the file again.");
        const n = /^\d{1,6}$/.test(nText) ? Number(nText) : -1;
        if (n < 0 || n >= a.partsTotal) return fail(400, `Parts are 0 to ${a.partsTotal - 1}.`);
        const want = partLength(a.size, a.partSize, n);
        const bytes = await cappedBytes(req, want);
        if (!bytes) return fail(413, `Part ${n} is ${want} bytes.`);
        if (bytes.byteLength !== want) return fail(400, `Part ${n} is ${want} bytes, not ${bytes.byteLength}.`);
        if (n === 0) {
          const t = detectAttachment(bytes.subarray(0, ATTACH_LIMITS.headBytes));
          if (!t.ok) {
            await drop(id, `refused: ${t.why}`);
            return fail(415, `Not attached: ${t.why}.`);
          }
          // (a database before migration 0049 takes pictures and videos only: said now, not after the whole file; 415,
          // which the page doesn't send again)
          if (t.kind === "file" && !(await d.store.filesReady())) {
            await drop(id, "refused: files aren't ready on this server (migration 0049)");
            return fail(415, new FilesNotReady().message);
          }
          const big = sizeRefusal(t.kind, a.size);
          if (big) {
            await drop(id, `refused: ${big}`);
            return fail(413, `Not attached: ${big}.`);
          }
        }
        await writeUploadPart(await d.root(), id, n * a.partSize, bytes);
        const parts = await d.store.addPart(id, n);
        return json(200, { received: parts.length, parts: a.partsTotal, missing: missingOf(a.partsTotal, parts) });
      } catch (e) {
        return refusal(e);
      }
    },

    /** POST: every part there, the whole checked (size, type, its limit), hashed and kept: the attachment, ready. */
    async complete(req: Request, id: string): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      try {
        const a = await ownUpload(me, id);
        if (!a) return fail(404, NOT_FOUND);
        if (a.state === "ready") return json(200, { attachment: attachmentView(a), repeated: true });
        if (a.state !== "uploading" || !a.partsTotal) return fail(409, "That upload was dropped: attach the file again.");
        const missing = missingOf(a.partsTotal, a.parts);
        if (missing.length) return json(409, { error: `${missing.length} part(s) still missing.`, missing });
        let f: StoredFile;
        try {
          f = await finishUpload(await d.root(), id, a.size, a.label);
        } catch (e) {
          if (e instanceof AttachRefusal) await drop(id, `refused: ${e.message}`);
          throw e;
        }
        let done: Attachment | null;
        try {
          done = await d.store.markReady(id, f);
        } catch (e) {
          if (e instanceof FilesNotReady) await drop(id, "refused: files aren't ready on this server (migration 0049)");
          throw e;
        }
        if (!done) return fail(409, "That upload was dropped meanwhile.");
        return json(200, { attachment: attachmentView(done) });
      } catch (e) {
        return refusal(e);
      }
    },

    /** DELETE: the sender drops an upload not sent with a message (one sent stays with its message). */
    async remove(req: Request, id: string): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      try {
        const a = await ownUpload(me, id);
        if (!a) return fail(404, NOT_FOUND);
        if (a.messageId !== null) return fail(409, "It was sent with a message: it stays there.");
        if (a.state !== "removed") await drop(id, "removed by its sender before sending");
        return json(200, { ok: true });
      } catch (e) {
        return refusal(e);
      }
    },

    /**
     * GET (or HEAD) the bytes: anyone signed in for an attachment of a message, its sender for an upload not sent yet.
     * One range → 206 streamed from disk; a bad one → 416; else the whole file. A file that is no picture or video is
     * always a download (attachmentHeaders).
     */
    async serve(req: Request, id: string): Promise<Response> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      if (!ATTACHMENT_ID_RE.test(id)) return fail(404, NOT_FOUND);
      let a: Attachment | null;
      try {
        a = await d.store.get(id);
      } catch (e) {
        return refusal(e);
      }
      // what it is from its record, holding together (a picture or a video of MEDIA, or a file), else nothing is served
      const type = a && a.state === "ready" ? recordType(a) : null;
      if (!a || !type) return fail(404, NOT_FOUND);
      if (a.messageId === null && a.bySubject !== me.subject) return fail(404, NOT_FOUND);
      // the path from the id and the detected type's own extension (a file's .bin), never from anything the request says
      const mime = type.mime;
      const p = storedPath(await d.root(), a.publicId, type.ext);
      const st = await fs.lstat(p).catch(() => null);
      if (!st?.isFile()) {
        await d.store.markRemoved([a.publicId], "its file was missing from the store").catch(() => 0);
        return fail(404, "Its file is gone from the store.");
      }
      const download = new URL(req.url).searchParams.get("download") === "1";
      const headers = attachmentHeaders({ ...a, mime }, download);
      const head = req.method === "HEAD";
      const range = parseRange(req.headers.get("range"), st.size);
      if (range.kind === "unsatisfiable") return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${st.size}` } });
      if (range.kind === "part") {
        const len = range.end - range.start + 1;
        return new Response(head ? null : fileStream(p, range.start, range.end), {
          status: 206,
          headers: { ...headers, "content-range": `bytes ${range.start}-${range.end}/${st.size}`, "content-length": String(len) },
        });
      }
      return new Response(head || st.size === 0 ? null : fileStream(p, 0, st.size - 1), { status: 200, headers: { ...headers, "content-length": String(st.size) } });
    },
  };
}

export type AttachApi = ReturnType<typeof attachApi>;
