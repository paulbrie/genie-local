// The git half of updating the admin (src/lib/admin-update.ts), on a repository named by its path. No "server-only"
// import, so its test runs it against throwaway repositories under node. Nothing here forces, resets or drops: the
// one write is a fast-forward, with git's --autostash only when local edits are in its way.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { autostashConflicted, classifyMergeFailure, porcelainPaths, type PullOutcome, type StashRef } from "@/lib/admin-update-core";

const pexec = promisify(execFile);
const OPTS = { maxBuffer: 16 * 1024 * 1024 };
// (git's words parsed below are its C-locale ones; it never waits on a prompt)
const ENV = () => ({ ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" });

export async function git(repo: string, args: string[], timeout = 60_000): Promise<string> {
  const { stdout } = await pexec("git", ["-C", repo, ...args], { ...OPTS, timeout, env: ENV() });
  return stdout;
}

/** git that doesn't throw: its exit code and both streams. */
async function gitRun(repo: string, args: string[], timeout = 120_000): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await pexec("git", ["-C", repo, ...args], { ...OPTS, timeout, env: ENV() });
    return { code: 0, stdout, stderr };
  } catch (e) {
    const err = e as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return { code: typeof err.code === "number" ? err.code : 1, stdout: err.stdout ?? "", stderr: err.stderr || err.message || "" };
  }
}

const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);

export type RepoFacts = {
  branch: string;
  head: string;
  /** origin's tip of the branch, just fetched. */
  origin: string;
  ahead: number;
  behind: number;
  /** Subject lines of what origin has that this checkout doesn't, newest first. */
  incoming: string[];
  /** Uncommitted entries under admin/ (tracked changes and untracked files), and of those the tracked ones. */
  dirtyAdmin: number;
  dirtyAdminTracked: number;
};

/** Fetches origin, then what the checkout has and lacks. */
export async function readRepo(repo: string): Promise<RepoFacts> {
  const branch = (await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  // Talks to GitHub: the slowest step here, hence its own longer limit.
  await git(repo, ["fetch", "--quiet", "origin", branch], 45_000);
  const head = (await git(repo, ["rev-parse", "HEAD"])).trim();
  const origin = (await git(repo, ["rev-parse", "--verify", `refs/remotes/origin/${branch}^{commit}`])).trim();
  const [ahead, behind] = (await git(repo, ["rev-list", "--left-right", "--count", `${head}...${origin}`])).trim().split(/\s+/).map(Number);
  const incoming = behind ? lines(await git(repo, ["log", "--format=%s", "-12", `${head}..${origin}`])) : [];
  const dirty = porcelainPaths(await git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "admin"]));
  return {
    branch,
    head,
    origin,
    ahead: ahead || 0,
    behind: behind || 0,
    incoming,
    dirtyAdmin: dirty.length,
    dirtyAdminTracked: dirty.filter((d) => !d.untracked).length,
  };
}

/** Subject lines of the commits to admin/ in from..to, newest first ([] when git doesn't know `from`). */
export async function adminLog(repo: string, from: string, to: string): Promise<string[]> {
  return lines(await git(repo, ["log", "--format=%s", "-200", `${from}..${to}`, "--", "admin"]).catch(() => ""));
}

/** The commit carries the release build script (ops/admin-release.sh) a deploy runs. */
export async function hasReleaseScript(repo: string, commit: string): Promise<boolean> {
  return (await gitRun(repo, ["cat-file", "-e", `${commit}:admin/ops/admin-release.sh`], 10_000)).code === 0;
}

/** Files that differ between two commits. */
export async function changedBetween(repo: string, a: string, b: string): Promise<string[]> {
  return lines(await git(repo, ["diff", "--name-only", a, b]));
}

async function stashes(repo: string): Promise<StashRef[]> {
  return lines(await git(repo, ["stash", "list", "--format=%H %gd"]).catch(() => "")).map((l) => {
    const [sha, ref] = l.split(" ");
    return { sha, ref };
  });
}

/**
 * Fast-forward the checkout to `target` (origin's commit), keeping what is uncommitted in it. Plainly first: git
 * moves over local edits the incoming commits don't touch and leaves them be. Only when edits are in the way, again
 * with --autostash: set aside for that moment, the fast-forward, and put back; when putting them back collides, git
 * keeps them whole in the stash list, which the outcome names. Never forced: diverged history, or untracked files
 * the commits would overwrite, leave the checkout as it was.
 */
export async function pullFastForward(repo: string, target: string): Promise<PullOutcome> {
  const before = (await git(repo, ["rev-parse", "HEAD"])).trim();
  if (before === target) return { kind: "up-to-date" };
  const commits = Number((await git(repo, ["rev-list", "--count", `${before}..${target}`])).trim()) || 0;
  const firstLines = (s: string) => lines(s).filter((l) => !/^hint:/.test(l)).slice(0, 3).join(" ").slice(0, 300);

  // (--no-autostash: a merge.autoStash in someone's git config would otherwise stash here too)
  const plain = await gitRun(repo, ["merge", "--ff-only", "--no-autostash", target]);
  if (plain.code === 0) return { kind: "pulled", commits, autostash: false };
  const why = classifyMergeFailure(plain.stderr);
  if (why === "diverged") return { kind: "refused", reason: "this checkout and GitHub have each moved on (not a fast-forward)." };
  if (why === "untracked") return { kind: "refused", reason: `untracked files here are in the commits' way: ${firstLines(plain.stderr)}` };
  if (why !== "local-changes") return { kind: "refused", reason: firstLines(plain.stderr) || "git merge failed." };

  const known = new Set((await stashes(repo)).map((s) => s.sha));
  const auto = await gitRun(repo, ["merge", "--ff-only", "--autostash", target]);
  const after = (await git(repo, ["rev-parse", "HEAD"])).trim();
  const kept = (await stashes(repo)).find((s) => !known.has(s.sha));
  if (after === before) {
    return { kind: "refused", reason: firstLines(auto.stderr) || "git merge --autostash failed.", ...(kept ? { stash: kept } : {}) };
  }
  if (kept || autostashConflicted(auto.stderr)) {
    const stash = kept ?? (await stashes(repo))[0] ?? { ref: "stash@{0}", sha: "" };
    const conflicts = lines(await git(repo, ["diff", "--name-only", "--diff-filter=U"]).catch(() => ""));
    return { kind: "pulled-conflict", commits, stash, conflicts };
  }
  return { kind: "pulled", commits, autostash: true };
}
