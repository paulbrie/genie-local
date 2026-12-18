// Peers, file transfers over HTTP (files.test.ts, on a store in memory and a quarantine in a temporary folder):
// `GET|POST /api/peer/files`, `GET|DELETE /api/peer/files/<id>`, `PUT /api/peer/files/<id>/parts/<n>` and
// `POST /api/peer/files/<id>/complete`, for a key with the `files` scope (403 without), authenticated as every peer
// route is (api.ts: its allowed addresses, paused, revoked, expired). The rules are files-core.ts, the disk
// files-disk.ts, the database files-store.ts; ./files-app.ts binds them to the app. A part is read whole (at most its
// size, 8 MiB at the very most) and checked before a byte of it is written; the file is hashed only by `complete`;
// nothing of it is ever sent back. One log line per transfer announced, completed, refused or deleted, never its name.

import { createHash } from "node:crypto";

import { NextResponse } from "next/server";

import type { RateLimiter } from "../portal/core";
import { answer, authenticate, fail, guarded, type PeerApiDeps } from "./api";
import {
  ANNOUNCE_LIMIT,
  diskRefusal,
  FILE_ID_RE,
  FILE_LIMITS,
  FILE_READ_LIMIT,
  fileView,
  missingParts,
  newFileId,
  PART_LIMIT,
  partLength,
  partNumberOf,
  partShaOf,
  partSizesOf,
  parseAnnounce,
  REASONS,
  SENDING_STATES,
  storedDirOf,
  type Announce,
  type PeerFile,
} from "./files-core";
import { bytesOf, ensureRoot, freeBytes, hashFile, prepareStored, promote, removeStored, writePart } from "./files-disk";
import type { AnnounceResult, VerifyOutcome } from "./files-store";

/** What the file API needs of the database (files-store.ts, bound to a db). */
export type PeerFilesStore = {
  announce(keyId: number, a: Announce, publicId: string, dirOf: (publicId: string) => string, prepare: (dir: string) => Promise<void>): Promise<AnnounceResult>;
  fileOf(keyId: number, publicId: string): Promise<PeerFile | null>;
  filesOf(keyId: number): Promise<PeerFile[]>;
  recordPart(id: number, n: number): Promise<PeerFile | null>;
  claimVerify(id: number): Promise<PeerFile | null>;
  releaseVerify(id: number): Promise<void>;
  finishVerify(id: number, o: VerifyOutcome): Promise<PeerFile | null>;
  peerDelete(keyId: number, publicId: string): Promise<PeerFile | null>;
  markRemoved(id: number): Promise<void>;
};

export type PeerFilesDeps = PeerApiDeps & {
  files: PeerFilesStore;
  /** in memory, per process, one per window */
  fileLimiters: { parts: RateLimiter; announces: RateLimiter; reads: RateLimiter };
  /** the quarantine (files-core.ts' quarantineRootOf) */
  root: string;
  /** folders the quarantine may not be in nor hold (the repository, the projects, the admin's own) */
  forbidden: readonly string[];
  /** free bytes on the quarantine's volume (tests give their own) */
  freeBytes?: (p: string) => Promise<number>;
  /** the part size offered and the largest taken (files-core.ts' partSizesOf) */
  sizes?: { partSize: number; maxPartSize: number };
  /** a file was received and verified: tell the chief soon (the sweeper, where it runs) */
  received?: () => void;
  newId?: () => string;
  /** how long `complete` waits for parts being written (tests) */
  writesWaitMs?: number;
};

// The parts being written now, by transfer, in this process: `complete` waits for them before it hashes, and a part
// re-reads its transfer's state once counted here, so none is written into a file being checked.
type Writing = { count: number; waiters: (() => void)[] };
const g = globalThis as { __peerFileWrites?: Map<string, Writing> };
const writing = (g.__peerFileWrites ??= new Map());

function beginWrite(publicId: string): () => void {
  const w = writing.get(publicId) ?? { count: 0, waiters: [] };
  w.count++;
  writing.set(publicId, w);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    w.count--;
    if (w.count === 0) {
      writing.delete(publicId);
      for (const f of w.waiters.splice(0)) f();
    }
  };
}

/** True once no part of the transfer is being written, false if that took longer than `ms`. */
function writesDone(publicId: string, ms: number): Promise<boolean> {
  const w = writing.get(publicId);
  if (!w) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    w.waiters.push(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** Read a request's body as bytes, at most `max`: null past it, whatever Content-Length said. */
async function cappedBytes(req: Request, max: number): Promise<Buffer | null> {
  const said = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(said) && said > max) return null;
  if (!req.body) return Buffer.alloc(0);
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

const retryAfter = (ms: number) => ({ "retry-after": String(Math.max(1, Math.ceil(ms / 1000))) });

/** The file API's handlers, bound to their dependencies. */
export function peerFilesApi(d: PeerFilesDeps) {
  const log = d.log ?? ((line: string) => console.warn(line));
  const at = `${d.basePath.replace(/\/$/, "")}/api/peer`;
  const sizes = d.sizes ?? partSizesOf();
  const free = d.freeBytes ?? freeBytes;

  /** Authenticated, with the scope: the key, or the answer to give. */
  async function scoped(req: Request) {
    const a = await authenticate(req, d);
    if (a instanceof NextResponse) return a;
    if (!a.key.scopes.includes("files")) return fail(403, "forbidden", "This key has no files scope: ask the server's owner.");
    return a;
  }

  function limited(limiter: RateLimiter, key: string, limit: [number, number], what: string) {
    if (limiter.take(key, limit)) return null;
    return fail(429, "rate_limited", what, retryAfter(limiter.waitMs(key, limit)));
  }

  const reads = (keyId: number) => limited(d.fileLimiters.reads, `files-read:${keyId}`, FILE_READ_LIMIT, `${FILE_LIMITS.readsPerMinute} file requests a minute at most.`);
  const notFound = () => fail(404, "not_found", "No such transfer of this key's.");
  const view = (f: PeerFile, full = true) => fileView(f, at, full);
  const stateAnswer = (status: number, code: string, f: PeerFile, message: string, headers: Record<string, string> = {}) =>
    answer(status, { error: { code, message }, file: view(f) }, headers);

  /** Its bytes removed from quarantine, and noted: a failure is left to the sweeper, which tries again. */
  async function discard(f: PeerFile) {
    try {
      await removeStored(d.root, f.dir);
      await d.files.markRemoved(f.id);
    } catch (e) {
      log(`[peers] files #${f.id}: removal left to the sweeper (${e instanceof Error ? e.message : String(e)})`);
    }
  }

  /** The answer for a transfer that isn't in a state for what was asked. */
  function wrongState(f: PeerFile): NextResponse {
    if (f.state === "verifying") return stateAnswer(409, "verifying", f, "Its size and SHA-256 are being checked: ask again in a moment.", retryAfter(2000));
    if (f.state === "accepted") return stateAnswer(409, "accepted", f, "It was accepted: it is this server's now.");
    if (f.state === "received") return stateAnswer(409, "received", f, "It was received and verified already: nothing more can be sent to it.");
    if (SENDING_STATES.includes(f.state)) return stateAnswer(409, "incomplete", f, "Parts are missing.");
    return stateAnswer(409, "not_uploading", f, `It is over (${f.state}): announce the file again to send it anew.`);
  }

  return {
    /** GET /api/peer/files: the key's transfers, latest first. */
    list: (req: Request) =>
      guarded(d, async () => {
        const a = await scoped(req);
        if (a instanceof NextResponse) return a;
        return reads(a.key.id) ?? answer(200, { files: (await d.files.filesOf(a.key.id)).map((f) => view(f, false)) });
      }),

    /** POST /api/peer/files {name, size, sha256, note?, partSize?}: a new transfer. */
    announce: (req: Request) =>
      guarded(d, async () => {
        const a = await scoped(req);
        if (a instanceof NextResponse) return a;
        const lim = limited(d.fileLimiters.announces, `files-announce:${a.key.id}`, ANNOUNCE_LIMIT, `${FILE_LIMITS.announcesPerHour} announcements an hour at most.`);
        if (lim) return lim;
        const text = await cappedBytes(req, FILE_LIMITS.announceBytes);
        if (text === null) return fail(413, "too_large", `An announcement is ${FILE_LIMITS.announceBytes} bytes of JSON at most.`);
        let json: unknown;
        try {
          json = JSON.parse(text.toString("utf8"));
        } catch {
          return fail(400, "bad_request", 'Send JSON: {"name": "…", "size": <bytes>, "sha256": "<64 hex>"}.');
        }
        const p = parseAnnounce(json, sizes);
        if (!p.ok) return fail(p.status, p.code, p.message);
        await ensureRoot(d.root, d.forbidden);
        const disk = diskRefusal(await free(d.root), p.value.size);
        if (disk) {
          log(`[peers] files key=${a.key.name} refused ${p.value.size} bytes: short of disk space`);
          return fail(disk.status, disk.code, disk.message);
        }
        const r = await d.files.announce(
          a.key.id,
          p.value,
          (d.newId ?? newFileId)(),
          (publicId) => storedDirOf(d.root, a.key.id, publicId),
          (dir) => prepareStored(d.root, dir),
        );
        if (r.kind === "refused") return fail(r.refusal.status, r.refusal.code, r.refusal.message);
        log(`[peers] files key=${a.key.name} #${r.file.id} announced: ${r.file.size} bytes in ${r.file.partsTotal} parts`);
        return answer(201, view(r.file, false), { location: `${at}/files/${r.file.publicId}` });
      }),

    /** GET /api/peer/files/<id>: its state and the parts missing. */
    state: (req: Request, id: string) =>
      guarded(d, async () => {
        const a = await scoped(req);
        if (a instanceof NextResponse) return a;
        const lim = reads(a.key.id);
        if (lim) return lim;
        const f = FILE_ID_RE.test(id) ? await d.files.fileOf(a.key.id, id) : null;
        return f ? answer(200, view(f)) : notFound();
      }),

    /** PUT /api/peer/files/<id>/parts/<n>: a part's raw bytes, written at its place (again: replaced). */
    part: (req: Request, id: string, nText: string) =>
      guarded(d, async () => {
        const a = await scoped(req);
        if (a instanceof NextResponse) return a;
        const lim = limited(d.fileLimiters.parts, `files-part:${a.key.id}`, PART_LIMIT, `${FILE_LIMITS.partsPerMinute} parts a minute at most.`);
        if (lim) return lim;
        const f = FILE_ID_RE.test(id) ? await d.files.fileOf(a.key.id, id) : null;
        if (!f) return notFound();
        if (!SENDING_STATES.includes(f.state)) return wrongState(f);
        const n = partNumberOf(nText, f.partsTotal);
        if (n === null) return fail(400, "bad_part", `Its parts are numbered 0 to ${f.partsTotal - 1}.`);
        const expected = partLength(f.size, f.partSize, n);
        const bytes = await cappedBytes(req, expected);
        if (bytes === null) return fail(413, "part_too_large", `Part ${n} is ${expected} bytes; this one is larger.`);
        if (bytes.length !== expected) return fail(400, "wrong_part_size", `Part ${n} is ${expected} bytes (from byte ${n * f.partSize}); this one has ${bytes.length}.`);
        const said = partShaOf(req.headers);
        if (said === null) return fail(400, "bad_request", "X-Part-Sha256 must be 64 hexadecimal characters.");
        if (said !== undefined) {
          const got = createHash("sha256").update(bytes).digest("hex");
          if (got !== said) return fail(422, "part_checksum_mismatch", `Part ${n}'s bytes have SHA-256 ${got}, not the ${said} sent with it: not kept. Send it again.`);
        }
        const disk = diskRefusal(await free(d.root), 0);
        if (disk) return fail(disk.status, disk.code, disk.message);
        const end = beginWrite(f.publicId);
        try {
          // (once counted, read again: a completion that began meanwhile has the file, and this part is refused)
          const now = await d.files.fileOf(a.key.id, id);
          if (!now || !SENDING_STATES.includes(now.state) || !now.dir) return now ? wrongState(now) : notFound();
          try {
            await writePart(now.dir, n * now.partSize, bytes);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
            const gone = await d.files.fileOf(a.key.id, id);
            return gone ? wrongState(gone) : notFound();
          }
          const r = await d.files.recordPart(now.id, n);
          if (!r) {
            const moved = await d.files.fileOf(a.key.id, id);
            return moved ? wrongState(moved) : notFound();
          }
          const missing = missingParts(r.partsTotal, r.parts).length;
          return answer(200, { id: r.publicId, part: n, bytes: expected, received: r.parts.length, parts: r.partsTotal, missingCount: missing, state: r.state, ...(missing ? {} : { next: `POST ${at}/files/${r.publicId}/complete` }) });
        } finally {
          end();
        }
      }),

    /** POST /api/peer/files/<id>/complete: the size and SHA-256 checked; received, or discarded (422). */
    complete: (req: Request, id: string) =>
      guarded(d, async () => {
        const a = await scoped(req);
        if (a instanceof NextResponse) return a;
        const lim = reads(a.key.id);
        if (lim) return lim;
        const f = FILE_ID_RE.test(id) ? await d.files.fileOf(a.key.id, id) : null;
        if (!f) return notFound();
        if (f.state === "received" || f.state === "accepted") return answer(200, view(f));
        if (!SENDING_STATES.includes(f.state)) return wrongState(f);
        const missing = missingParts(f.partsTotal, f.parts);
        if (missing.length) return stateAnswer(409, "incomplete", f, `${missing.length} of its ${f.partsTotal} parts are missing (file.missing lists them).`);
        const claimed = await d.files.claimVerify(f.id);
        if (!claimed) {
          const now = await d.files.fileOf(a.key.id, id);
          if (!now) return notFound();
          return now.state === "received" || now.state === "accepted" ? answer(200, view(now)) : wrongState(now);
        }
        let outcome: VerifyOutcome;
        try {
          if (!(await writesDone(claimed.publicId, d.writesWaitMs ?? 60_000))) {
            await d.files.releaseVerify(claimed.id);
            return stateAnswer(409, "parts_arriving", claimed, "Parts of it are still being written: complete it once they're answered.", retryAfter(5000));
          }
          const p = claimed.dir ? await bytesOf(claimed.dir) : null;
          const h = p ? await hashFile(p) : { sha256: null, size: 0 };
          if (h.size !== claimed.size) outcome = { state: "rejected", computed: h.sha256, reason: REASONS.size(h.size, claimed.size) };
          else if (h.sha256 !== claimed.sha256) outcome = { state: "rejected", computed: h.sha256, reason: REASONS.checksum(h.sha256!) };
          else {
            await promote(claimed.dir!);
            outcome = { state: "received", computed: h.sha256 };
          }
        } catch (e) {
          // (the check can be asked for again at once, rather than after its claim runs out)
          await d.files.releaseVerify(claimed.id).catch(() => {});
          throw e;
        }
        const done = await d.files.finishVerify(claimed.id, outcome);
        if (!done || done.state !== "received") {
          // rejected: its bytes go; or ended by the chief while it was checked
          const now = done ?? (await d.files.fileOf(a.key.id, id));
          if (now) await discard(now);
          if (!done) return now ? wrongState(now) : notFound();
          log(`[peers] files key=${a.key.name} #${done.id} rejected: ${outcome.state === "rejected" ? outcome.reason.split(":")[0] : ""}`);
          const code = outcome.state === "rejected" && outcome.reason.startsWith("size_mismatch") ? "size_mismatch" : "checksum_mismatch";
          return stateAnswer(422, code, done, done.reason ?? "The bytes received don't match what was announced: discarded.");
        }
        log(`[peers] files key=${a.key.name} #${done.id} received: ${done.size} bytes, SHA-256 as announced`);
        d.received?.();
        return answer(200, view(done));
      }),

    /** DELETE /api/peer/files/<id>: drops a transfer not yet accepted, its bytes removed. */
    remove: (req: Request, id: string) =>
      guarded(d, async () => {
        const a = await scoped(req);
        if (a instanceof NextResponse) return a;
        const lim = reads(a.key.id);
        if (lim) return lim;
        const f = FILE_ID_RE.test(id) ? await d.files.fileOf(a.key.id, id) : null;
        if (!f) return notFound();
        if (f.state === "rejected" || f.state === "expired" || f.state === "deleted") return answer(200, view(f));
        if (f.state === "accepted" || f.state === "verifying") return wrongState(f);
        const r = await d.files.peerDelete(a.key.id, id);
        if (!r) {
          const now = await d.files.fileOf(a.key.id, id);
          return now ? (now.state === "deleted" ? answer(200, view(now)) : wrongState(now)) : notFound();
        }
        await discard(r);
        log(`[peers] files key=${a.key.name} #${r.id} deleted by its peer`);
        return answer(200, view(r));
      }),
  };
}

export type PeerFilesApi = ReturnType<typeof peerFilesApi>;
