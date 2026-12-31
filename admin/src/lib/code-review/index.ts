import "server-only";

import { execFile, spawn } from "node:child_process";
import { existsSync, openSync, promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { unshielded } from "@/lib/oom-shield.mjs";
import { moveReviewRepos, reviewReposIn, type ReviewConfig } from "@/lib/project-rename-core";
import { getProjectDetail } from "@/lib/scan";

import { pushBudgetMs, withDefaults, type Finding, type ReviewSettings } from "./core.mjs";

export type { Finding, ReviewSettings } from "./core.mjs";

const pexec = promisify(execFile);

/**
 * Review before push. A project's settings say which pushed branches Claude
 * reviews, whose pushes (agents', people's), and from which severity a finding
 * stops the push. They're written to REVIEW_DIR/config.json, keyed by repo, and a
 * pre-push hook in each of the project's git repos runs scripts/review-hook.mjs,
 * which reads them, reviews, and writes each result to REVIEW_DIR/results. All of
 * it works without the admin running; the admin only edits the settings, installs
 * the hooks and shows the results.
 */
const DIR = process.env.REVIEW_DIR ?? "/opt/project/.review";
const CONFIG = path.join(DIR, "config.json");
const RESULTS = path.join(DIR, "results");
const LIVE = path.join(DIR, "live");
// The repo's own copy, not the running admin's: the path is written into each project's hook and must outlive a
// deploy, and the live admin runs from a release folder that the one after next rewrites (ops/admin-ctl).
const HOOK_SCRIPT = path.join(process.env.ADMIN_REPO || "/opt/project", "admin", "scripts", "review-hook.mjs");
/** Marks the hook as ours, so it's never mistaken for (or written over) a project's own. */
const MARK = "# genie-review";
const CHAINED = "pre-push.genie-chained";

type Config = { repos: Record<string, { project: string; settings: ReviewSettings }> };

export type HookState =
  | { repo: string; state: "installed"; chained: boolean }
  | { repo: string; state: "missing" }
  | { repo: string; state: "manual"; why: string; line: string };

export type ReviewResult = {
  id: string;
  at: string;
  project: string;
  repo: string;
  branch: string;
  head: string;
  base: string | null;
  commits: string[];
  pusher: "agent" | "person";
  verdict: "passed" | "warned" | "blocked" | "error" | "timeout" | "overridden";
  summary: string;
  findings: Finding[];
  note: string | null;
  cached: boolean;
  durationMs: number;
  costUsd: number | null;
  /** deepsec's part, when the settings asked for it: the files it scanned (of those changed), its findings among them. */
  deepsec?: { files: number; of: number; findings: number; durationMs: number; costUsd: number | null; error: string | null; cached: boolean } | null;
};

/** A review under way: where it's at, what it's looking at, what Claude has done so far (the hook's live file). */
export type LiveReview = {
  id: string;
  at: string;
  project: string;
  repo: string;
  branch: string;
  pusher: "agent" | "person";
  pid: number;
  /** finding what the push adds; waiting for a free review slot; Claude reviewing */
  phase: "preparing" | "waiting" | "reviewing";
  reviewingSince?: string;
  commits: string[];
  files: number;
  added: number;
  removed: number;
  truncated: boolean;
  effort: ReviewSettings["effort"];
  timeoutSec: number;
  /** deepsec scanning alongside: how many of the changed files. */
  deepsec?: { files: number; of: number } | null;
  steps: { at: string; text: string }[];
  updatedAt: string;
};

export type ProjectReview = { settings: ReviewSettings; hooks: HookState[]; results: ReviewResult[]; live: LiveReview[]; deepsec: DeepsecState };

// deepsec (tools/deepsec, https://deepsec.sh): 270 MB once installed, so only when a project turns it on. Without its
// install scripts (nothing of its own needs one) and its optional binaries (Codex's, and a copy of claude: the hook
// runs the box's own).
// (the repo's: the live admin runs from a release of admin/ alone, with no tools/ beside it)
const DEEPSEC_DIR = path.join(process.env.ADMIN_REPO || "/opt/project", "tools", "deepsec");
const DEEPSEC_INSTALLING = path.join(DEEPSEC_DIR, ".installing");
const DEEPSEC_LOG = "/tmp/projects/deepsec-install.log";

/** Whether deepsec is there for the hook: installed, being installed, or not (`failed`: the last try's log says why). */
export type DeepsecState = "installed" | "installing" | "missing" | "failed";

export async function deepsecState(): Promise<DeepsecState> {
  if (existsSync(path.join(DEEPSEC_DIR, "node_modules", "deepsec", "dist", "cli.mjs"))) return "installed";
  const pid = Number(await fs.readFile(DEEPSEC_INSTALLING, "utf8").catch(() => "0"));
  if (pid && alive(pid)) return "installing";
  return pid ? "failed" : "missing";
}

/** Installs deepsec in the background (npm ci from tools/deepsec's lockfile), once; its log in DEEPSEC_LOG. */
export async function installDeepsec(): Promise<DeepsecState> {
  const state = await deepsecState();
  if (state === "installed" || state === "installing") return state;
  await fs.mkdir(path.dirname(DEEPSEC_LOG), { recursive: true });
  const log = openSync(DEEPSEC_LOG, "w");
  const [file, ...args] = unshielded(["npm", "ci", "--ignore-scripts", "--omit=optional", "--no-audit", "--no-fund"]);
  const child = spawn(file, args, { cwd: DEEPSEC_DIR, detached: true, stdio: ["ignore", log, log] });
  child.on("exit", (code) => {
    if (code === 0) void fs.rm(DEEPSEC_INSTALLING, { force: true });
  });
  child.unref();
  await fs.writeFile(DEEPSEC_INSTALLING, String(child.pid));
  return "installing";
}

async function readConfig(): Promise<Config> {
  try {
    const c = JSON.parse(await fs.readFile(CONFIG, "utf8"));
    return { repos: c?.repos ?? {} };
  } catch {
    return { repos: {} };
  }
}

async function writeConfig(c: Config) {
  await fs.mkdir(DIR, { recursive: true });
  const tmp = `${CONFIG}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(c, null, 1));
  await fs.rename(tmp, CONFIG);
}

/** How many repos of `dir` (a project's folder) have review settings: what the Rename action will move. */
export async function reviewConfigCounts(dir: string): Promise<number> {
  return reviewReposIn((await readConfig()) as ReviewConfig, dir);
}

/**
 * A project was renamed (project-rename.ts): its repos' settings, keyed by path, move to the new folder, and their
 * `project` to the new slug. Returns how many moved. (Results already written keep the old name.)
 */
export async function moveReviewConfig(from: string, to: string, oldSlug: string, newSlug: string): Promise<number> {
  const { config, moved } = moveReviewRepos((await readConfig()) as ReviewConfig, from, to, oldSlug, newSlug);
  if (moved > 0) await writeConfig(config as Config);
  return moved;
}

/** The project's git repos: its apps that are one. */
async function projectRepos(slug: string): Promise<string[] | null> {
  const detail = await getProjectDetail(slug);
  if (!detail) return null;
  return detail.apps.filter(({ app }) => app.isGit).map(({ app }) => app.path);
}

const git = async (repo: string, args: string[]) => (await pexec("git", ["-C", repo, ...args], { timeout: 15_000 })).stdout.trim();

/** The hook that runs the review: the repo's own pre-push hook (kept as pre-push.genie-chained) first, then ours. */
function hookText() {
  return `#!/bin/sh
${MARK}: installed by the admin (a project's Git tab, "Review before push"); turned off there, it goes.
input=$(cat)
here=$(dirname "$0")
if [ -x "$here/${CHAINED}" ]; then
  printf '%s\\n' "$input" | "$here/${CHAINED}" "$@" || exit $?
fi
printf '%s\\n' "$input" | "${process.execPath}" "${HOOK_SCRIPT}" "$(pwd)" "$@"
`;
}

/** Where a repo's hooks live, and whether another tool (husky…) generates them there. */
async function hooksDir(repo: string) {
  const custom = await git(repo, ["config", "--get", "core.hooksPath"]).catch(() => "");
  const dir = await git(repo, ["rev-parse", "--path-format=absolute", "--git-path", "hooks"]);
  return { dir, custom };
}

export async function hookState(repo: string): Promise<HookState> {
  const { dir, custom } = await hooksDir(repo);
  const text = await fs.readFile(path.join(dir, "pre-push"), "utf8").catch(() => "");
  if (text.includes(MARK)) return { repo, state: "installed", chained: await fs.access(path.join(dir, CHAINED)).then(() => true, () => false) };
  if (custom)
    return {
      repo,
      state: "manual",
      why: `its hooks come from ${custom} (husky or the like), which would write over ours: add this line to the repo's own pre-push hook`,
      line: `"${process.execPath}" "${HOOK_SCRIPT}" "$(pwd)" "$@"`,
    };
  return { repo, state: "missing" };
}

export async function install(repo: string) {
  const { dir, custom } = await hooksDir(repo);
  if (custom) return; // see hookState: the user adds the line
  await fs.mkdir(dir, { recursive: true });
  const hook = path.join(dir, "pre-push");
  const existing = await fs.readFile(hook, "utf8").catch(() => null);
  if (existing?.includes(MARK)) return;
  // a project's own pre-push hook keeps running, before the review
  if (existing !== null) await fs.rename(hook, path.join(dir, CHAINED));
  await fs.writeFile(hook, hookText(), { mode: 0o755 });
}

export async function uninstall(repo: string) {
  const { dir } = await hooksDir(repo);
  const hook = path.join(dir, "pre-push");
  const existing = await fs.readFile(hook, "utf8").catch(() => null);
  if (!existing?.includes(MARK)) return;
  await fs.rm(hook);
  await fs.rename(path.join(dir, CHAINED), hook).catch(() => {});
}

/** The newest results `pick` picks, newest first (of the newest `scan` written). */
async function results(pick: (r: ReviewResult) => boolean, limit = 30, scan = Infinity): Promise<ReviewResult[]> {
  const names = (await fs.readdir(RESULTS).catch(() => [] as string[])).filter((n) => n.endsWith(".json")).sort().reverse().slice(0, scan);
  const out: ReviewResult[] = [];
  for (const n of names) {
    if (out.length >= limit) break;
    const r = JSON.parse(await fs.readFile(path.join(RESULTS, n), "utf8").catch(() => "null")) as ReviewResult | null;
    if (r && pick(r)) out.push(r);
  }
  return out;
}

/** A review's result by its id (results are named `<at>-<id>.json`); null: none. */
export async function resultById(id: string): Promise<ReviewResult | null> {
  if (!/^[\w-]{4,64}$/.test(id)) return null;
  const name = (await fs.readdir(RESULTS).catch(() => [] as string[])).find((n) => n.endsWith(`-${id}.json`));
  if (!name) return null;
  const r = JSON.parse(await fs.readFile(path.join(RESULTS, name), "utf8").catch(() => "null")) as ReviewResult | null;
  return r?.id === id ? r : null;
}

/** The review of a push from `dir` to `branch` begun since `since` (an ISO time), once it's done; null: none. */
export async function pushReview(dir: string, branch: string, since: string): Promise<ReviewResult | null> {
  return (await results((r) => r.repo === dir && r.branch === branch && r.at >= since, 1, 50))[0] ?? null;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The reviews under way that `pick` picks, the oldest first. One whose hook is gone (killed mid-review) is cleared away. */
export async function liveReviews(pick: (r: LiveReview) => boolean): Promise<LiveReview[]> {
  const out: LiveReview[] = [];
  for (const n of (await fs.readdir(LIVE).catch(() => [] as string[])).filter((x) => x.endsWith(".json"))) {
    const file = path.join(LIVE, n);
    const r = JSON.parse(await fs.readFile(file, "utf8").catch(() => "null")) as LiveReview | null;
    if (!r) continue;
    if (!alive(r.pid)) {
      await fs.rm(file, { force: true }).catch(() => {});
      continue;
    }
    if (pick(r)) out.push(r);
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/** How long a push from `repo` may take: with its review on, time for the review (and a wait for a free slot) too. */
export async function pushTimeoutMs(repo: string): Promise<number> {
  return pushBudgetMs((await readConfig()).repos[repo]?.settings);
}

export async function projectReview(slug: string): Promise<ProjectReview | null> {
  const repos = await projectRepos(slug);
  if (!repos) return null;
  const config = await readConfig();
  const settings = withDefaults(repos.map((r) => config.repos[r]?.settings).find(Boolean));
  return {
    settings,
    hooks: await Promise.all(repos.map(hookState)),
    results: await results((r) => r.project === slug),
    live: await liveReviews((r) => r.project === slug),
    deepsec: await deepsecState(),
  };
}

/** Saves a project's settings for all its repos and installs (or, turned off, removes) their hooks. */
export async function saveProjectReview(slug: string, settings: ReviewSettings): Promise<ProjectReview | null> {
  const repos = await projectRepos(slug);
  if (!repos) return null;
  const config = await readConfig();
  for (const repo of repos) config.repos[repo] = { project: slug, settings };
  await writeConfig(config);
  for (const repo of repos) await (settings.enabled ? install(repo) : uninstall(repo));
  if (settings.enabled && settings.deepsec) await installDeepsec();
  return projectReview(slug);
}
