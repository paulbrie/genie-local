// The files an `@` offers (T-983): per project, what git says is there (tracked and not ignored), else a bounded walk of
// the folder; the secrets rule applied; kept 30 s per folder; ranked (rank.ts). Server only (reads the disk), no
// "server-only" import so its tests run under node. Every folder is checked against the explorer's roots (lib/files/guard).
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";

import { fileRoots, PathError, rootOf } from "@/lib/files/guard";

import { absHasSecret, cleanAbs, isAbsMention, resolveAbsMention } from "./abs.mjs";
import { isGenieName, isMentionable, isMentionSecret, mentionBases, resolveMention, rootOfName } from "./core.mjs";
import { rankPaths } from "./rank";

export const MENTION_LIMITS = { files: 50_000, ms: 3_000, results: 50, cacheMs: 30_000, checks: 50, recent: 30, overallMs: 2_500, parallel: 8, folderEntries: 5_000, others: 20 } as const;

/** folders a walk (a project with no repository) never enters */
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "coverage", "target", "venv", ".venv", "__pycache__"]);
const skipDir = (name: string) => SKIP_DIRS.has(name) || name.startsWith(".next");

/** One folder's listing: files as `a/b.ts`, folders as `a/`. */
export type RootListing = { entries: string[]; truncated: boolean; at: number };

const cache = new Map<string, Promise<RootListing>>();
/** for tests */
export const clearMentionCache = () => cache.clear();

/** `paths` (files, `/`-separated) made into entries: the files kept (not secret, writable in text) and their folders. */
export function entriesOf(files: readonly string[], cap: number = MENTION_LIMITS.files): { entries: string[]; truncated: boolean } {
  const out: string[] = [];
  const dirs = new Set<string>();
  let truncated = false;
  for (const f of files) {
    if (!f || f.endsWith("/") || !isMentionable(f) || isMentionSecret(f)) continue;
    if (out.length >= cap) {
      truncated = true;
      break;
    }
    out.push(f);
    for (let i = f.indexOf("/"); i >= 0; i = f.indexOf("/", i + 1)) dirs.add(f.slice(0, i + 1));
  }
  return { entries: [...out, ...[...dirs].sort()], truncated };
}

const git = (cwd: string, args: string[], timeout: number) =>
  new Promise<string>((resolve, reject) => {
    execFile("git", ["-C", cwd, ...args], { timeout, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });

/** Tracked and untracked-not-ignored files of a folder that is itself a repository's top; null when it is not one. */
async function gitFiles(dir: string, ms: number): Promise<string[] | null> {
  try {
    const top = (await git(dir, ["rev-parse", "--show-toplevel"], Math.min(ms, 2000))).trim();
    if ((await fs.realpath(top)) !== (await fs.realpath(dir))) return null;
    const out = await git(dir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], ms);
    return out.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

/** A bounded walk (breadth first), links not followed, the usual build folders skipped. */
export async function walkFiles(dir: string, opts: { cap?: number; ms?: number } = {}): Promise<{ files: string[]; truncated: boolean }> {
  const cap = opts.cap ?? MENTION_LIMITS.files, until = Date.now() + (opts.ms ?? MENTION_LIMITS.ms);
  const files: string[] = [];
  const queue = [""];
  let truncated = false;
  while (queue.length) {
    if (Date.now() > until || files.length >= cap) {
      truncated = true;
      break;
    }
    const rel = queue.shift()!;
    const list = await fs.readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => []);
    for (const d of list) {
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        if (!skipDir(d.name) && !isMentionSecret(`${rel}${d.name}`)) queue.push(`${rel}${d.name}/`);
      } else if (d.isFile()) files.push(`${rel}${d.name}`);
      if (files.length >= cap) {
        truncated = true;
        break;
      }
    }
  }
  return { files, truncated };
}

// (at most a few folders are read at once: the first @ in General reads every project)
const waiting: (() => void)[] = [];
let running = 0;
async function slot<T>(run: () => Promise<T>): Promise<T> {
  if (running >= MENTION_LIMITS.parallel) await new Promise<void>((go) => waiting.push(go));
  running++;
  try {
    return await run();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

async function listFolder(dir: string, extra: (p: string) => boolean): Promise<RootListing> {
  return slot(() => listFolder1(dir, extra));
}

async function listFolder1(dir: string, extra: (p: string) => boolean): Promise<RootListing> {
  const git1 = await gitFiles(dir, MENTION_LIMITS.ms);
  const found = git1 ? { files: git1, truncated: false } : await walkFiles(dir);
  const { entries, truncated } = entriesOf(found.files.filter((f) => !extra(f)));
  return { entries, truncated: truncated || found.truncated, at: Date.now() };
}

/** A folder's listing, from the 30 s cache; one scan at a time per folder. */
export function listingOf(dir: string, extra: (p: string) => boolean = () => false): Promise<RootListing> {
  const hit = cache.get(dir);
  if (hit) return hit.then((l) => (Date.now() - l.at < MENTION_LIMITS.cacheMs ? l : refresh(dir, extra)));
  return refresh(dir, extra);
}
function refresh(dir: string, extra: (p: string) => boolean): Promise<RootListing> {
  const p = listFolder(dir, extra);
  cache.set(dir, p);
  p.catch(() => cache.delete(dir));
  return p;
}

/** One name the mentions can start with: its folder, within the explorer's roots. */
export type MentionRoot = { name: string; dir: string };

/**
 * The folders a request can see: the one project named (checked against the explorer's roots), or, with none, every
 * project of the server and this server's own checkout (spiridush-local). A project that is not there is a PathError 404.
 */
export async function mentionRoots(project: string | null): Promise<MentionRoot[]> {
  const bases = mentionBases();
  const roots = await Promise.all(fileRoots().map((r) => fs.realpath(r).catch(() => r)));
  const ok = async (dir: string) => {
    const real = await fs.realpath(dir).catch(() => null);
    return real !== null && rootOf(real, roots) !== null;
  };
  if (project) {
    if (project.startsWith(".") || project.includes("/") || project.includes("\0")) throw new PathError("bad project");
    const dir = await rootOfName(project, bases);
    if (!dir) throw new PathError("no such project", 404);
    if (!(await ok(dir))) throw new PathError("outside the explorer's roots", 403);
    return [{ name: project, dir }];
  }
  const names = await fs.readdir(bases.projectsRoot, { withFileTypes: true }).catch(() => []);
  const list: MentionRoot[] = [];
  for (const d of names) {
    // (a projects/ folder with the checkout's name is an old clone: never offered)
    if (!d.isDirectory() || d.name.startsWith(".") || isGenieName(d.name, bases)) continue;
    const dir = path.join(bases.projectsRoot, d.name);
    if (await ok(dir)) list.push({ name: d.name, dir });
  }
  list.sort((a, b) => a.name.localeCompare(b.name));
  if (await ok(bases.genieRoot)) list.push({ name: bases.genieName, dir: bases.genieRoot });
  return list;
}

/** (the checkout's own listing leaves out projects/: each project is offered as itself) */
const isProjectsFolder = (p: string) => p === "projects" || p.startsWith("projects/");

export type MentionHit = { path: string; dir: boolean };
export type MentionSearch = { items: MentionHit[]; truncated: boolean; scope: "project" | "all" | "others" | "path" };

/**
 * What an `@` offers for `q`. A query that starts with `/` or `~/` is a path of the server (listAbsFolder). With a
 * project: its paths as they are (`src/app.ts`); `part: "others"` is the rest, for the same box a moment later: the
 * other projects' and the checkout's, prefixed by their folder name (as in General), a few of them, only once something
 * is typed. Without a project: each project's, prefixed by its folder name (`cluj-twin/src/main.js`), and the checkout's
 * as `spiridush-local/…`; typing `cluj-twin/` narrows to it.
 */
export async function searchMentions(project: string | null, q: string, recent: readonly string[] = [], part: "own" | "others" = "own"): Promise<MentionSearch> {
  if (isAbsMention(q)) return listAbsFolder(q, recent);
  const bases = mentionBases();
  const limit = MENTION_LIMITS.results;
  const extraOf = (r: MentionRoot) => (isGenieName(r.name, bases) ? isProjectsFolder : () => false);
  if (project && part === "own") {
    const roots = await mentionRoots(project);
    const l = await listingOf(roots[0].dir, extraOf(roots[0]));
    return { items: rankPaths(l.entries, q, { recent, limit }).map((r) => ({ path: r.path, dir: r.dir })), truncated: l.truncated, scope: "project" };
  }
  if (project && !q.trim()) return { items: [], truncated: false, scope: "others" };
  // (the others: every folder but the thread's own; a query that starts with a project's name and a slash narrows to it)
  const roots = (await mentionRoots(null)).filter((r) => r.name !== project && !(project && isGenieName(project, bases) && isGenieName(r.name, bases)));
  const slash = q.indexOf("/");
  const first = slash > 0 ? q.slice(0, slash).toLowerCase() : "";
  // (the checkout's old name narrows to it too)
  const named = first ? roots.find((r) => r.name.toLowerCase() === first || (isGenieName(r.name, bases) && isGenieName(first, bases))) : undefined;
  const use = named ? [named] : roots;
  // (the old name typed: the query goes on under the checkout's present one, which is what the listing is named by)
  if (named && first !== named.name.toLowerCase()) q = `${named.name}${q.slice(slash)}`;
  // every folder at once, within one budget: what is ready answers, the rest goes on into the cache for the next keystroke
  const ready = await readyWithin(use.map((r) => listingOf(r.dir, extraOf(r))), MENTION_LIMITS.overallMs);
  let truncated = false;
  const all: string[] = [];
  use.forEach((r, i) => {
    const l = ready[i];
    if (!l) {
      truncated = true;
      return;
    }
    truncated ||= l.truncated;
    all.push(`${r.name}/`);
    for (const e of l.entries) all.push(`${r.name}/${e}`);
  });
  const cap = project ? MENTION_LIMITS.others : limit;
  return { items: rankPaths(all, q, { recent, limit: cap }).map((r) => ({ path: r.path, dir: r.dir })), truncated, scope: project ? "others" : "all" };
}

/**
 * One folder of the server, for `@/etc/ng` or `@~/doc`: the entries of the folder typed so far (everything up to the last
 * `/`) that match the rest, ranked as everywhere else; folders end in `/`. One readdir, never a walk; at most 5,000 names
 * read and 50 shown (`truncated` when there were more). A folder that can't be read, isn't one, is outside the roots or
 * is a secret (or under one) gives no entries. The same secrets rule on every entry, and a link is offered only when it
 * stays inside the roots and isn't a secret itself.
 */
export async function listAbsFolder(q: string, recent: readonly string[] = []): Promise<MentionSearch> {
  const none: MentionSearch = { items: [], truncated: false, scope: "path" };
  const cut = q.lastIndexOf("/");
  // (`~` alone is not a folder being typed yet: `~/` is)
  if (cut < 0) return none;
  const typedDir = q.slice(0, cut + 1), tail = q.slice(cut + 1);
  const dir = cleanAbs(typedDir);
  if (!dir || absHasSecret(dir) || !isMentionable(typedDir)) return none;
  const r = await resolveAbsMention(typedDir);
  if (!r || r.kind !== "dir") return none;
  const roots = await Promise.all(fileRoots().map((x) => fs.realpath(x).catch(() => x)));
  const names: string[] = [];
  let truncated = false;
  let handle: Awaited<ReturnType<typeof fs.opendir>> | null = null;
  try {
    handle = await fs.opendir(dir);
    for await (const d of handle) {
      if (names.length >= MENTION_LIMITS.folderEntries) {
        truncated = true;
        break;
      }
      if (!isMentionable(d.name) || d.name.includes("/") || isMentionSecret(d.name) || absHasSecret(path.join(dir, d.name))) continue;
      // (hidden ones only when asked for with a dot)
      if (d.name.startsWith(".") && !tail.startsWith(".")) continue;
      let isDir = d.isDirectory();
      if (d.isSymbolicLink()) {
        const real = await fs.realpath(path.join(dir, d.name)).catch(() => null);
        if (!real || !rootOf(real, roots) || absHasSecret(real)) continue;
        const st = await fs.stat(real).catch(() => null);
        if (!st || !(st.isFile() || st.isDirectory())) continue;
        isDir = st.isDirectory();
      } else if (!d.isFile() && !d.isDirectory()) continue;
      names.push(isDir ? `${d.name}/` : d.name);
    }
  } catch {
    return none;
  } finally {
    await handle?.close().catch(() => {});
  }
  const mine = recent.filter((p) => p.startsWith(typedDir) && !p.slice(typedDir.length).replace(/\/$/, "").includes("/")).map((p) => p.slice(typedDir.length));
  const ranked = rankPaths(names, tail, { recent: mine, limit: MENTION_LIMITS.results + 1 });
  return {
    items: ranked.slice(0, MENTION_LIMITS.results).map((x) => ({ path: typedDir + x.path, dir: x.dir })),
    truncated: truncated || ranked.length > MENTION_LIMITS.results,
    scope: "path",
  };
}

/** The values of `promises` that are settled within `ms` (a failure or a late one is undefined); the late ones are left running. */
export async function readyWithin<T>(promises: Promise<T>[], ms: number): Promise<(T | undefined)[]> {
  const out: (T | undefined)[] = new Array(promises.length).fill(undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const all = Promise.all(promises.map((p, i) => p.then((v) => void (out[i] = v), () => {})));
  await Promise.race([all, new Promise<void>((done) => (timer = setTimeout(done, ms)))]);
  clearTimeout(timer);
  return out.slice();
}

export type MentionCheck = { kind: "file" | "dir"; abs: string };

/**
 * Which of the mentioned paths are there: `{ path: { kind, abs } | null }` (at most 50 asked). Each is resolved by
 * resolveMention (inside its project, no "..", no secret) and its real path checked against the explorer's roots.
 */
export async function checkMentions(paths: readonly string[], project: string | null): Promise<Record<string, MentionCheck | null>> {
  const roots = await Promise.all(fileRoots().map((r) => fs.realpath(r).catch(() => r)));
  const out: Record<string, MentionCheck | null> = {};
  for (const p of paths.slice(0, MENTION_LIMITS.checks)) {
    const r = await resolveMention(p, { project });
    const real = r ? await fs.realpath(r.abs).catch(() => null) : null;
    out[p] = r && real && rootOf(real, roots) ? { kind: r.kind, abs: r.abs } : null;
  }
  return out;
}
