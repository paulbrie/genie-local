// A glance at a project's git for the Chief of Staff page's project panel (panel-core.ts PanelGit): its branch, where it
// stands against origin, how many changes aren't committed, the last commits. The repositories are the ones its Git page
// reads (git-graph.ts listRepos: the folder's own, else its apps'; never /opt/project around them), read only: nothing is
// fetched, and git takes no optional lock (GIT_OPTIONAL_LOCKS=0: `status` doesn't rewrite the index), so a read never
// gets in the way of an agent's commit. When the project's folder is a clone of this server's own repository (the same
// origin, as projects/genie-local is of /opt/project), that repository is what's shown, named so: the folder's clone
// is not where the work is. Kept 30 s per project, never waited on longer than a moment (`gitCache`). No server-only
// import: git-glance.test.ts runs it on throwaway repositories.

import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

import { hasOwnRepo } from "../own-repo";
import type { PanelCommit, PanelGit, PanelSync } from "./panel-core";

const pexec = promisify(execFile);

/** git that never prompts, in the C locale, takes no optional lock and never looks above the repository's parent. */
async function git(dir: string, args: string[], timeout = 8_000): Promise<string> {
  const env = { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(dir)) };
  const { stdout } = await pexec("git", ["-C", dir, ...args], { env, timeout, maxBuffer: 8 * 1024 * 1024 });
  return stdout;
}

const US = "\x1f";
const RS = "\x1e";

/** How many commits the panel lists. */
export const GLANCE_COMMITS = 5;

export type Glance = { branch: string | null; sync: PanelSync | null; changes: number; commits: PanelCommit[] };

/** The entries of `git status --porcelain=v1 -z`: a rename or a copy is one (its old path follows it). */
export function statusCount(out: string): number {
  const parts = out.split("\0");
  let n = 0;
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    n++;
    if (e[0] === "R" || e[0] === "C") i++;
  }
  return n;
}

/** `git log` records (hash, date, subject) as the panel lists them. */
export function parseCommits(out: string): PanelCommit[] {
  return out
    .split(RS)
    .map((r) => r.replace(/^\n/, ""))
    .filter((r) => r.trim())
    .map((r) => {
      const [sha = "", at = "", subject = ""] = r.split(US);
      return { sha, at, subject };
    })
    .filter((c) => c.sha);
}

/** A checkout's branch, its standing against origin (local refs), its uncommitted changes and last commits. */
export async function readGlance(dir: string, n = GLANCE_COMMITS): Promise<Glance> {
  const [branch, status, log, remotes] = await Promise.all([
    git(dir, ["symbolic-ref", "--short", "-q", "HEAD"]).then(
      (s) => s.trim() || null,
      () => null,
    ),
    git(dir, ["status", "--porcelain=v1", "-z"]),
    // (a repository with no commit yet has no HEAD to log)
    git(dir, ["log", `--max-count=${n}`, `--pretty=format:%h${US}%aI${US}%s${RS}`, "HEAD"]).catch(() => ""),
    git(dir, ["remote"]).catch(() => ""),
  ]);
  let sync: PanelSync | null = null;
  if (branch) {
    const origin = remotes.split("\n").includes("origin");
    const remoteRef = `refs/remotes/origin/${branch}`;
    const onOrigin = origin && (await git(dir, ["rev-parse", "--verify", "--quiet", remoteRef]).then(() => true, () => false));
    if (onOrigin) {
      const [behind, ahead] = (await git(dir, ["rev-list", "--left-right", "--count", `${remoteRef}...refs/heads/${branch}`]).catch(() => "0 0")).trim().split(/\s+/).map(Number);
      sync = { origin, onOrigin, ahead: ahead || 0, behind: behind || 0 };
    } else {
      const ahead = Number((await git(dir, ["rev-list", "--count", `refs/heads/${branch}`, "--not", "--remotes"]).catch(() => "0")).trim());
      sync = { origin, onOrigin, ahead: ahead || 0, behind: 0 };
    }
  }
  return { branch, sync, changes: statusCount(status), commits: parseCommits(log) };
}

/**
 * A remote's address as something to compare: host and path, lower case, without the user, a password or a token, the
 * scheme, a port, ".git" or a trailing slash ("git@github.com:Paul/x.git" and "https://tok@github.com/paul/x" are the same).
 */
export function remoteKey(url: string | null | undefined): string | null {
  const u = (url ?? "").trim();
  if (!u) return null;
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/.exec(u);
  let host: string;
  let rest: string;
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    host = scp[1];
    rest = scp[2];
  } else {
    const m = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?(\/.*)?$/i.exec(u);
    if (!m) return path.resolve(u);
    host = m[1];
    rest = m[2] ?? "";
  }
  const p = rest.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  return `${host}/${p}`.toLowerCase();
}

async function originOf(dir: string): Promise<string | null> {
  return git(dir, ["config", "--get", "remote.origin.url"]).then(
    (s) => s.trim() || null,
    () => null,
  );
}

/**
 * The project's git for the panel from its repositories (listRepos' order: the folder's own, else its apps', by name):
 * the first one read, the others named. `adminRepo`, this server's own repository: shown instead when the first is a
 * clone of it (the same origin; never when it is that very folder).
 */
export async function projectGit(repos: readonly { app: string; path: string }[], o: { adminRepo?: string | null; now?: () => Date } = {}): Promise<PanelGit> {
  const first = repos[0];
  if (!first) return { state: "none" };
  let dir = first.path;
  let own = false;
  const admin = o.adminRepo ? path.resolve(o.adminRepo) : null;
  if (admin && admin !== path.resolve(first.path) && (await hasOwnRepo(admin))) {
    const [a, b] = await Promise.all([originOf(first.path), originOf(admin)]);
    if (a && b && remoteKey(a) === remoteKey(b)) {
      dir = admin;
      own = true;
    }
  }
  try {
    const g = await readGlance(dir);
    return {
      state: "ok",
      app: first.app,
      dir,
      own,
      cloneDir: own ? first.path : null,
      ...g,
      others: repos.slice(1).map((r) => r.app),
      readAt: (o.now?.() ?? new Date()).toISOString(),
    };
  } catch (e) {
    const why = e instanceof Error ? e.message.split("\n")[0].slice(0, 200) : String(e);
    return { state: "failed", why };
  }
}

// ─── Kept, and never waited on long ─────────────────────────────────────────

type Entry = { at: number; value: PanelGit | null; pending: Promise<PanelGit> | null };

/** How long a project's git is kept, and how long a read waits for a new one before saying "reading". */
export const GIT_KEEP_MS = 30_000;
export const GIT_WAIT_MS = 1_200;

/**
 * A project's git kept `keepMs`; older, the kept one is answered at once while a new read runs (one at a time per
 * project); none kept, the read is waited on `waitMs` at most, then `{state: "reading"}` (the page asks again soon).
 */
export function gitCache(o: { keepMs?: number; waitMs?: number; now?: () => number } = {}) {
  const keep = o.keepMs ?? GIT_KEEP_MS;
  const wait = o.waitMs ?? GIT_WAIT_MS;
  const now = o.now ?? Date.now;
  const kept = new Map<string, Entry>();
  return async (key: string, read: () => Promise<PanelGit>): Promise<PanelGit> => {
    let e = kept.get(key);
    if (e?.value && now() - e.at < keep) return e.value;
    if (!e) {
      e = { at: 0, value: null, pending: null };
      kept.set(key, e);
      // (a box with many projects: the oldest go once there are many)
      if (kept.size > 200) for (const [k, v] of kept) if (!v.pending && now() - v.at > 10 * keep) kept.delete(k);
    }
    const entry = e;
    entry.pending ??= read()
      .catch((err): PanelGit => ({ state: "failed", why: err instanceof Error ? err.message.slice(0, 200) : String(err) }))
      .then((v) => {
        entry.value = v;
        entry.at = now();
        entry.pending = null;
        return v;
      });
    if (entry.value) return entry.value;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<PanelGit>((resolve) => {
      timer = setTimeout(() => resolve({ state: "reading" }), wait);
    });
    try {
      return await Promise.race([entry.pending, late]);
    } finally {
      clearTimeout(timer);
    }
  };
}
