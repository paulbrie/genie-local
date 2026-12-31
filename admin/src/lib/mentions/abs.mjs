// @-mentions of any file of the server (T-983): a path that starts with `/` or `~/`, as in Claude Code. Plain JS like
// core.mjs, which calls it from resolveMention (so the local-genie MCP server resolves them too). Inside the explorer's
// roots (ADMIN_FILES_ROOTS, else "/"), `~` is the process's HOME, never `..`, never a secret or anything under a secret
// folder, never a link leading out. It only looks at names (stat); it never reads a file.

import { realpathSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { isMentionable, isMentionSecret } from "./parse.mjs";

/** a mention that is a path of the whole server: `/…`, `~/…` or `~` */
export const isAbsMention = (p) => typeof p === "string" && (p.startsWith("/") || p === "~" || p.startsWith("~/"));

/** The explorer's roots (the same list lib/files/guard.fileRoots gives: ADMIN_FILES_ROOTS, comma-separated, else the whole disk). */
export function absRoots(env = process.env) {
  const v = env.ADMIN_FILES_ROOTS;
  return (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : ["/"]).map((r) => path.resolve(r));
}

/** `~/x` as the process's home folder plus `x` (null when there is no home) */
export function expandHome(p, env = process.env) {
  if (p !== "~" && !p.startsWith("~/")) return p;
  const home = env.HOME || os.homedir();
  return home ? path.join(home, p.slice(1)) : null;
}

const within = (p, root) => {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** The folders that are secret by where they are, not by their name: the HOME's own `.claude` (a project's `.claude/` is an ordinary folder), as typed and by real path. */
function homeSecretFolders(env) {
  const home = env.HOME || os.homedir();
  if (!home) return [];
  const out = [path.join(path.resolve(home), ".claude")];
  try {
    out.push(path.join(realpathSync(home), ".claude"));
  } catch {
    // (no such home: the typed one is all there is)
  }
  return out;
}

/** true when any folder on the way, or the name itself, is a secret (`/home/x/.ssh/y`, `/srv/secrets/z`, `/a/.env`, the HOME's `.claude`) */
export function absHasSecret(abs, env = process.env) {
  if (homeSecretFolders(env).some((h) => within(abs, h))) return true;
  const segs = abs.split("/").filter(Boolean);
  for (let i = 1; i <= segs.length; i++) if (isMentionSecret(segs.slice(0, i).join("/"))) return true;
  return false;
}

/** The path as a clean absolute one (home expanded, no `.`/`..` segments, no characters a mention can't carry), or null. */
export function cleanAbs(p, env = process.env) {
  const s = String(p ?? "");
  if (!isAbsMention(s) || !isMentionable(s) || s.includes("\0")) return null;
  // (checked as typed: `~/../x` must not be tidied into a path before it is looked at)
  if (s.split("/").some((seg) => seg === ".." || seg === ".")) return null;
  const x = expandHome(s, env);
  if (!x || !x.startsWith("/")) return null;
  return path.resolve(x);
}

/**
 * An absolute mention as a file on disk: `{ abs, kind, root, rel }` (the shape resolveMention gives), or null when it
 * isn't there, is a secret (or under a secret folder), or its real path leaves the roots or is a secret.
 */
export async function resolveAbsMention(p, { env = process.env } = {}) {
  const abs = cleanAbs(p, env);
  if (!abs || absHasSecret(abs, env)) return null;
  const real = await fs.realpath(abs).catch(() => null);
  if (!real) return null;
  const roots = await Promise.all(absRoots(env).map((r) => fs.realpath(r).catch(() => r)));
  const root = roots.find((r) => within(real, r));
  if (!root || absHasSecret(real, env)) return null;
  const st = await fs.stat(real).catch(() => null);
  if (!st || !(st.isFile() || st.isDirectory())) return null;
  return { abs, kind: st.isDirectory() ? "dir" : "file", root, rel: path.relative(root, real).split(path.sep).join("/") };
}
