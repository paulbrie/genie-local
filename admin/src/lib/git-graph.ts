import "server-only";

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { hasOwnRepo } from "@/lib/own-repo";
import { PROJECTS_ROOT, resolveProjectPath } from "@/lib/signals";

const execFileAsync = promisify(execFile);

/** How many commits (across all branches, date-ordered) the graph loads. */
const LOG_LIMIT = 200;
/** Cap on diff bytes returned for one commit, so a huge commit can't OOM us. */
const DIFF_MAX_BUFFER = 16 * 1024 * 1024;

/** ASCII unit/record separators — safe field delimiters for `git log` output. */
const US = "\x1f";
const RS = "\x1e";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type GitRef = {
  /** Short ref name, e.g. "main", "origin/main", "v1.2.0". */
  name: string;
  kind: "head" | "branch" | "remote" | "tag";
};

export type Commit = {
  hash: string;
  abbrev: string;
  parents: string[];
  refs: GitRef[];
  authorName: string;
  /** Author date, ISO-8601. */
  authorDate: string;
  subject: string;
};

/** One placed commit row plus the edge segments in the gap ABOVE it. */
export type GraphRow = {
  commit: Commit;
  /** Column (lane index) the commit dot sits in. */
  column: number;
  /** Palette index for the commit's lane. */
  color: number;
  /**
   * Line segments filling the vertical gap between the previous row and this
   * one. Each connects column `top` (previous row's level) to column `bottom`
   * (this row's level). Passthrough lanes have `top === bottom`.
   */
  edgesAbove: { top: number; bottom: number; color: number }[];
};

export type GitStatusFile = {
  /** Two-char porcelain XY code, e.g. " M", "??", "A ". */
  code: string;
  path: string;
  /** a rename's or copy's old path */
  from?: string;
  staged: boolean;
  unstaged: boolean;
};

/** A checkout's branch against origin: what Push would send. */
export type GitSync = {
  branch: string;
  /** the repo has an "origin" remote */
  origin: boolean;
  /** origin/<branch> exists */
  onOrigin: boolean;
  /** commits origin/<branch> lacks (never pushed: commits on no remote at all) */
  ahead: number;
  /** commits origin/<branch> has that the branch lacks (pull first) */
  behind: number;
};

export type GitGraph = {
  branch: string | null;
  /** what the history shows: every ref, one local branch, or one worktree's HEAD */
  view: GraphView;
  /** Column count, for sizing the SVG. */
  columns: number;
  rows: GraphRow[];
  status: GitStatusFile[];
  /** the checkout `status` is from, where Commit and Push act; null: the branch isn't checked out */
  checkout: string | null;
  /** that checkout's branch against origin; null: detached, or no checkout */
  sync: GitSync | null;
  /** True when the log was truncated at LOG_LIMIT. */
  truncated: boolean;
};

/** What the graph shows. "all": every ref, status of the main checkout. */
export type GraphView =
  | { kind: "all" }
  | { kind: "branch"; branch: string }
  | { kind: "worktree"; path: string };

/** A view as the API takes it: "branch:<name>", "wt:<path>", anything else = all. */
export function parseView(v: string | null | undefined): GraphView {
  if (v?.startsWith("branch:")) return { kind: "branch", branch: v.slice(7) };
  if (v?.startsWith("wt:")) return { kind: "worktree", path: v.slice(3) };
  return { kind: "all" };
}

/** The views on offer: local branches, and the repo's worktrees. */
export type GraphViews = {
  branches: string[];
  worktrees: { path: string; branch: string | null; main: boolean }[];
};

/** A git repo inside a project (an app dir with a .git). */
export type GitRepo = { app: string; path: string };

// ---------------------------------------------------------------------------
// Repo resolution (path-traversal guarded, mirrors signals.ts)
// ---------------------------------------------------------------------------

// A repository of its own (own-repo.ts), not only a `.git` there: with none git can use, git would act on the
// /opt/project repository around the project, and the Git tab would show and act on its history.
const isRepo = hasOwnRepo;

/**
 * Every git repo under a project: the project dir itself if it is one, else its
 * immediate app subdirectories that are repos. Same depth-1 model as
 * discoverApps() in signals.ts, but keyed to git presence.
 */
export async function listRepos(projectSlug: string): Promise<GitRepo[]> {
  const projectDir = resolveProjectPath(projectSlug);
  if (await isRepo(projectDir)) return [{ app: "", path: projectDir }];
  let entries: string[];
  try {
    entries = await fs.readdir(projectDir);
  } catch {
    return [];
  }
  const repos: GitRepo[] = [];
  for (const name of entries.sort()) {
    if (name.startsWith(".") || name === "node_modules") continue;
    const child = path.join(projectDir, name);
    try {
      if ((await fs.stat(child)).isDirectory() && (await isRepo(child)))
        repos.push({ app: name, path: child });
    } catch {
      /* unreadable — skip */
    }
  }
  return repos;
}

/**
 * Resolve a repo directory for (project, app), guarding against traversal: the
 * result must be the project dir or a direct child of it, and must be a repo.
 * Returns null if the app slug names no such repo.
 */
export async function resolveRepo(
  projectSlug: string,
  appSlug: string,
): Promise<string | null> {
  const projectDir = resolveProjectPath(projectSlug);
  if (!appSlug) return (await isRepo(projectDir)) ? projectDir : null;
  // Reject any separator/traversal in the app slug — it is a single dir name.
  if (appSlug.includes("/") || appSlug.includes("\\") || appSlug.includes(".."))
    return null;
  const dir = path.join(projectDir, appSlug);
  if (path.dirname(dir) !== projectDir) return null;
  return (await isRepo(dir)) ? dir : null;
}

// ---------------------------------------------------------------------------
// git invocation
// ---------------------------------------------------------------------------

async function git(cwd: string, args: string[], maxBuffer = 1024 * 1024) {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    timeout: 10_000,
    maxBuffer,
  });
  return stdout;
}

function parseRefs(decoration: string): GitRef[] {
  if (!decoration.trim()) return [];
  return decoration
    .split(",")
    .map((raw) => raw.trim())
    .filter(Boolean)
    .map((token): GitRef => {
      if (token.startsWith("tag: "))
        return { name: token.slice(5), kind: "tag" };
      if (token.startsWith("HEAD -> "))
        return { name: token.slice(8), kind: "head" };
      if (token === "HEAD") return { name: "HEAD", kind: "head" };
      if (token.includes("/")) return { name: token, kind: "remote" };
      return { name: token, kind: "branch" };
    });
}

/** Read up to LOG_LIMIT commits of `rev` (default: all refs), newest first. */
async function readLog(repoDir: string, rev?: string): Promise<Commit[]> {
  const format = ["%H", "%P", "%D", "%an", "%aI", "%s"].join(US) + RS;
  const out = await git(repoDir, [
    "log",
    rev ?? "--all",
    "--date-order",
    `--max-count=${LOG_LIMIT}`,
    `--pretty=format:${format}`,
  ]);
  const commits: Commit[] = [];
  for (const record of out.split(RS)) {
    const line = record.replace(/^\n/, "");
    if (!line.trim()) continue;
    const [hash, parents, decoration, authorName, authorDate, subject] =
      line.split(US);
    if (!hash) continue;
    commits.push({
      hash,
      abbrev: hash.slice(0, 7),
      parents: parents ? parents.split(" ").filter(Boolean) : [],
      refs: parseRefs(decoration ?? ""),
      authorName: authorName ?? "",
      authorDate: authorDate ?? "",
      subject: subject ?? "",
    });
  }
  return commits;
}

export async function readStatus(repoDir: string): Promise<GitStatusFile[]> {
  let out: string;
  try {
    // -z: paths verbatim (no quoting), a rename as "XY new\0old\0"
    out = await git(repoDir, ["status", "--porcelain=v1", "-z"]);
  } catch {
    return [];
  }
  const files: GitStatusFile[] = [];
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const file: GitStatusFile = {
      code,
      path: entry.slice(3),
      staged: code[0] !== " " && code[0] !== "?",
      unstaged: code[1] !== " ",
    };
    if (code[0] === "R" || code[0] === "C") file.from = parts[++i];
    files.push(file);
  }
  return files;
}

/** Where a checkout's branch stands against origin (local refs: Refresh fetches them). */
export async function readSync(dir: string): Promise<GitSync | null> {
  const branch = (await git(dir, ["symbolic-ref", "--short", "-q", "HEAD"]).catch(() => "")).trim();
  if (!branch) return null;
  const origin = (await git(dir, ["remote"]).catch(() => "")).split("\n").includes("origin");
  const remoteRef = `refs/remotes/origin/${branch}`;
  const onOrigin =
    origin && (await git(dir, ["rev-parse", "--verify", "--quiet", remoteRef]).then(() => true, () => false));
  if (onOrigin) {
    const [behind, ahead] = (await git(dir, ["rev-list", "--left-right", "--count", `${remoteRef}...refs/heads/${branch}`]))
      .trim()
      .split(/\s+/)
      .map(Number);
    return { branch, origin, onOrigin, ahead: ahead || 0, behind: behind || 0 };
  }
  const ahead = Number((await git(dir, ["rev-list", "--count", `refs/heads/${branch}`, "--not", "--remotes"]).catch(() => "0")).trim());
  return { branch, origin, onOrigin, ahead: ahead || 0, behind: 0 };
}

// ---------------------------------------------------------------------------
// Lane assignment (pure — no I/O, exported for testing)
// ---------------------------------------------------------------------------

type Lane = { hash: string; color: number } | null;

function firstFree(lanes: Lane[]): number {
  const i = lanes.indexOf(null);
  return i === -1 ? lanes.length : i;
}

/**
 * Assign each commit to a column and compute the edge segments between rows,
 * producing a renderable DAG. Commits must be newest-first (as `git log`
 * returns them). Pure: same input → same output, no dates/randomness.
 *
 * Model: `lanes[col]` holds the parent hash that column is currently routing
 * down toward. Walking top→bottom, a commit lands in the (leftmost) lane that
 * was waiting for it — or a fresh lane if it is a branch tip — then hands its
 * first parent back to that lane (mainline stays straight) and each extra
 * parent to a new lane (a merge fans out). Colors are stable per lane: a lane
 * keeps its colour as it flows down; new lanes take the next palette slot.
 */
export function assignLanes(commits: Commit[]): {
  rows: GraphRow[];
  columns: number;
} {
  const lanes: Lane[] = [];
  // Column each active lane emanates from at the TOP of the current gap: the
  // parent commit's column for a lane just opened by a branch/merge, else the
  // lane's own column (a straight passthrough).
  const topAnchor: number[] = [];
  const rows: GraphRow[] = [];
  let colorCounter = 0;
  let maxColumns = 0;

  for (const commit of commits) {
    // Lanes that were waiting for this commit (its children's lines).
    const incoming: number[] = [];
    for (let k = 0; k < lanes.length; k++)
      if (lanes[k]?.hash === commit.hash) incoming.push(k);

    let column: number;
    let color: number;
    if (incoming.length) {
      column = incoming[0];
      color = lanes[column]!.color;
    } else {
      column = firstFree(lanes);
      color = colorCounter++;
    }

    // Edges in the gap above this row. Each active lane runs from its top
    // anchor (where it left the previous row) down to its column here — or to
    // `column` when it is one of the lines converging into this commit.
    const edgesAbove: GraphRow["edgesAbove"] = [];
    for (let k = 0; k < lanes.length; k++) {
      const lane = lanes[k];
      if (!lane) continue;
      const bottom = lane.hash === commit.hash ? column : k;
      edgesAbove.push({ top: topAnchor[k], bottom, color: lane.color });
    }

    // Retire every incoming lane, then re-open the commit's own column for its
    // first parent so linear history draws as one unbroken vertical line.
    for (const k of incoming) lanes[k] = null;
    if (column >= lanes.length) lanes.length = column + 1;

    const [firstParent, ...extraParents] = commit.parents;
    lanes[column] = firstParent ? { hash: firstParent, color } : null;
    // Lanes opened by this commit emanate from its dot; existing passthrough
    // lanes now continue straight from their own column.
    for (let k = 0; k < lanes.length; k++)
      if (lanes[k]) topAnchor[k] = k;
    if (firstParent) topAnchor[column] = column;

    for (const parent of extraParents) {
      // Fan into an existing lane already heading to this parent if one exists
      // (a shared ancestor), otherwise open a new coloured lane for the merge.
      if (lanes.some((l) => l?.hash === parent)) continue;
      const nk = firstFree(lanes);
      if (nk >= lanes.length) lanes.length = nk + 1;
      lanes[nk] = { hash: parent, color: colorCounter++ };
      topAnchor[nk] = column; // the merge line branches off this commit's dot
    }

    rows.push({ commit, column, color, edgesAbove });
    maxColumns = Math.max(maxColumns, lanes.length, column + 1);
  }

  return { rows, columns: maxColumns };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** The repo's worktrees (`git worktree list`), the main checkout first; missing folders left out. */
async function readWorktrees(repoDir: string): Promise<GraphViews["worktrees"]> {
  const out = await git(repoDir, ["worktree", "list", "--porcelain"]).catch(() => "");
  return out
    .trim()
    .split(/\n\n+/)
    .filter(Boolean)
    .map((block, i) => ({
      path: /^worktree (.+)$/m.exec(block)?.[1] ?? "",
      branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] ?? null,
      main: i === 0,
      prunable: /^prunable/m.test(block),
    }))
    .filter((w) => w.path && !w.prunable)
    .map(({ path, branch, main }) => ({ path, branch, main }));
}

/** Local branches and worktrees the graph can be switched to. */
export async function getViews(repoDir: string): Promise<GraphViews> {
  const [refs, worktrees] = await Promise.all([
    git(repoDir, ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads"]).catch(() => ""),
    readWorktrees(repoDir),
  ]);
  return { branches: refs.split("\n").filter(Boolean), worktrees };
}

/**
 * The checkout a view's status comes from, and Commit / Push act in: the main
 * checkout (all), the worktree a branch is checked out in (null if none), or
 * the worktree itself, all as git lists them (nothing user-typed is a path).
 */
export async function checkoutDir(repoDir: string, view: GraphView): Promise<string | null> {
  if (view.kind === "all") return repoDir;
  const { branches, worktrees } = await getViews(repoDir);
  if (view.kind === "branch") {
    if (!branches.includes(view.branch)) throw new Error(`no local branch ${view.branch}`);
    return worktrees.find((w) => w.branch === view.branch)?.path ?? null;
  }
  const wt = worktrees.find((w) => w.path === view.path);
  if (!wt) throw new Error(`no worktree at ${view.path}`);
  return wt.path;
}

/**
 * Full graph payload for a repo: branch, placed rows, working-tree status.
 * `view` narrows it to a local branch (its history; the status of the worktree
 * it's checked out in, if any) or a worktree (its HEAD's history and its own
 * status). Both are checked against what git lists, so nothing user-typed
 * reaches git as a path or an option.
 */
export async function getGraph(repoDir: string, view: GraphView = { kind: "all" }): Promise<GitGraph> {
  const statusDir = await checkoutDir(repoDir, view);
  const dir = view.kind === "worktree" && statusDir ? statusDir : repoDir;
  const rev = view.kind === "branch" ? `refs/heads/${view.branch}` : view.kind === "worktree" ? "HEAD" : undefined;
  const [branch, commits, status, sync] = await Promise.all([
    view.kind === "branch"
      ? Promise.resolve(view.branch)
      : git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])
          .then((s) => s.trim() || null)
          .catch(() => null),
    readLog(dir, rev),
    statusDir ? readStatus(statusDir) : Promise.resolve([]),
    statusDir ? readSync(statusDir) : Promise.resolve(null),
  ]);
  const { rows, columns } = assignLanes(commits);
  return {
    branch,
    view,
    columns,
    rows,
    status,
    checkout: statusDir,
    sync,
    truncated: commits.length >= LOG_LIMIT,
  };
}

export type CommitDiff = {
  hash: string;
  /** Raw unified `git show` patch (no color), for the diff viewer. */
  patch: string;
};

const SHA_RE = /^[0-9a-f]{7,40}$/i;

/**
 * The full patch for one commit (`git show`). `hash` is validated as a hex sha
 * so it can never smuggle extra args into the git invocation.
 */
export async function getCommitDiff(
  repoDir: string,
  hash: string,
): Promise<CommitDiff | null> {
  if (!SHA_RE.test(hash)) return null;
  try {
    const patch = await git(
      repoDir,
      ["show", "--no-color", "--format=fuller", hash],
      DIFF_MAX_BUFFER,
    );
    return { hash, patch };
  } catch {
    return null;
  }
}

export { PROJECTS_ROOT };
