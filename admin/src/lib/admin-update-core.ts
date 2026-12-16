// Updating the admin, the decisions: what blocks a deploy, what the confirmation says, how a pull went. Pure, for
// src/lib/admin-update.ts (which asks git through admin-update-git.ts) and its tests.
//
// How a deploy works (ops/admin-ctl, ops/admin-release.sh): the helper builds a release of one commit, exported from
// git, and admin.service runs it; the working tree is never built, so what is lying in it uncommitted neither blocks
// a deploy nor ships with it. The commit is origin's: what is committed and pushed is what goes live, and commits made
// here but not pushed wait for their push. An admin-ctl installed before releases ("tree" mode) still builds the
// working tree as it is, so there the old guard stays: uncommitted files in admin/ would ship, and block.

export type DeployMode = "release" | "tree";

export type UpdateFacts = {
  mode: DeployMode;
  /** Commits origin has that this checkout doesn't, and the reverse. */
  behind: number;
  ahead: number;
  /** Commits to admin/ a deploy would bring to the live admin. */
  undeployed: number;
  /** Uncommitted entries under admin/: tracked files changed, and untracked ones. */
  dirtyAdmin: number;
  /** Of those, tracked files changed (what a build of the tree would compile). */
  dirtyAdminTracked: number;
  /** Origin's commit carries ops/admin-release.sh (release mode can deploy it). */
  targetHasReleaseScript: boolean;
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Why the button can't run now, or null. */
export function blockedReason(f: UpdateFacts): string | null {
  if (!f.behind && !f.undeployed) return null;
  if (f.mode === "release") {
    if (f.undeployed && !f.targetHasReleaseScript) {
      return "GitHub's commit predates deploys from releases (no admin/ops/admin-release.sh in it): push the commit that brings it first.";
    }
    return null;
  }
  // The installed admin-ctl builds the working tree: what's in it uncommitted would ship.
  if (f.dirtyAdminTracked) {
    return `${plural(f.dirtyAdminTracked, "file")} in admin/ changed here and not committed: the installed admin-ctl builds this checkout as it is, so the build would ship them (the admin-ctl in admin/ops builds the commit instead; deploy/README.md says how to install it).`;
  }
  if (f.behind && f.ahead) return `This checkout has ${plural(f.ahead, "commit")} of its own: merge or push them first.`;
  return null;
}

/** One-liners for the confirmation: what stays out of the deploy. */
export function confirmNotes(f: UpdateFacts): string[] {
  if (f.mode !== "release") return [];
  const notes: string[] = [];
  if (f.dirtyAdmin) {
    const one = f.dirtyAdmin === 1;
    notes.push(`${plural(f.dirtyAdmin, "uncommitted file")} in admin/ ${one ? "stays" : "stay"} in this checkout and ${one ? "is" : "are"} not deployed.`);
  }
  if (f.ahead) {
    notes.push(
      f.behind
        ? `This checkout has ${plural(f.ahead, "commit")} not on GitHub, so it isn't pulled; GitHub's commit is deployed, without them.`
        : `${plural(f.ahead, "commit")} made here and not pushed ${f.ahead === 1 ? "is" : "are"} not deployed until pushed.`,
    );
  }
  return notes;
}

/** What a failed `git merge --ff-only` said, in git's C-locale words. */
export function classifyMergeFailure(stderr: string): "local-changes" | "untracked" | "diverged" | "other" {
  if (/Your local changes to the following files would be overwritten/i.test(stderr)) return "local-changes";
  if (/untracked working tree files would be (overwritten|removed)/i.test(stderr)) return "untracked";
  if (/Not possible to fast-forward/i.test(stderr)) return "diverged";
  return "other";
}

/** `git merge --autostash` couldn't put the local edits back cleanly (it keeps them in the stash list then). */
export function autostashConflicted(stderr: string): boolean {
  return /Applying autostash resulted in conflicts|Your changes are safe in the stash/i.test(stderr);
}

export type StashRef = { ref: string; sha: string };

export type PullOutcome =
  | { kind: "up-to-date" }
  | { kind: "pulled"; commits: number; autostash: boolean }
  /** Pulled, but the local edits collided with it: they are whole in `stash`; `conflicts` have git's markers. */
  | { kind: "pulled-conflict"; commits: number; stash: StashRef; conflicts: string[] }
  /** Not pulled: nothing changed (`stash` when git had to keep the edits aside after all). */
  | { kind: "refused"; reason: string; stash?: StashRef };

/** The step for the toast, or the warning that stays on screen. */
export function pullReport(o: PullOutcome, branch: string): { step?: string; warning?: string } {
  switch (o.kind) {
    case "up-to-date":
      return {};
    case "pulled":
      return {
        step: `Fast-forwarded ${branch} by ${plural(o.commits, "commit")}${o.autostash ? " (the uncommitted edits in its way set aside for that moment and put back)" : ""}.`,
      };
    case "pulled-conflict":
      return {
        step: `Fast-forwarded ${branch} by ${plural(o.commits, "commit")}.`,
        warning:
          `Uncommitted edits collided with the pull: nothing is lost, they are whole in ${o.stash.ref} (${o.stash.sha.slice(0, 10)}, "autostash")` +
          (o.conflicts.length
            ? `, and ${o.conflicts.slice(0, 5).join(", ")}${o.conflicts.length > 5 ? ` and ${o.conflicts.length - 5} more` : ""} now ${o.conflicts.length === 1 ? "carries" : "carry"} conflict markers.`
            : ".") +
          ` Resolve, then \`git stash drop ${o.stash.ref}\`.`,
      };
    case "refused":
      return {
        warning:
          `${branch} not pulled: ${o.reason}` +
          (o.stash ? ` The uncommitted edits are whole in ${o.stash.ref} (${o.stash.sha.slice(0, 10)}).` : ""),
      };
  }
}

/** Git's `status --porcelain=v1 -z` → paths (a rename gives its new path; its old one follows as an extra field). */
export function porcelainPaths(z: string): { path: string; untracked: boolean }[] {
  const out: { path: string; untracked: boolean }[] = [];
  const fields = z.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f.length < 4) continue;
    const xy = f.slice(0, 2);
    out.push({ path: f.slice(3), untracked: xy === "??" });
    if (xy[0] === "R" || xy[0] === "C") i++;
  }
  return out;
}
