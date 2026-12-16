import "server-only";

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";

import { blockedReason, confirmNotes, pullReport, type DeployMode } from "@/lib/admin-update-core";
import { adminLog, changedBetween, git, hasReleaseScript, pullFastForward, readRepo } from "@/lib/admin-update-git";
import { DEPLOY_LOG, deployStatus, startDeploy } from "@/lib/deploy";
import { unshielded } from "@/lib/oom-shield.mjs";

const pexec = promisify(execFile);

/** `npm ci …` at the box's normal OOM standing, not the admin's (src/lib/oom-shield.mjs). */
function npmCi(args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; timeout: number; maxBuffer: number }) {
  const [file, ...argv] = unshielded(["npm", "ci", ...args]);
  return pexec(file, argv, opts);
}

/**
 * Updating the admin from GitHub: tell whether origin has anything the live
 * admin doesn't, and, when asked, ship it.
 *
 * What is deployed is origin's commit, built from the commit itself in a release
 * folder by `admin-ctl deploy --commit` (ops/admin-ctl, ops/admin-release.sh),
 * never this checkout's files: several agents edit it at once, and their
 * uncommitted work neither blocks a deploy nor ships with it. The checkout is
 * also brought up to date (a fast-forward that keeps local edits), but the
 * deploy doesn't wait on that going well. An admin-ctl installed before releases
 * builds the checkout as it is ("tree" mode): there the old guards stay.
 * The decisions are in admin-update-core.ts, the git in admin-update-git.ts.
 */

/** The app lives in admin/ inside the repo. Overridable so it can be tested. */
const REPO = process.env.ADMIN_REPO || "/opt/project";

export type UpdateStatus = {
  branch: string;
  /** Commits origin has that we don't. */
  behind: number;
  /** Commits we have that origin doesn't. */
  ahead: number;
  /** Subject lines of what's waiting, newest first. */
  incoming: string[];
  /**
   * Commits to admin/ the live admin doesn't have, which a deploy ships: up to
   * origin's commit (release mode), or this checkout's HEAD (tree mode).
   */
  undeployed: number;
  /** Their subject lines, newest first. */
  undeployedLog: string[];
  /** Uncommitted files in admin/ (changed or untracked): they stay here, and in tree mode block. */
  dirty: number;
  /** Why an update can't run now, if it can't. */
  blocked: string | null;
  /** One-liners for the confirmation: what stays out of the deploy. */
  notes: string[];
  /** How the installed admin-ctl deploys (see the comment above). */
  mode: DeployMode;
  /** The commit a deploy ships: origin's tip of the branch (release mode), or this checkout's HEAD (tree mode). */
  target: string | null;
  /** origin's tip of the branch, as just fetched: what a pull fast-forwards to. */
  origin: string | null;
  /** The commit the running admin was built from (prod only): a new one answering means the deploy landed. */
  built: string | null;
  /** A deploy is building now (admin-ctl's status says RUNNING, and not since long ago). */
  deploying: boolean;
  /** How the last deploy ended, if it did. */
  lastDeploy: "success" | "failed" | "none";
  checkedAt: number;
};

/** A deploy that says it's still RUNNING after this long has died somewhere: not "running" any more. */
const DEPLOY_STALE_MS = 15 * 60_000;

/** What GitHub has that the live admin doesn't. Fetches first, so it's current. */
export async function updateStatus(): Promise<UpdateStatus> {
  const out: UpdateStatus = {
    branch: "",
    behind: 0,
    ahead: 0,
    incoming: [],
    undeployed: 0,
    undeployedLog: [],
    dirty: 0,
    blocked: null,
    notes: [],
    mode: "tree",
    target: null,
    origin: null,
    built: process.env.ADMIN_BUILT_COMMIT || null,
    deploying: false,
    lastDeploy: "none",
    checkedAt: Date.now(),
  };
  const d = await deployStatus();
  out.deploying = d.deploy === "running" && (!d.deployTs || Date.now() - d.deployTs < DEPLOY_STALE_MS);
  out.lastDeploy = d.deploy === "failed" ? "failed" : d.deploy === "success" ? "success" : "none";
  out.mode = d.releases ? "release" : "tree";
  try {
    const repo = await readRepo(REPO);
    out.branch = repo.branch;
    out.ahead = repo.ahead;
    out.behind = repo.behind;
    out.incoming = repo.incoming;
    out.dirty = repo.dirtyAdmin;
    out.origin = repo.origin;
    out.target = out.mode === "release" ? repo.origin : repo.head;

    // What the live admin runs: this build's own commit, or (the dev instance) the release the helper made live.
    // (one git doesn't know, e.g. after a rewrite, counts as nothing to say)
    const live = out.built || d.release;
    if (live) {
      out.undeployedLog = await adminLog(REPO, live, out.target);
      out.undeployed = out.undeployedLog.length;
    }
    const facts = {
      mode: out.mode,
      behind: out.behind,
      ahead: out.ahead,
      undeployed: out.undeployed,
      dirtyAdmin: repo.dirtyAdmin,
      dirtyAdminTracked: repo.dirtyAdminTracked,
      targetHasReleaseScript: out.mode === "release" ? await hasReleaseScript(REPO, repo.origin) : false,
    };
    out.blocked = blockedReason(facts);
    out.notes = confirmNotes(facts);
  } catch (e) {
    out.blocked = `Couldn't reach the repository: ${(e as Error).message.split("\n")[0].slice(0, 160)}`;
  }
  return out;
}

export type UpdateResult = {
  ok: boolean;
  /** What happened, step by step, for the toast and the log. */
  steps: string[];
  /** What the owner should know and act on (a pull that collided with local edits): stays on screen. */
  warnings: string[];
  error?: string;
  /** A deploy was started: the page reloads once it's live. */
  deploying: boolean;
  /** Where to watch the build that follows. */
  log: string;
};

/**
 * Packages of the checkout whose lockfile a pull moved (the dev instance and the agents use them; a release has its
 * own). sp (tools/sp: the terminals' cockpits, the console) has nothing to build; deepsec (tools/deepsec, the review
 * before push's security scan) only where a project turned it on and it's there.
 */
async function reinstallPackages(changed: string[], steps: string[]) {
  if (changed.includes("tools/sp/package-lock.json")) {
    await npmCi(["--no-audit", "--no-fund"], { cwd: `${REPO}/tools/sp`, timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
    steps.push("sp's packages reinstalled.");
  }
  if (changed.includes("tools/deepsec/package-lock.json") && existsSync(`${REPO}/tools/deepsec/node_modules/deepsec`)) {
    await npmCi(["--ignore-scripts", "--omit=optional", "--no-audit", "--no-fund"], { cwd: `${REPO}/tools/deepsec`, timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
    steps.push("deepsec reinstalled.");
  }
  if (changed.includes("admin/package-lock.json")) {
    // The shell this inherits sets NODE_ENV=production, which would skip the very packages the build needs.
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of ["NODE_ENV"]) delete env[key];
    await npmCi(["--no-audit", "--no-fund"], { cwd: `${REPO}/admin`, env, timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
    steps.push("admin/'s packages reinstalled.");
  }
}

/**
 * Bring the checkout up to date with origin: a fast-forward that keeps local edits, then the packages whose lockfile
 * moved. Never forced; a checkout with commits of its own isn't pulled.
 */
async function pullCheckout(status: UpdateStatus, origin: string): Promise<{ steps: string[]; warnings: string[]; pulled: boolean }> {
  const steps: string[] = [];
  const warnings: string[] = [];
  if (status.ahead) {
    warnings.push(`${status.branch} not pulled: this checkout has ${status.ahead} commit(s) not on GitHub (merge by hand; nothing was changed).`);
    return { steps, warnings, pulled: false };
  }
  const before = (await git(REPO, ["rev-parse", "HEAD"])).trim();
  const outcome = await pullFastForward(REPO, origin);
  const report = pullReport(outcome, status.branch);
  if (report.step) steps.push(report.step);
  if (report.warning) warnings.push(report.warning);
  const pulled = outcome.kind === "pulled" || outcome.kind === "pulled-conflict";
  if (pulled) {
    try {
      await reinstallPackages(await changedBetween(REPO, before, origin), steps);
    } catch (e) {
      warnings.push(`Pulled, but reinstalling this checkout's packages failed: ${(e as Error).message.split("\n")[0].slice(0, 200)}`);
    }
  }
  return { steps, warnings, pulled };
}

/**
 * Take what's on GitHub and ship it. Release mode: pull the checkout when it can be (not needed for the deploy),
 * then `admin-ctl deploy --migrate --commit <origin's>`, which builds, migrates and restarts the admin, so the page
 * that asked for this will blink. Tree mode (an older admin-ctl): pull, which must work, then deploy the checkout.
 */
export async function runUpdate(): Promise<UpdateResult> {
  const status = await updateStatus();
  const fail = (error: string, steps: string[] = [], warnings: string[] = []): UpdateResult => ({ ok: false, steps, warnings, error, deploying: false, log: DEPLOY_LOG });
  // (admin-ctl would say "started" and its worker quietly give way to the one holding the lock)
  if (status.deploying) return fail("A deploy is already running: the admin restarts by itself when it's built.");
  if (status.blocked) return fail(status.blocked);
  if (!status.behind && !status.undeployed) return fail("Already up to date with GitHub.");
  const { target, origin } = status;
  if (!target || !origin) return fail("Couldn't tell which commit to deploy.");

  const steps: string[] = [];
  const warnings: string[] = [];
  if (status.behind) {
    const pull = await pullCheckout(status, origin);
    steps.push(...pull.steps);
    warnings.push(...pull.warnings);
    // tree mode builds the checkout: without the pull there's nothing new to build
    if (status.mode === "tree" && !pull.pulled) return fail(pull.warnings[0] ?? "Couldn't pull.", steps, warnings);
  }

  if (status.mode === "release" && !status.undeployed && (status.built || status.behind)) {
    steps.push("Nothing in admin/ changed since the live build: no deploy needed.");
    return { ok: true, steps, warnings, deploying: false, log: DEPLOY_LOG };
  }
  // Migrations run as part of the deploy, from the commit deployed: an update may well bring some.
  const deploy = status.mode === "release" ? await startDeploy(true, target) : await startDeploy(true);
  if (!deploy.ok) return fail(`The deploy wouldn't start: ${deploy.error ?? "unknown"}`, steps, warnings);
  const what = status.mode === "release" ? `Deploying ${target.slice(0, 7)} (GitHub's ${status.branch})` : `Deploying ${status.undeployed || status.behind} commit(s)`;
  steps.push(`${what}: it builds, migrates and restarts, so the admin will blink.`);
  return { ok: true, steps, warnings, deploying: true, log: DEPLOY_LOG };
}
