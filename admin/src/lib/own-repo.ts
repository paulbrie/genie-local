// Whether a folder is a git repository of its own, by what git itself needs to see in it. A project's folder sits
// inside the /opt/project repository, and git looks for a repository up the tree: run in a project with no `.git` of
// its own, or with one git can't use (an empty `.git` folder, a `gitdir:` file pointing nowhere), every git command
// acts on /opt/project instead, its history, its branches, its remote. So anything that runs git in a project's folder
// asks this first, rather than only whether a `.git` exists. No server-only imports: own-repo.test.ts runs it directly.

import { promises as fs } from "node:fs";
import path from "node:path";

async function isDir(p: string): Promise<boolean> {
  return (await fs.stat(p).catch(() => null))?.isDirectory() ?? false;
}

async function isFile(p: string): Promise<boolean> {
  return (await fs.stat(p).catch(() => null))?.isFile() ?? false;
}

/**
 * `dir/.git` is a repository git will use there: a folder with HEAD, objects/ and refs/ (git's own test, minus
 * reading HEAD), or a `gitdir: <path>` file (a worktree, a submodule) whose folder has a HEAD.
 */
export async function hasOwnRepo(dir: string): Promise<boolean> {
  const dotGit = path.join(dir, ".git");
  const st = await fs.stat(dotGit).catch(() => null);
  if (!st) return false;
  if (st.isDirectory()) {
    return (await isFile(path.join(dotGit, "HEAD"))) && (await isDir(path.join(dotGit, "objects"))) && (await isDir(path.join(dotGit, "refs")));
  }
  if (!st.isFile() || st.size > 4096) return false;
  const m = /^gitdir: (.+?)\s*$/m.exec(await fs.readFile(dotGit, "utf8").catch(() => ""));
  if (!m) return false;
  return isFile(path.join(path.resolve(dir, m[1]), "HEAD"));
}

/**
 * The environment that keeps git from looking above `root` for a repository (GIT_CEILING_DIRECTORIES): a command run
 * in a folder under it that has no repository of its own then fails, rather than finding the one around it.
 */
export function ceilingEnv(root: string): { GIT_CEILING_DIRECTORIES: string } {
  return { GIT_CEILING_DIRECTORIES: path.resolve(root) };
}
