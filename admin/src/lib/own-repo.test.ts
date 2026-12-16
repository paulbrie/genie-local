import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { ceilingEnv, hasOwnRepo } from "./own-repo";

// An outer repository with project folders inside it, as /opt/project holds projects/<name>.
const root = mkdtempSync(path.join(tmpdir(), "own-repo-"));
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
git(root, "init", "-q", "-b", "main");
const projects = path.join(root, "projects");
mkdirSync(projects);
after(() => rmSync(root, { recursive: true, force: true }));

const folder = (name: string) => {
  const d = path.join(projects, name);
  mkdirSync(d, { recursive: true });
  return d;
};

describe("hasOwnRepo", () => {
  it("is false for a folder with no .git, which git would take for the repository around it", async () => {
    const d = folder("empty");
    assert.equal(await hasOwnRepo(d), false);
    assert.equal(git(d, "rev-parse", "--show-toplevel"), root);
  });

  it("is true for a repository of its own", async () => {
    const d = folder("own");
    git(d, "init", "-q", "-b", "main");
    assert.equal(await hasOwnRepo(d), true);
  });

  it("is false for a .git git can't use: an empty folder, a gitdir file pointing nowhere, junk", async () => {
    const empty = folder("empty-dot-git");
    mkdirSync(path.join(empty, ".git"));
    assert.equal(await hasOwnRepo(empty), false);
    // (the hole: git walks past it to the outer repository)
    assert.equal(git(empty, "rev-parse", "--show-toplevel"), root);

    const nowhere = folder("gitdir-nowhere");
    writeFileSync(path.join(nowhere, ".git"), "gitdir: /nonexistent/x\n");
    assert.equal(await hasOwnRepo(nowhere), false);

    const junk = folder("junk");
    writeFileSync(path.join(junk, ".git"), "hello\n");
    assert.equal(await hasOwnRepo(junk), false);
  });

  it("is true for a worktree (a gitdir file into its repository)", async () => {
    const main = folder("wt-main");
    git(main, "init", "-q", "-b", "main");
    git(main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "first");
    const wt = path.join(projects, "wt-other");
    git(main, "worktree", "add", "-q", "-b", "other", wt);
    assert.equal(await hasOwnRepo(wt), true);
  });
});

describe("ceilingEnv", () => {
  it("keeps git from finding the repository above the projects' folder", () => {
    const d = folder("ceiling");
    assert.throws(() =>
      execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: d, env: { ...process.env, ...ceilingEnv(projects) }, stdio: "pipe" }),
    );
  });
});
