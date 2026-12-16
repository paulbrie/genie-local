import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import {
  autostashConflicted,
  blockedReason,
  classifyMergeFailure,
  confirmNotes,
  porcelainPaths,
  pullReport,
  type UpdateFacts,
} from "./admin-update-core";

const facts = (over: Partial<UpdateFacts> = {}): UpdateFacts => ({
  mode: "release",
  behind: 0,
  ahead: 0,
  undeployed: 0,
  dirtyAdmin: 0,
  dirtyAdminTracked: 0,
  targetHasReleaseScript: true,
  ...over,
});

describe("blockedReason", () => {
  it("release mode: uncommitted files, unpushed commits and a diverged checkout block nothing", () => {
    assert.equal(blockedReason(facts({ undeployed: 2, dirtyAdmin: 7, dirtyAdminTracked: 5 })), null);
    assert.equal(blockedReason(facts({ behind: 3, undeployed: 1, dirtyAdminTracked: 5 })), null);
    assert.equal(blockedReason(facts({ behind: 3, ahead: 2, undeployed: 1 })), null);
    assert.equal(blockedReason(facts({ ahead: 2, undeployed: 1 })), null);
  });
  it("release mode: GitHub's commit without the release script can't be deployed by the new helper", () => {
    assert.match(blockedReason(facts({ undeployed: 1, targetHasReleaseScript: false })) ?? "", /predates deploys from releases/);
    // (a pull alone needs no script)
    assert.equal(blockedReason(facts({ behind: 1, targetHasReleaseScript: false })), null);
  });
  it("tree mode (an older admin-ctl builds the checkout): uncommitted files in admin/ block, as they did", () => {
    assert.match(blockedReason(facts({ mode: "tree", undeployed: 1, dirtyAdminTracked: 2 })) ?? "", /2 files in admin\/ changed here.*would ship them/);
    assert.match(blockedReason(facts({ mode: "tree", behind: 1, dirtyAdminTracked: 1 })) ?? "", /1 file in admin\//);
    assert.match(blockedReason(facts({ mode: "tree", behind: 1, ahead: 1 })) ?? "", /1 commit of its own/);
    // untracked files alone didn't block before and don't now; nor does anything outside admin/
    assert.equal(blockedReason(facts({ mode: "tree", behind: 1, dirtyAdmin: 3 })), null);
  });
  it("nothing to do is never blocked", () => {
    assert.equal(blockedReason(facts({ mode: "tree", dirtyAdminTracked: 9 })), null);
  });
});

describe("confirmNotes", () => {
  it("says in a line that the uncommitted files stay here and aren't deployed", () => {
    assert.deepEqual(confirmNotes(facts({ undeployed: 1, dirtyAdmin: 1 })), ["1 uncommitted file in admin/ stays in this checkout and is not deployed."]);
    assert.match(confirmNotes(facts({ undeployed: 1, dirtyAdmin: 12 }))[0], /^12 uncommitted files/);
  });
  it("unpushed commits aren't deployed; a diverged checkout isn't pulled", () => {
    assert.deepEqual(confirmNotes(facts({ undeployed: 1, ahead: 2 })), ["2 commits made here and not pushed are not deployed until pushed."]);
    assert.match(confirmNotes(facts({ undeployed: 1, ahead: 1, behind: 4 }))[0], /1 commit not on GitHub, so it isn't pulled; GitHub's commit is deployed/);
  });
  it("tree mode says nothing (its guard blocks instead)", () => {
    assert.deepEqual(confirmNotes(facts({ mode: "tree", undeployed: 1, dirtyAdmin: 3, ahead: 1 })), []);
  });
});

describe("git's words", () => {
  it("classifies a refused fast-forward", () => {
    assert.equal(
      classifyMergeFailure("error: Your local changes to the following files would be overwritten by merge:\n\tadmin/x.ts\nPlease commit your changes or stash them before you merge.\nAborting\n"),
      "local-changes",
    );
    assert.equal(classifyMergeFailure("error: The following untracked working tree files would be overwritten by merge:\n\tadmin/new.ts\n"), "untracked");
    assert.equal(classifyMergeFailure("hint: Diverging branches can't be fast-forwarded\nfatal: Not possible to fast-forward, aborting.\n"), "diverged");
    assert.equal(classifyMergeFailure("fatal: something else\n"), "other");
  });
  it("tells an autostash that didn't go back cleanly", () => {
    assert.ok(autostashConflicted("Updating a..b\nFast-forward\nApplying autostash resulted in conflicts.\nYour changes are safe in the stash.\n"));
    assert.ok(!autostashConflicted("Updating a..b\nFast-forward\nApplied autostash.\n"));
  });
  it("reads status --porcelain -z, renames included", () => {
    assert.deepEqual(porcelainPaths(" M admin/a.ts\0?? admin/b c.ts\0R  admin/new.ts\0admin/old.ts\0A  admin/[slug]/route.ts\0"), [
      { path: "admin/a.ts", untracked: false },
      { path: "admin/b c.ts", untracked: true },
      { path: "admin/new.ts", untracked: false },
      { path: "admin/[slug]/route.ts", untracked: false },
    ]);
    assert.deepEqual(porcelainPaths(""), []);
  });
});

describe("pullReport", () => {
  it("a collision names the stash that keeps the edits, and the files with markers", () => {
    const r = pullReport({ kind: "pulled-conflict", commits: 2, stash: { ref: "stash@{0}", sha: "0123456789abcdef" }, conflicts: ["admin/a.ts"] }, "main");
    assert.equal(r.step, "Fast-forwarded main by 2 commits.");
    assert.match(r.warning ?? "", /nothing is lost, they are whole in stash@\{0\} \(0123456789, "autostash"\), and admin\/a\.ts now carries conflict markers/);
  });
  it("a refusal says nothing was pulled", () => {
    assert.match(pullReport({ kind: "refused", reason: "not a fast-forward." }, "main").warning ?? "", /^main not pulled: not a fast-forward\./);
    assert.deepEqual(pullReport({ kind: "up-to-date" }, "main"), {});
    assert.match(pullReport({ kind: "pulled", commits: 1, autostash: true }, "main").step ?? "", /by 1 commit \(the uncommitted edits in its way set aside/);
  });
});
