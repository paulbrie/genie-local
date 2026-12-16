import "server-only";

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const pexec = promisify(execFile);

// The confined root-owned helper the UI drives via sudo. It builds a release of
// a commit (never the working tree: ops/admin-release.sh), migrates from it when
// asked, switches admin.service to it and restarts it; and controls the
// on-demand admin-dev instance. See admin/ops/admin-ctl. genie may run ONLY this
// as root (scoped sudoers). One installed before releases builds the working
// tree instead (status says which: `releases`).
const ADMIN_CTL = "/usr/local/bin/admin-ctl";
const SUDO = "sudo";
const EXEC_OPTS = { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 } as const;

/** Log id (relative to /tmp) the deploy streams to; open with the Logs page. */
export const DEPLOY_LOG = "projects/admin-deploy.log";

export type DeployState = "none" | "running" | "success" | "failed";

export type DeployStatus = {
  /** systemd `is-active` for the prod (/admin :3002) unit. */
  prod: string;
  /** systemd `is-active` for the dev (/admin-dev :3003) unit. */
  dev: string;
  /** Outcome of the most recent deploy. */
  deploy: DeployState;
  /** Epoch seconds of that outcome, when known. */
  deployTs: number | null;
  /**
   * The helper builds releases of a commit (it says `releases=1`); an older one
   * builds /opt/project/admin as it is, uncommitted files and all.
   */
  releases: boolean;
  /** The commit of the release admin.service runs (its `current`), when there is one. */
  release: string | null;
};

function cleanErr(e: unknown): string {
  const err = e as { stderr?: string; message?: string };
  return (err.stderr || err.message || "command failed").trim();
}

/** Parse `admin-ctl status` (`k=v` lines) into a typed snapshot. */
export async function deployStatus(): Promise<DeployStatus> {
  const out: DeployStatus = {
    prod: "unknown",
    dev: "unknown",
    deploy: "none",
    deployTs: null,
    releases: false,
    release: null,
  };
  try {
    const { stdout } = await pexec(SUDO, ["-n", ADMIN_CTL, "status"], EXEC_OPTS);
    for (const line of stdout.split("\n")) {
      const [k, v] = line.split("=");
      if (k === "prod") out.prod = (v ?? "").trim();
      else if (k === "dev") out.dev = (v ?? "").trim();
      else if (k === "deploy") {
        // "RUNNING <epoch>" | "SUCCESS <epoch>" | "FAILED <epoch>" | "none"
        const [word, ts] = v.trim().split(/\s+/);
        const map: Record<string, DeployState> = {
          RUNNING: "running",
          SUCCESS: "success",
          FAILED: "failed",
        };
        out.deploy = map[word] ?? "none";
        out.deployTs = ts ? Number(ts) * 1000 : null;
      } else if (k === "releases") out.releases = (v ?? "").trim() === "1";
      else if (k === "release") out.release = /^[0-9a-f]{40}$/.test((v ?? "").trim()) ? (v ?? "").trim() : null;
    }
  } catch {
    /* helper missing or sudo denied — leave the "unknown"/"none" defaults */
  }
  return out;
}

/**
 * Kick off a prod build + deploy. Returns immediately; the helper detaches the
 * build and streams progress to DEPLOY_LOG. Poll deployStatus() for the outcome.
 * `commit`: the one to ship (a helper that builds releases; without it, origin's
 * tip of the checkout's branch). An older helper ignores it and builds the tree.
 */
export async function startDeploy(
  migrate: boolean,
  commit?: string,
): Promise<{ ok: boolean; output?: string; error?: string }> {
  if (commit !== undefined && !/^[0-9a-f]{40}$/.test(commit)) return { ok: false, error: `not a commit id: ${commit}` };
  const args = ["-n", ADMIN_CTL, "deploy", ...(migrate ? ["--migrate"] : []), ...(commit ? ["--commit", commit] : [])];
  try {
    const { stdout, stderr } = await pexec(SUDO, args, EXEC_OPTS);
    return { ok: true, output: `${stdout}${stderr}`.trim() };
  } catch (e) {
    return { ok: false, error: cleanErr(e) };
  }
}
