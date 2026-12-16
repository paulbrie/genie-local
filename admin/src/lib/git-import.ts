import "server-only";

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { cleanEnv } from "@/lib/clean-env.mjs";
import { getProjectIdBySlug } from "@/lib/data";
import { keepToken } from "@/lib/git-auth";
import { listRepos } from "@/lib/git-graph";
import {
  checkBranch,
  cloneArgs,
  explainGitError,
  listing,
  parseCloneProgress,
  parseRemote,
  remoteGitEnv,
  scrub,
  type FolderState,
  type ImportJob,
  type Remote,
} from "@/lib/git-import-core";
import { unshielded } from "@/lib/oom-shield.mjs";
import { hasOwnRepo } from "@/lib/own-repo";
import { rescanProject } from "@/lib/scan";
import { PROJECTS_ROOT, resolveProjectPath } from "@/lib/signals";

// A project with no repository gets one from its Git tab: Import (git clone of an https or ssh URL into its folder,
// which must be empty) or Start (git init, on main, with an optional origin). The clone runs in the background of the
// admin's process, followed by GET /api/git/import (one per project at a time, kept here, in memory): a big repository
// takes as long as it takes, no request waits for it. It clones into a hidden sibling of the project's folder in the
// projects' root (the same filesystem), and only once it's whole are its entries moved into the folder, which is
// never replaced: a terminal or an agent sitting in it stays there, and its owner and mode stay its own. A failed or
// cancelled clone leaves the folder as it was; nothing in it is ever overwritten or deleted.
//
// Every git command here runs with remoteGitEnv (git-import-core.ts): no prompts, https and ssh only, the token (when
// one is given) as an auth header for its host from the environment, never in the URL, argv, .git/config or a log;
// and GIT_CEILING_DIRECTORIES at the projects' root, so git never finds /opt/project's repository around a project.

const run = promisify(execFile);
const ROOT = path.resolve(PROJECTS_ROOT);
const ADMIN_REPO = process.env.ADMIN_REPO || "/opt/project";
/** no word from git for this long: the clone is stuck */
const IDLE_MS = 10 * 60_000;
/** and no clone runs longer than this */
const MAX_MS = 3 * 60 * 60_000;
/** a finished import is shown this long */
const KEEP_MS = 30 * 60_000;

/** A refusal with its HTTP status (and, for a folder not empty, what's in it). */
export class GitSetupError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

type Live = ImportJob & {
  slug: string;
  child: ChildProcess | null;
  tmp: string;
  cancelled: boolean;
  /** moving into place: too late to cancel */
  finishing: boolean;
  stderr: string;
};

const g = globalThis as { __gitImports?: Map<string, Live> };
const jobs = (g.__gitImports ??= new Map());

const view = (j: Live): ImportJob => ({
  id: j.id,
  url: j.url,
  branch: j.branch,
  state: j.state,
  progress: j.progress,
  error: j.error,
  startedAt: j.startedAt,
  endedAt: j.endedAt,
  apps: j.apps,
});

/** The import of a project under way or just ended, or null. */
export function importJob(slug: string): ImportJob | null {
  const j = jobs.get(slug);
  if (!j) return null;
  if (j.state !== "running" && j.endedAt && Date.now() - j.endedAt > KEEP_MS) {
    jobs.delete(slug);
    return null;
  }
  return view(j);
}

/** imports being started (checks under way, nothing spawned yet): a second click waits its turn rather than racing */
const starting = new Set<string>();
const busy = (slug: string) => starting.has(slug) || jobs.get(slug)?.state === "running";

/** The project's folder (the slug resolved as everywhere, a registered project's only). */
async function projectDir(slug: string): Promise<string> {
  let dir: string;
  try {
    dir = resolveProjectPath(slug);
  } catch {
    throw new GitSetupError("invalid project", 400);
  }
  if ((await getProjectIdBySlug(slug)) === null) throw new GitSetupError(`no project ${slug}`, 404);
  return dir;
}

/** What the Git tab's empty state needs to know of the project's folder. */
export async function folderState(slug: string): Promise<FolderState> {
  const dir = resolveProjectPath(slug);
  const st = await fs.lstat(dir).catch(() => null);
  if (!st?.isDirectory())
    return { path: dir, exists: false, hasRepo: false, empty: false, entries: [], more: 0, brokenGit: false, subApps: [] };
  const dirents = await fs.readdir(dir, { withFileTypes: true });
  const own = await hasOwnRepo(dir);
  const repos = own ? [] : await listRepos(slug).catch(() => []);
  const subApps: string[] = [];
  for (const e of dirents) {
    if (!e.isDirectory() || e.name.startsWith(".") || e.name === "node_modules") continue;
    if (await fs.access(path.join(dir, e.name, "package.json")).then(() => true, () => false)) subApps.push(e.name);
  }
  return {
    path: dir,
    exists: true,
    hasRepo: own || repos.length > 0,
    empty: dirents.length === 0,
    ...listing(dirents.map((e) => ({ name: e.name, dir: e.isDirectory() }))),
    brokenGit: !own && dirents.some((e) => e.name === ".git"),
    subApps: subApps.sort(),
  };
}

function notEmpty(f: Pick<FolderState, "entries" | "more">): GitSetupError {
  const what = f.entries.join(", ") + (f.more ? ` and ${f.more} more` : "");
  return new GitSetupError(
    `The project's folder isn't empty, so nothing was imported (an import never writes over files): ${what}. Move them out first, or start a new repository here instead.`,
    409,
    { entries: f.entries, more: f.more },
  );
}

/** The temporary folders of a project's imports: `.git-import-<slug>-XXXXXX` in the projects' root (hidden, so no scan sees one). */
const tmpPrefix = (slug: string) => `.git-import-${slug}-`;
const isTmpOf = (slug: string, name: string) => name.startsWith(tmpPrefix(slug)) && /^[A-Za-z0-9]{6}$/.test(name.slice(tmpPrefix(slug).length));

/** What an import of before left behind (the admin restarted mid-clone): its own temporary folders, nothing else. */
async function clearLeftovers(slug: string) {
  for (const name of await fs.readdir(ROOT).catch(() => [] as string[]))
    if (isTmpOf(slug, name)) await fs.rm(path.join(ROOT, name), { recursive: true, force: true }).catch(() => {});
}

// (git's messages in English whatever the box's locale: explainGitError reads them)
const gitEnv = (remote: Pick<Remote, "url" | "token">) => cleanEnv(process.env, { ...remoteGitEnv(remote, ROOT), LC_ALL: "C.UTF-8" });

/**
 * Start importing `url` (and `branch`, else the default one) into the project's empty folder. Answers at once with the
 * job; GET follows it. Refused, with the reason: a bad URL or branch, a folder not empty (what's in it listed), one
 * already a repository, an import already under way.
 */
export async function startImport(slug: string, input: { url: string; branch?: string | null; token?: string | null }): Promise<ImportJob> {
  const dir = await projectDir(slug);
  if (busy(slug)) throw new GitSetupError("An import into this project is already under way.", 409);
  starting.add(slug);
  try {
    return await spawnImport(slug, dir, input);
  } finally {
    starting.delete(slug);
  }
}

async function spawnImport(slug: string, dir: string, input: { url: string; branch?: string | null; token?: string | null }): Promise<ImportJob> {
  const remote = parseRemote(input.url, input.token);
  const branch = checkBranch(input.branch);
  const folder = await folderState(slug);
  if (!folder.exists) throw new GitSetupError(`The project's folder (${dir}) isn't there.`, 409);
  if (folder.hasRepo) throw new GitSetupError("This project has a repository already.", 409);
  if (!folder.empty) throw notEmpty(folder);

  await clearLeftovers(slug);
  const tmp = await fs.mkdtemp(path.join(ROOT, tmpPrefix(slug)));
  const job: Live = {
    id: path.basename(tmp).slice(-6),
    slug,
    url: remote.url,
    branch,
    state: "running",
    progress: null,
    error: null,
    startedAt: Date.now(),
    endedAt: null,
    apps: null,
    child: null,
    tmp,
    cancelled: false,
    finishing: false,
    stderr: "",
  };
  jobs.set(slug, job);

  const [file, ...args] = unshielded(["git", ...cloneArgs(remote.url, branch, tmp)]);
  // its own process group, so Cancel and the time limits stop git's helpers too (https, ssh, index-pack)
  const child = spawn(file, args, { cwd: tmp, env: gitEnv(remote), detached: true, stdio: ["ignore", "ignore", "pipe"] });
  job.child = child;
  let idle: NodeJS.Timeout | undefined;
  const stop = (why: string) => {
    if (job.state !== "running" || job.finishing) return;
    job.error = why;
    killGroup(child);
  };
  const poke = () => {
    clearTimeout(idle);
    idle = setTimeout(() => stop("git said nothing for 10 minutes, so the clone was stopped."), IDLE_MS);
  };
  const cap = setTimeout(() => stop("The clone took over 3 hours, so it was stopped."), MAX_MS);
  poke();
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (s: string) => {
    poke();
    // (only the tail is kept: progress lines repeat for as long as the clone runs)
    job.stderr = scrub((job.stderr + s).slice(-16_384), [remote.token]);
    job.progress = parseCloneProgress(job.stderr) ?? job.progress;
  });
  let over = false;
  const ended = (code: number | null) => {
    if (over) return;
    over = true;
    clearTimeout(idle);
    clearTimeout(cap);
    void finish(job, remote, dir, code).catch((e) => {
      job.state = "failed";
      job.error = scrub(e instanceof Error ? e.message : String(e), [remote.token]);
      job.endedAt = Date.now();
    });
  };
  child.on("error", () => ended(-1));
  child.on("close", ended);
  return view(job);
}

function killGroup(child: ChildProcess) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    /* gone */
  }
  setTimeout(() => {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      /* gone */
    }
  }, 3000).unref();
}

/** The clone has ended: into place if it went well, else its temporary folder gone and the reason kept. */
async function finish(job: Live, remote: Remote, dir: string, code: number | null) {
  if (job.state !== "running" || job.finishing) return;
  const fail = async (state: "failed" | "cancelled", error: string | null) => {
    await fs.rm(job.tmp, { recursive: true, force: true }).catch(() => {});
    job.state = state;
    job.error = error;
    job.endedAt = Date.now();
  };
  if (job.cancelled) return fail("cancelled", null);
  if (job.error) return fail("failed", job.error);
  if (code !== 0 || !(await hasOwnRepo(job.tmp)))
    return fail("failed", explainGitError(job.stderr, { host: remote.host, kind: remote.kind, token: !!remote.token, branch: job.branch }));

  job.finishing = true;
  try {
    await moveInto(job.tmp, dir);
  } catch (e) {
    job.finishing = false;
    return fail("failed", e instanceof Error ? e.message : String(e));
  }
  await fs.rmdir(job.tmp).catch(() => {});
  await setIdentity(dir);
  if (remote.token) await keepToken(job.slug, "", remote.url, remote.token).catch(() => {});
  const sig = await rescanProject(job.slug).catch(() => null);
  job.apps = sig ? sig.apps.length : null;
  job.state = "done";
  job.endedAt = Date.now();
  job.finishing = false;
}

/**
 * The clone's entries moved into the project's folder, the folder itself kept. Only into a folder still empty, and
 * never over anything: should something be there after all, what was moved goes back and the folder is as it was.
 */
async function moveInto(tmp: string, dir: string) {
  const names = await fs.readdir(tmp);
  const there = await fs.readdir(dir, { withFileTypes: true });
  if (there.length) throw notEmpty(listing(there.map((e) => ({ name: e.name, dir: e.isDirectory() }))));
  // the working tree first, .git last: the folder is a repository only once it's all there
  names.sort((a, b) => Number(a === ".git") - Number(b === ".git"));
  const moved: string[] = [];
  try {
    for (const name of names) {
      if (await fs.lstat(path.join(dir, name)).then(() => true, () => false)) throw new Error(`${name} appeared in the folder meanwhile`);
      await fs.rename(path.join(tmp, name), path.join(dir, name));
      moved.push(name);
    }
  } catch (e) {
    for (const name of moved.reverse()) await fs.rename(path.join(dir, name), path.join(tmp, name)).catch(() => {});
    throw new Error(`Couldn't move the clone into the folder (${e instanceof Error ? e.message : String(e)}); the folder is as it was.`);
  }
}

/** Cancel the project's import under way: git stopped, its temporary folder removed, the project's folder untouched. */
export function cancelImport(slug: string): ImportJob | null {
  const j = jobs.get(slug);
  if (!j || j.state !== "running") return j ? view(j) : null;
  if (j.finishing) throw new GitSetupError("Too late to cancel: the clone is being moved into place.", 409);
  j.cancelled = true;
  if (j.child) killGroup(j.child);
  return view(j);
}

/**
 * A new repository's commits need a name: when git has none for it (no global one on the box), the one of the
 * admin's own repository, as every repository here has.
 */
async function setIdentity(dir: string) {
  const get = async (cwd: string, key: string) => (await run("git", ["config", "--get", key], { cwd, timeout: 5000 }).catch(() => ({ stdout: "" }))).stdout.trim();
  for (const key of ["user.name", "user.email"]) {
    if (await get(dir, key)) continue;
    const v = await get(ADMIN_REPO, key);
    if (v) await run("git", ["config", "--local", key, v], { cwd: dir, timeout: 5000 }).catch(() => {});
  }
}

/**
 * git init in the project's folder (branch main), and origin when a URL is given (its token kept as the Remote dialog
 * keeps one), then a rescan. Files already there stay as they are. Refused: a repository already there, a .git git
 * can't use, apps in subfolders (one repository at the top would make them one app), an import under way.
 */
export async function initRepo(
  slug: string,
  input: { remoteUrl?: string | null; token?: string | null },
): Promise<{ branch: string; origin: string | null; check: { ok: boolean; message: string } | null; apps: number | null }> {
  const dir = await projectDir(slug);
  if (busy(slug)) throw new GitSetupError("An import into this project is under way.", 409);
  const remote = input.remoteUrl?.trim() ? parseRemote(input.remoteUrl, input.token) : null;
  const folder = await folderState(slug);
  if (!folder.exists) throw new GitSetupError(`The project's folder (${dir}) isn't there.`, 409);
  if (folder.hasRepo) throw new GitSetupError("This project has a repository already.", 409);
  if (folder.brokenGit)
    throw new GitSetupError("There's a .git in the folder that git can't use (empty or broken). Look at it in Files first: nothing was changed.", 409);
  if (folder.subApps.length)
    throw new GitSetupError(
      `Its apps are in subfolders (${folder.subApps.join(", ")}): one repository at the top would make the whole folder one app. Start one in each app's folder from a terminal instead (git init there).`,
      409,
    );

  const env = gitEnv(remote ?? { url: "", token: null });
  const git = (args: string[], timeout = 10_000) => run("git", args, { cwd: dir, env, timeout, maxBuffer: 4 * 1024 * 1024 });
  await git(["init", "--quiet", "--initial-branch=main", "--", dir]);
  if (!(await hasOwnRepo(dir))) throw new GitSetupError("git init didn't make a repository here.", 500);
  await setIdentity(dir);

  let check: { ok: boolean; message: string } | null = null;
  if (remote) {
    await git(["remote", "add", "--", "origin", remote.url]);
    if (remote.token) await keepToken(slug, "", remote.url, remote.token);
    try {
      await git(["ls-remote", "--heads", "--", remote.url], 20_000);
      check = { ok: true, message: remote.token ? `${remote.host} accepted the token` : `${remote.host} answers` };
    } catch (e) {
      const x = e as { stderr?: string; killed?: boolean };
      check = {
        ok: false,
        message: x.killed ? `${remote.host} didn't answer in 20 s` : explainGitError(scrub(x.stderr ?? "", [remote.token]), { host: remote.host, kind: remote.kind, token: !!remote.token }),
      };
    }
  }
  const sig = await rescanProject(slug).catch(() => null);
  return { branch: "main", origin: remote?.url ?? null, check, apps: sig ? sig.apps.length : null };
}
