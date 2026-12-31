// @-mentions of files, the disk part (T-983): how a mention is turned into a file (resolveMention, the one place that
// does it), plain JS so the local-genie MCP server (tools/local-genie-mcp) can import it as well as the admin. The pure
// parts (parse.mjs: syntax, quoting, the secrets rule) are re-exported here; core.d.mts has the types, core.test.ts the tests.

import { promises as fs } from "node:fs";
import path from "node:path";

import { isAbsMention, resolveAbsMention } from "./abs.mjs";
import { isMentionable, isMentionSecret } from "./parse.mjs";

export * from "./parse.mjs";


const within = (p, root) => {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

export const DEFAULT_GENIE_NAME = "spiridush-local";
/** Names the checkout had before (mentions already written with them still resolve). */
export const LEGACY_GENIE_NAMES = ["genie-local"];

/** Whether `name` is the checkout's: its name, or an alias of it. */
export const isGenieName = (name, bases) => name === bases.genieName || (bases.genieAliases ?? []).includes(name);

/**
 * The roots a mention can name: where the projects are, and this server's own checkout (genieRoot) under the name
 * `genieName` (GENIE_LOCAL_NAME, else "spiridush-local": the one place it is read). That name always means the checkout; a
 * folder of the same name under projects/ (an old clone) is never used for mentions. "genie-local", the name it had
 * until 2026-12-31, stays an alias (`genieAliases`) that means the checkout too, so older messages still resolve.
 */
export function mentionBases(env = process.env) {
  const projectsRoot = path.resolve(env.PROJECTS_ROOT ?? "/opt/project/projects");
  const genieName = (env.GENIE_LOCAL_NAME ?? "").trim() || DEFAULT_GENIE_NAME;
  return {
    projectsRoot,
    genieRoot: path.resolve(env.GENIE_LOCAL_ROOT ?? path.dirname(projectsRoot)),
    genieName,
    genieAliases: LEGACY_GENIE_NAMES.filter((n) => n !== genieName),
  };
}

/** The folder of a project, or of the checkout by its name, or null: a real folder, not hidden. */
export async function rootOfName(name, bases = mentionBases()) {
  if (!name || name.startsWith(".") || name.includes("/") || name.includes("\\") || name.includes("\0")) return null;
  if (isGenieName(name, bases)) return bases.genieRoot;
  const own = path.join(bases.projectsRoot, name);
  const st = await fs.lstat(own).catch(() => null);
  return st?.isDirectory() ? own : null;
}

/**
 * A mentioned path as a file on disk: `{ abs, kind: "file" | "dir", root, rel }`, or null when it isn't there, is a
 * secret, or leads out of its root (".." or a link). `project` is the folder name of the thread's or ticket's project:
 * a path is first read inside it, then as `<project folder>/<path>`; with no project, only the second.
 */
export async function resolveMention(mention, { project = null, bases = mentionBases() } = {}) {
  const p = String(mention ?? "");
  // (a path of the whole server, `/…` or `~/…`: abs.mjs)
  if (isAbsMention(p)) return resolveAbsMention(p);
  if (!p || !isMentionable(p) || p.startsWith("/") || p.startsWith("~") || p.split("/").some((s) => s === "..")) return null;
  const clean = p.replace(/^(\.\/)+/, "");
  const tries = [];
  if (project) {
    const r = await rootOfName(project, bases);
    if (r) tries.push({ root: r, rel: clean });
  }
  const [first, ...rest] = clean.split("/");
  const r2 = await rootOfName(first, bases);
  if (r2) tries.push({ root: r2, rel: rest.join("/") });
  for (const t of tries) {
    const rel = t.rel.replace(/\/+$/, "");
    if (rel && isMentionSecret(rel)) continue;
    const abs = path.join(t.root, rel);
    const real = await fs.realpath(abs).catch(() => null);
    const realRoot = await fs.realpath(t.root).catch(() => null);
    if (!real || !realRoot || !within(real, realRoot)) continue;
    // (a link inside the project to a secret is judged by where it points too)
    if (real !== realRoot && isMentionSecret(path.relative(realRoot, real).split(path.sep).join("/"))) continue;
    const st = await fs.stat(real).catch(() => null);
    if (!st || !(st.isFile() || st.isDirectory())) continue;
    return { abs, kind: st.isDirectory() ? "dir" : "file", root: t.root, rel };
  }
  return null;
}
