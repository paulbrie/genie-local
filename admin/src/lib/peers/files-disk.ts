// Peers, file transfers on disk (files.test.ts): the quarantine (FILE_LIMITS, files-core.ts' quarantineRootOf), a
// folder per transfer named by generated ids (<root>/<key id>/<transfer id>, 0700), one file in it, written 0600 at
// each part's place and never executable: `data.part` while it arrives, `data` once its SHA-256 matched. Nothing here
// opens a file for anything but writing its parts, hashing it and copying it out on the chief's `accept`: never
// unpacked, parsed, previewed or served. No "server-only" import: the API and the CLI both use it.

import { createHash } from "node:crypto";
import { constants, createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";

import { acceptDirRefusal, FILE_ID_RE, isStoredDir, rootRefusal, safeFileName, storedDirOf, type AcceptRoot, type PeerFile } from "./files-core";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const ACCEPTED_MODE = 0o644;
/** the bytes while they arrive, and once verified */
export const PARTIAL = "data.part";
export const VERIFIED = "data";

/** Free bytes on the volume holding `p` (the quarantine's). */
export async function freeBytes(p: string): Promise<number> {
  const s = await fs.statfs(p);
  return Number(s.bavail) * Number(s.bsize);
}

/** A folder, made if missing, 0700 whatever the umask; refused if it is a symbolic link or not a folder. */
async function privateDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: DIR_MODE });
  const st = await fs.lstat(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("the quarantine's folder isn't a plain folder");
  if ((st.mode & 0o777) !== DIR_MODE) await fs.chmod(dir, DIR_MODE);
}

/**
 * The quarantine's root, made 0700 if missing; refused (an Error in words) inside the repository, a project or the
 * admin's own folder (`forbidden`).
 */
export async function ensureRoot(root: string, forbidden: readonly string[]): Promise<void> {
  const why = rootRefusal(root, forbidden);
  if (why) throw new Error(why);
  await privateDir(root);
}

/** A new transfer's folder and its empty file: <root>/<key id>/<transfer id>/data.part, 0700 and 0600. */
export async function prepareStored(root: string, dir: string): Promise<void> {
  if (!isStoredDir(root, dir)) throw new Error("not a transfer's folder");
  await privateDir(path.dirname(dir));
  await fs.mkdir(dir, { mode: DIR_MODE });
  await fs.chmod(dir, DIR_MODE);
  const fh = await fs.open(path.join(dir, PARTIAL), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, FILE_MODE);
  await fh.close();
}

/** The file a transfer's bytes are in now: `data` once verified, else `data.part`; null when neither is there. */
export async function bytesOf(dir: string): Promise<string | null> {
  for (const name of [VERIFIED, PARTIAL]) {
    const p = path.join(dir, name);
    const st = await fs.lstat(p).catch(() => null);
    if (st?.isFile()) return p;
  }
  return null;
}

/** Writes a part's bytes at `offset` into the transfer's file (never following a link; never growing its mode). */
export async function writePart(dir: string, offset: number, bytes: Uint8Array): Promise<void> {
  const fh = await fs.open(path.join(dir, PARTIAL), constants.O_WRONLY | constants.O_NOFOLLOW);
  try {
    let done = 0;
    while (done < bytes.byteLength) {
      const { bytesWritten } = await fh.write(bytes, done, bytes.byteLength - done, offset + done);
      done += bytesWritten;
    }
  } finally {
    await fh.close();
  }
}

/** SHA-256 (hex) and size of a file, read as a stream. */
export async function hashFile(p: string): Promise<{ sha256: string; size: number }> {
  const h = createHash("sha256");
  let size = 0;
  await pipeline(
    createReadStream(p),
    new Transform({
      transform(chunk: Buffer, _enc, done) {
        h.update(chunk);
        size += chunk.length;
        done();
      },
    }),
  );
  return { sha256: h.digest("hex"), size };
}

/** The transfer's bytes verified: `data.part` renamed `data` (0600). */
export async function promote(dir: string): Promise<void> {
  const from = path.join(dir, PARTIAL);
  if (await fs.lstat(from).then((s) => s.isFile(), () => false)) await fs.rename(from, path.join(dir, VERIFIED));
  await fs.chmod(path.join(dir, VERIFIED), FILE_MODE);
}

/** A transfer's folder removed, only if it is exactly <root>/<key id>/<transfer id>; its key's folder too once empty. */
export async function removeStored(root: string, dir: string | null): Promise<void> {
  if (!dir) return;
  if (!isStoredDir(root, dir)) throw new Error("not a transfer's folder: left alone");
  await fs.rm(dir, { recursive: true, force: true });
  await fs.rmdir(path.dirname(dir)).catch(() => {});
}

/** Something the chief asked of a file that can't be done, in words. */
export class AcceptError extends Error {}

/**
 * The chief's `accept`: the verified file copied into `to` (an existing folder inside an allowed root, symbolic links
 * resolved first) as a name made safe from `as` or the label, 0644, never over a file already there (copied beside it
 * under a hidden name, then linked into place, which fails rather than replaces), its SHA-256 checked on the copy.
 * The quarantine's copy stays: the caller records the acceptance, then removes it.
 */
export async function acceptCopy(
  f: Pick<PeerFile, "id" | "publicId" | "label" | "sha256" | "sha256Computed" | "dir" | "size">,
  o: { root: string; to: string; as?: string; roots: readonly AcceptRoot[] },
): Promise<{ path: string; sha256: string; size: number }> {
  if (!f.dir || !isStoredDir(o.root, f.dir) || !FILE_ID_RE.test(f.publicId)) throw new AcceptError("its record doesn't point into the quarantine: not copied");
  const src = path.join(f.dir, VERIFIED);
  const srcStat = await fs.lstat(src).catch(() => null);
  if (!srcStat?.isFile()) throw new AcceptError("its verified bytes aren't in the quarantine any more");
  let real: string;
  try {
    real = await fs.realpath(path.resolve(o.to));
  } catch {
    throw new AcceptError(`no folder ${o.to} (make it first)`);
  }
  if (!(await fs.stat(real)).isDirectory()) throw new AcceptError(`${o.to} isn't a folder`);
  const roots = await Promise.all(o.roots.map(async (r) => ({ ...r, dir: await fs.realpath(r.dir).catch(() => r.dir) })));
  const why = acceptDirRefusal(real, roots, await fs.realpath(o.root).catch(() => o.root));
  if (why) throw new AcceptError(`not into ${real}: ${why}`);
  const name = safeFileName(o.as ?? f.label, `peer-file-${f.id}`);
  const final = path.join(real, name);
  if (path.dirname(final) !== real) throw new AcceptError("the name isn't a plain file name");
  if (await fs.lstat(final).then(() => true, () => false)) throw new AcceptError(`${final} is there already: never overwritten (give another name with --as)`);
  const tmp = path.join(real, `.${name}.peer-${f.id}.part`);
  const h = createHash("sha256");
  let size = 0;
  const out = await fs.open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, ACCEPTED_MODE);
  try {
    await pipeline(
      createReadStream(src),
      new Transform({
        transform(chunk: Buffer, _enc, done) {
          h.update(chunk);
          size += chunk.length;
          done(null, chunk);
        },
      }),
      out.createWriteStream(),
    );
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  } finally {
    await out.close().catch(() => {});
  }
  const sha256 = h.digest("hex");
  if (sha256 !== f.sha256 || size !== f.size) {
    await fs.rm(tmp, { force: true });
    throw new AcceptError(`the copy's SHA-256 is ${sha256} (${size} bytes), not the ${f.sha256} verified: not accepted`);
  }
  await fs.chmod(tmp, ACCEPTED_MODE);
  try {
    // (a link fails with EEXIST where rename would replace: a file that appeared meanwhile is never overwritten)
    await fs.link(tmp, final);
  } catch (e) {
    await fs.rm(tmp, { force: true });
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new AcceptError(`${final} is there already: never overwritten (give another name with --as)`);
    throw e;
  }
  await fs.rm(tmp, { force: true });
  return { path: final, sha256, size };
}

/** Where the record says the bytes are, checked to be a transfer's folder under the quarantine. */
export const storedDir = (root: string, f: Pick<PeerFile, "keyId" | "publicId">) => storedDirOf(root, f.keyId, f.publicId);
