// The Chief of Staff page's attachments on disk (attach-disk.test.ts): one flat store outside the repository and every
// project (CHIEF_ATTACHMENTS_DIR, else ~/.local/share/spiridush/chief-attachments; 0700), each attachment one file named
// by its generated id and the extension of its detected type (`ca_….png`, 0600), so the chief's tools open it for what
// it is; a file that is no picture or video is `ca_….bin`, never under the sender's extension, so nothing opens it for
// what its name says. `ca_….part` while the CLI copies one in, `ca_….upload` while a person's arrives in parts. Every
// path here is made from an id that matched ATTACHMENT_ID_RE and an extension of ours (storedPath): nothing a request
// or a record says is ever used as a path, so none can reach outside the store. No "server-only" import: the API and
// the CLI use it.

import { createHash } from "node:crypto";
import { constants, createReadStream, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { rootRefusal } from "../peers/files-core";
import {
  ATTACH_EXTS,
  ATTACH_LIMITS,
  ATTACH_MAX_BYTES,
  ATTACHMENT_ID_RE,
  attachLabel,
  detectAttachment,
  formatBytes,
  imageSize,
  LIMITS_WORDS,
  moovInfo,
  newAttachmentId,
  sizeRefusal,
  webmInfo,
  type AttachKind,
  type AttachMime,
  type VideoInfo,
} from "./attach-core";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
/** a copy under way (the CLI), a person's upload arriving */
export const COPYING = "part";
export const UPLOADING = "upload";
export const STORED_EXTS = [...ATTACH_EXTS, COPYING, UPLOADING] as const;

/** The store: CHIEF_ATTACHMENTS_DIR, else ~/.local/share/spiridush/chief-attachments. */
export function attachRootOf(env: Record<string, string | undefined> = process.env, home: string = os.homedir()): string {
  return path.resolve(env.CHIEF_ATTACHMENTS_DIR || path.join(home, ".local", "share", "spiridush", "chief-attachments"));
}

/**
 * An attachment's file: <root>/<id>.<ext>, from an id that is one (`ca_` + 20 of a-z2-7) and an extension of ours.
 * Throws for anything else, so no id or extension from a request or a record can make another path.
 */
export function storedPath(root: string, id: string, ext: string): string {
  if (!ATTACHMENT_ID_RE.test(id)) throw new Error("not an attachment's id");
  if (!(STORED_EXTS as readonly string[]).includes(ext)) throw new Error("not an attachment's extension");
  const dir = path.resolve(root);
  const p = path.join(dir, `${id}.${ext}`);
  if (path.dirname(p) !== dir) throw new Error("not in the attachments' store");
  return p;
}

/** The store's folder, made 0700 if missing; refused inside the repository, a project or the admin (`forbidden`). */
export async function ensureStore(root: string, forbidden: readonly string[]): Promise<void> {
  const why = rootRefusal(root, forbidden);
  if (why) throw new Error(why.replace("the quarantine's folder", "the attachments' folder"));
  await fs.mkdir(root, { recursive: true, mode: DIR_MODE });
  const st = await fs.lstat(root);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("the attachments' folder isn't a plain folder");
  if ((st.mode & 0o777) !== DIR_MODE) await fs.chmod(root, DIR_MODE);
}

/** Free bytes on the volume holding `p`. */
export async function freeBytes(p: string): Promise<number> {
  const s = await fs.statfs(p);
  return Number(s.bavail) * Number(s.bsize);
}

/** Something that can't be attached, in words, with the HTTP status the API answers it with. */
export class AttachRefusal extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 413 | 415 | 507 = 415,
  ) {
    super(message);
  }
}

/**
 * What a file in the store is: its type (from its bytes), and its size on screen and duration when cheaply known; a
 * file that is no picture or video has none, and `note` when it looked like one (why it isn't shown).
 */
export type Probed = { mime: AttachMime; kind: AttachKind; ext: string; note?: string | null } & VideoInfo;

/** The first `n` bytes of an open file (fewer when it is shorter). */
async function headOf(fh: fs.FileHandle, n: number): Promise<Uint8Array> {
  const buf = Buffer.alloc(n);
  const { bytesRead } = await fh.read(buf, 0, n, 0);
  return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
}

/** An MP4 or MOV's top-level boxes walked (headers only) to its `moov`, read whole when not too large. */
async function moovOf(fh: fs.FileHandle, fileSize: number): Promise<VideoInfo> {
  const head = Buffer.alloc(16);
  for (let at = 0, n = 0; at + 8 <= fileSize && n < 64; n++) {
    const { bytesRead } = await fh.read(head, 0, 16, at);
    if (bytesRead < 8) break;
    let len = head.readUInt32BE(0);
    let hdr = 8;
    if (len === 1 && bytesRead >= 16) {
      len = Number(head.readBigUInt64BE(8));
      hdr = 16;
    } else if (len === 0) len = fileSize - at;
    if (len < hdr) break;
    if (head.toString("latin1", 4, 8) === "moov") {
      if (len - hdr > ATTACH_LIMITS.moovBytes) break;
      const moov = Buffer.alloc(len - hdr);
      const r = await fh.read(moov, 0, moov.length, at + hdr);
      return moovInfo(new Uint8Array(moov.buffer, moov.byteOffset, r.bytesRead));
    }
    at += len;
  }
  return { width: null, height: null, durationMs: null };
}

/** What the file at `p` is, from its bytes: a picture, a video, or else a file; an AttachRefusal (415) when empty. */
export async function probe(p: string): Promise<Probed> {
  const fh = await fs.open(p, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = await fh.stat();
    const head = await headOf(fh, ATTACH_LIMITS.headBytes);
    const d = detectAttachment(head);
    if (!d.ok) throw new AttachRefusal(d.why, 415);
    if (d.kind === "file") return { mime: d.mime, kind: d.kind, ext: d.ext, note: d.note, width: null, height: null, durationMs: null };
    if (d.kind === "image") {
      const s = imageSize(head, d.mime);
      return { mime: d.mime, kind: d.kind, ext: d.ext, width: s?.width ?? null, height: s?.height ?? null, durationMs: null };
    }
    const info = d.mime === "video/webm" ? webmInfo(head) : await moovOf(fh, st.size);
    return { mime: d.mime, kind: d.kind, ext: d.ext, ...info };
  } finally {
    await fh.close();
  }
}

/** An attachment in the store, ready: what its record keeps. */
export type StoredFile = Probed & { id: string; path: string; label: string; size: number; sha256: string };

/** Removes an attachment's files (whatever stage it was at): only <root>/<id>.<ext> for the extensions of ours. */
export async function removeFiles(root: string, id: string): Promise<void> {
  if (!ATTACHMENT_ID_RE.test(id)) return;
  for (const ext of STORED_EXTS) await fs.rm(storedPath(root, id, ext), { force: true });
}

/** The file at `tmp` checked (type, the limit of its kind), hashed and renamed <id>.<ext>. Removed when refused. */
async function settle(root: string, id: string, tmp: string, label: string): Promise<StoredFile> {
  try {
    const info = await probe(tmp);
    const st = await fs.lstat(tmp);
    const refused = sizeRefusal(info.kind, st.size);
    if (refused) throw new AttachRefusal(refused, 413);
    const h = createHash("sha256");
    for await (const chunk of createReadStream(tmp)) h.update(chunk as Buffer);
    const final = storedPath(root, id, info.ext);
    await fs.rename(tmp, final);
    await fs.chmod(final, FILE_MODE);
    return { ...info, id, path: final, label, size: st.size, sha256: h.digest("hex") };
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  }
}

/**
 * The CLI's attach: a COPY of the file at `src` taken into the store now (a later change or deletion of the original
 * doesn't matter), checked from the copy's bytes, under a new id. A regular file only (a link is followed to one),
 * 500 MiB at most (a picture 25 MiB, a file that is no picture or video 200 MiB); refused with the reason otherwise,
 * nothing left behind.
 */
export async function copyIn(root: string, src: string, opts: { free?: (p: string) => Promise<number>; id?: string } = {}): Promise<StoredFile> {
  let real: string;
  try {
    real = await fs.realpath(path.resolve(src));
  } catch {
    throw new AttachRefusal(`no file ${src}`, 404);
  }
  const st = await fs.stat(real);
  if (!st.isFile()) throw new AttachRefusal(`${src} isn't a file`, 400);
  if (st.size === 0) throw new AttachRefusal(`${src} is empty`, 400);
  if (st.size > ATTACH_MAX_BYTES) throw new AttachRefusal(`${src} is ${formatBytes(st.size)}: ${LIMITS_WORDS}`, 413);
  const free = await (opts.free ?? freeBytes)(root);
  if (free - st.size < ATTACH_LIMITS.freeFloorBytes) throw new AttachRefusal("this server is short of disk space for attachments now", 507);
  const id = opts.id ?? newAttachmentId();
  const tmp = storedPath(root, id, COPYING);
  const input = await fs.open(real, constants.O_RDONLY | constants.O_NOFOLLOW);
  const out = await fs.open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, FILE_MODE);
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let copied = 0;
    for (;;) {
      const { bytesRead } = await input.read(buf, 0, buf.length, copied);
      if (!bytesRead) break;
      copied += bytesRead;
      // (it grew while copied: never past the limit)
      if (copied > ATTACH_MAX_BYTES) throw new AttachRefusal(`${src} grew past ${formatBytes(ATTACH_MAX_BYTES)} while it was copied`, 413);
      let done = 0;
      while (done < bytesRead) done += (await out.write(buf, done, bytesRead - done, copied - bytesRead + done)).bytesWritten;
    }
  } catch (e) {
    await out.close().catch(() => {});
    await fs.rm(tmp, { force: true });
    throw e;
  } finally {
    await input.close().catch(() => {});
  }
  await out.close();
  return settle(root, id, tmp, attachLabel(path.basename(src)));
}

// ─── A person's upload, in parts ────────────────────────────────────────────

/** A new upload's empty file, <root>/<id>.upload (0600, never over one). */
export async function prepareUpload(root: string, id: string): Promise<void> {
  const fh = await fs.open(storedPath(root, id, UPLOADING), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, FILE_MODE);
  await fh.close();
}

/** A part's bytes written at `offset` of the upload's file (never following a link). */
export async function writeUploadPart(root: string, id: string, offset: number, bytes: Uint8Array): Promise<void> {
  const fh = await fs.open(storedPath(root, id, UPLOADING), constants.O_WRONLY | constants.O_NOFOLLOW);
  try {
    let done = 0;
    while (done < bytes.byteLength) done += (await fh.write(bytes, done, bytes.byteLength - done, offset + done)).bytesWritten;
  } finally {
    await fh.close();
  }
}

/** The upload complete: its size checked, then its type, the limit of its kind, its hash; renamed <id>.<ext>. */
export async function finishUpload(root: string, id: string, size: number, label: string): Promise<StoredFile> {
  const tmp = storedPath(root, id, UPLOADING);
  const st = await fs.lstat(tmp).catch(() => null);
  if (!st?.isFile()) throw new AttachRefusal("its bytes aren't here any more: send it again", 404);
  if (st.size !== size) throw new AttachRefusal(`${st.size} bytes arrived, not the ${size} announced`, 409);
  return settle(root, id, tmp, label);
}

/** Bytes `start` to `end` (inclusive) of a file, streamed from disk (never read whole into memory). */
export function fileStream(p: string, start: number, end: number): ReadableStream<Uint8Array> {
  return Readable.toWeb(createReadStream(p, { start, end, highWaterMark: 256 * 1024 })) as ReadableStream<Uint8Array>;
}

/** The store's files that are attachments' (by name), with their ids and ages: the sweeper's view of the disk. */
export async function storeFiles(root: string): Promise<{ id: string; ext: string; size: number; mtimeMs: number }[]> {
  const names = await fs.readdir(root).catch(() => [] as string[]);
  const out: { id: string; ext: string; size: number; mtimeMs: number }[] = [];
  for (const name of names) {
    const m = /^(ca_[a-z2-7]{20})\.([a-z0-9]+)$/.exec(name);
    if (!m || !(STORED_EXTS as readonly string[]).includes(m[2])) continue;
    const st = await fs.lstat(path.join(root, name)).catch(() => null);
    if (st?.isFile()) out.push({ id: m[1], ext: m[2], size: st.size, mtimeMs: st.mtimeMs });
  }
  return out;
}
