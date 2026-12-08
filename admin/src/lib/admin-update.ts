import "server-only";

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";

import { DEPLOY_LOG, deployStatus, startDeploy } from "@/lib/deploy";
import { unshielded } from "@/lib/oom-shield.mjs";

const pexec = promisify(execFile);

/** `npm ci …` at the box's normal OOM standing, not the admin's (src/lib/oom-shield.mjs). */
function npmCi(args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; timeout: number; maxBuffer: number }) {
  const [file, ...argv] = unshielded(["npm", "ci", ...args]);
  return pexec(file, argv, opts);
}

/**
 * Updating the admin from GitHub: tell whether origin has anything we don't,
 * and, when asked, take it and ship it.
 *
 * The repo belongs to genie, so the git side needs no privileges; only the last
 * step does, and that goes through the same scoped `admin-ctl deploy` the
 * Services page already uses. Nothing here force-updates: the pull is
 * fast-forward only, so local commits or edits in the way stop it with a
 * message rather than being thrown away.
 */

const GIT_OPTS = { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 };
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
   * Commits to admin/ in this checkout that the running build doesn't have: made
   * here (and pushed), so GitHub isn't ahead, but not deployed yet.
   */
  undeployed: number;
  /** Their subject lines, newest first. */
  undeployedLog: string[];
  /** Files changed locally and not committed, which a pull could collide with. */
  dirty: number;
  /** Why an update can't run now, if it can't. */
  blocked: string | null;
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

async function git(args: string[], timeout = GIT_OPTS.timeout) {
  const { stdout } = await pexec("git", ["-C", REPO, ...args], { ...GIT_OPTS, timeout });
  return stdout.trim();
}

/** What GitHub has that this checkout doesn't. Fetches first, so it's current. */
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
    built: process.env.ADMIN_BUILT_COMMIT || null,
    deploying: false,
    lastDeploy: "none",
    checkedAt: Date.now(),
  };
  const d = await deployStatus();
  out.deploying = d.deploy === "running" && (!d.deployTs || Date.now() - d.deployTs < DEPLOY_STALE_MS);
  out.lastDeploy = d.deploy === "failed" ? "failed" : d.deploy === "success" ? "success" : "none";
  try {
    out.branch = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
    // Talks to GitHub: the slowest step here, hence its own longer limit.
    await git(["fetch", "--quiet", "origin", out.branch], 45_000);
    const counts = await git(["rev-list", "--left-right", "--count", `${out.branch}...origin/${out.branch}`]);
    const [ahead, behind] = counts.split(/\s+/).map(Number);
    out.ahead = ahead || 0;
    out.behind = behind || 0;
    if (out.behind) {
      const log = await git(["log", "--format=%s", "-12", `${out.branch}..origin/${out.branch}`]);
      out.incoming = log ? log.split("\n") : [];
    }
    const status = await git(["status", "--porcelain"]);
    const changed = status ? status.split("\n").filter((l) => !l.startsWith("??")) : [];
    out.dirty = changed.length;

    // (only a production build knows its commit; one git doesn't know, e.g. after a rewrite, counts as nothing to say)
    const built = process.env.ADMIN_BUILT_COMMIT;
    if (built) {
      const log = await git(["log", "--format=%s", `${built}..HEAD`, "--", "admin"]).catch(() => "");
      out.undeployedLog = log ? log.split("\n") : [];
      out.undeployed = out.undeployedLog.length;
    }

    const changedAdmin = changed.filter((l) => l.slice(3).startsWith("admin/")).length;
    if (!out.behind && !out.undeployed) out.blocked = null;
    else if (!out.behind) out.blocked = changedAdmin ? `${changedAdmin} file(s) in admin/ changed here and not committed — the build would ship them.` : null;
    else if (out.ahead) out.blocked = `This checkout has ${out.ahead} commit(s) of its own — merge or push them first.`;
    else if (out.dirty) out.blocked = `${out.dirty} file(s) changed here and not committed — a pull could collide with them.`;
  } catch (e) {
    out.blocked = `Couldn't reach the repository: ${(e as Error).message.split("\n")[0].slice(0, 160)}`;
  }
  return out;
}

export type UpdateResult = {
  ok: boolean;
  /** What happened, step by step, for the toast and the log. */
  steps: string[];
  error?: string;
  /** Where to watch the build that follows. */
  log: string;
};

/**
 * Bring the checkout up to date with origin: fast-forward, and reinstall
 * packages if the lockfile moved. Returns what it did, or why it wouldn't.
 * Kept apart from the deploy so the risky half can be exercised on its own.
 */
export async function fastForward(): Promise<{ ok: boolean; steps: string[]; error?: string }> {
  const steps: string[] = [];
  const fail = (error: string) => ({ ok: false, steps, error });

  const status = await updateStatus();
  if (status.blocked) return fail(status.blocked);
  if (!status.behind) return fail("Already up to date with GitHub.");

  const before = await git(["rev-parse", "HEAD"]).catch(() => "");
  try {
    await git(["merge", "--ff-only", `origin/${status.branch}`]);
    steps.push(`Fast-forwarded ${status.branch} by ${status.behind} commit(s).`);
  } catch (e) {
    return fail(`Couldn't fast-forward: ${(e as Error).message.split("\n").slice(-2).join(" ").slice(0, 200)}`);
  }

  // Packages only when the lockfile actually moved — npm ci is the slow part.
  try {
    const changed = (await git(["diff", "--name-only", before, "HEAD"])).split("\n");
    // sp (tools/sp: the terminals' cockpits, the console) has packages of its own, and nothing to build
    if (changed.includes("tools/sp/package-lock.json")) {
      await npmCi(["--no-audit", "--no-fund"], { cwd: `${REPO}/tools/sp`, timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
      steps.push("sp's packages reinstalled.");
    }
    // deepsec (tools/deepsec, the review before push's security scan): only where a project turned it on and it's there
    if (changed.includes("tools/deepsec/package-lock.json") && existsSync(`${REPO}/tools/deepsec/node_modules/deepsec`)) {
      await npmCi(["--ignore-scripts", "--omit=optional", "--no-audit", "--no-fund"], { cwd: `${REPO}/tools/deepsec`, timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
      steps.push("deepsec reinstalled.");
    }
    if (changed.includes("admin/package-lock.json")) {
      steps.push("Lockfile changed — reinstalling packages…");
      // The shell this inherits sets NODE_ENV=production, which would skip the
      // very packages the build needs.
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const key of ["NODE_ENV"]) delete env[key];
      await npmCi(["--no-audit", "--no-fund"], {
        cwd: `${REPO}/admin`,
        env,
        timeout: 600_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      steps.push("Packages reinstalled.");
    }
  } catch (e) {
    return fail(`Pulled, but installing packages failed: ${(e as Error).message.split("\n")[0].slice(0, 200)}`);
  }
  return { ok: true, steps };
}

/**
 * Ship the commits made here that the running admin doesn't have yet: nothing
 * to pull, straight to `admin-ctl deploy` (with migrations, as for an update).
 */
async function deployLocal(status: UpdateStatus): Promise<UpdateResult> {
  if (status.blocked) return { ok: false, steps: [], error: status.blocked, log: DEPLOY_LOG };
  const deploy = await startDeploy(true);
  if (!deploy.ok) return { ok: false, steps: [], error: `The deploy wouldn't start: ${deploy.error ?? "unknown"}`, log: DEPLOY_LOG };
  return { ok: true, steps: [`Deploying ${status.undeployed} commit(s) — the admin will blink.`], log: DEPLOY_LOG };
}

/**
 * Take what's on GitHub and ship it: fast-forward, then hand over to
 * `admin-ctl deploy`, which builds, migrates and restarts the admin — so the
 * page that asked for this will blink.
 */
export async function runUpdate(): Promise<UpdateResult> {
  const status = await updateStatus();
  // (admin-ctl would say "started" and its worker quietly give way to the one holding the lock)
  if (status.deploying) {
    return { ok: false, steps: [], error: "A deploy is already running: the admin restarts by itself when it's built.", log: DEPLOY_LOG };
  }
  if (!status.behind && status.undeployed) return deployLocal(status);
  const pulled = await fastForward();
  if (!pulled.ok) return { ...pulled, log: DEPLOY_LOG };

  // Migrations run as part of the deploy: an update may well bring some.
  const deploy = await startDeploy(true);
  if (!deploy.ok) {
    return { ok: false, steps: pulled.steps, error: `Pulled, but the deploy wouldn't start: ${deploy.error ?? "unknown"}`, log: DEPLOY_LOG };
  }
  return { ok: true, steps: [...pulled.steps, "Building and restarting — the admin will blink."], log: DEPLOY_LOG };
}
