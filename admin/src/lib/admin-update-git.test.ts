// The git half of the admin's update, against throwaway repositories: an origin, the box's checkout (with its
// uncommitted work) and a second clone that pushes. Nothing here touches /opt/project.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { adminLog, hasReleaseScript, pullFastForward, readRepo } from "./admin-update-git";

const ENV = {
  ...process.env,
  LC_ALL: "C",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};
// (the module's own git calls inherit these: an autostash is a commit, and needs a name)
Object.assign(process.env, { GIT_AUTHOR_NAME: ENV.GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL: ENV.GIT_AUTHOR_EMAIL, GIT_COMMITTER_NAME: ENV.GIT_COMMITTER_NAME, GIT_COMMITTER_EMAIL: ENV.GIT_COMMITTER_EMAIL });
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (file: string, text: string) => fs.mkdir(path.dirname(file), { recursive: true }).then(() => fs.writeFile(file, text));
const read = (file: string) => fs.readFile(file, "utf8");

let root = "";
let origin = "";
let box = "";
let dev = "";

/** A commit in the other clone, pushed, so origin is ahead of the box. */
async function push(files: Record<string, string>, message: string) {
  for (const [f, text] of Object.entries(files)) await write(path.join(dev, f), text);
  sh(dev, "add", "-A");
  sh(dev, "commit", "-qm", message);
  sh(dev, "push", "-q", "origin", "main");
  return sh(dev, "rev-parse", "HEAD");
}

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "admin-update-git-"));
});
after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  const run = await fs.mkdtemp(path.join(root, "run-"));
  origin = path.join(run, "origin.git");
  box = path.join(run, "box");
  dev = path.join(run, "dev");
  sh(run, "init", "-q", "--bare", "-b", "main", origin);
  sh(run, "clone", "-q", origin, dev);
  await write(path.join(dev, "admin/src/a.ts"), "one\ntwo\nthree\nfour\nfive\nsix\nseven\n");
  await write(path.join(dev, "admin/ops/admin-release.sh"), "#!/bin/sh\n");
  await write(path.join(dev, "tools/x.txt"), "x\n");
  sh(dev, "add", "-A");
  sh(dev, "commit", "-qm", "first");
  sh(dev, "push", "-q", "origin", "main");
  sh(run, "clone", "-q", origin, box);
});

describe("readRepo", () => {
  it("counts what origin has, what's local, and the uncommitted files under admin/", async () => {
    await push({ "admin/src/b.ts": "b\n" }, "to admin");
    await push({ "tools/x.txt": "y\n" }, "elsewhere");
    await write(path.join(box, "admin/src/a.ts"), "changed\n");
    await write(path.join(box, "admin/src/new/untracked.ts"), "u\n");
    await write(path.join(box, "tools/x.txt"), "outside admin/\n");
    const r = await readRepo(box);
    assert.equal(r.branch, "main");
    assert.equal(r.behind, 2);
    assert.equal(r.ahead, 0);
    assert.deepEqual(r.incoming, ["elsewhere", "to admin"]);
    assert.equal(r.dirtyAdmin, 2);
    assert.equal(r.dirtyAdminTracked, 1);
    assert.equal(r.origin, sh(dev, "rev-parse", "HEAD"));
    // only commits to admin/ are a deploy's
    assert.deepEqual(await adminLog(box, r.head, r.origin), ["to admin"]);
    assert.ok(await hasReleaseScript(box, r.origin));
    assert.ok(!(await hasReleaseScript(box, "0000000000000000000000000000000000000000")));
  });
});

describe("pullFastForward", () => {
  it("a dirty checkout, origin ahead elsewhere: a plain fast-forward, the edits left as they are", async () => {
    const target = await push({ "admin/src/b.ts": "b\n" }, "b");
    await write(path.join(box, "admin/src/a.ts"), "my edit\n");
    await write(path.join(box, "admin/src/mine.ts"), "untracked\n");
    sh(box, "fetch", "-q");
    const o = await pullFastForward(box, target);
    assert.deepEqual(o, { kind: "pulled", commits: 1, autostash: false });
    assert.equal(sh(box, "rev-parse", "HEAD"), target);
    assert.equal(await read(path.join(box, "admin/src/a.ts")), "my edit\n");
    assert.equal(await read(path.join(box, "admin/src/mine.ts")), "untracked\n");
    assert.equal(sh(box, "stash", "list"), "");
  });

  it("edits in a file the commits change, other lines: set aside for the moment and put back, merged", async () => {
    const target = await push({ "admin/src/a.ts": "ONE\ntwo\nthree\nfour\nfive\nsix\nseven\n" }, "line one");
    await write(path.join(box, "admin/src/a.ts"), "one\ntwo\nthree\nfour\nfive\nsix\nSEVEN (mine)\n");
    sh(box, "fetch", "-q");
    const o = await pullFastForward(box, target);
    assert.deepEqual(o, { kind: "pulled", commits: 1, autostash: true });
    assert.equal(await read(path.join(box, "admin/src/a.ts")), "ONE\ntwo\nthree\nfour\nfive\nsix\nSEVEN (mine)\n");
    assert.equal(sh(box, "stash", "list"), "");
  });

  it("colliding edits: pulled, nothing lost, the stash named, the markers where they collide", async () => {
    const target = await push({ "admin/src/a.ts": "one\ntwo\nTHREE (github)\nfour\nfive\nsix\nseven\n" }, "line three");
    const mine = "one\ntwo\nthree (mine)\nfour\nfive\nsix\nseven\n";
    await write(path.join(box, "admin/src/a.ts"), mine);
    await write(path.join(box, "tools/x.txt"), "another edit, no collision\n");
    sh(box, "fetch", "-q");
    const o = await pullFastForward(box, target);
    assert.equal(o.kind, "pulled-conflict");
    assert.ok(o.kind === "pulled-conflict");
    assert.equal(sh(box, "rev-parse", "HEAD"), target);
    assert.equal(o.stash.ref, "stash@{0}");
    assert.equal(o.stash.sha, sh(box, "rev-parse", "stash@{0}"));
    assert.deepEqual(o.conflicts, ["admin/src/a.ts"]);
    // the edits, whole, in the stash
    assert.equal(sh(box, "show", `${o.stash.sha}:admin/src/a.ts`) + "\n", mine);
    assert.equal(sh(box, "show", `${o.stash.sha}:tools/x.txt`), "another edit, no collision");
    assert.match(await read(path.join(box, "admin/src/a.ts")), /<<<<<<<[\s\S]*three \(mine\)[\s\S]*THREE \(github\)|<<<<<<<[\s\S]*THREE \(github\)[\s\S]*three \(mine\)/);
  });

  it("commits of its own: not a fast-forward, nothing changed", async () => {
    const target = await push({ "admin/src/b.ts": "b\n" }, "b");
    await write(path.join(box, "admin/src/c.ts"), "c\n");
    sh(box, "add", "-A");
    sh(box, "commit", "-qm", "local, never pushed");
    const head = sh(box, "rev-parse", "HEAD");
    await write(path.join(box, "admin/src/a.ts"), "dirty too\n");
    sh(box, "fetch", "-q");
    const r = await readRepo(box);
    assert.equal(r.ahead, 1);
    assert.equal(r.behind, 1);
    const o = await pullFastForward(box, target);
    assert.equal(o.kind, "refused");
    assert.equal(sh(box, "rev-parse", "HEAD"), head);
    assert.equal(await read(path.join(box, "admin/src/a.ts")), "dirty too\n");
    assert.equal(sh(box, "stash", "list"), "");
  });

  it("an untracked file where the commits put one: not pulled, the file kept", async () => {
    const target = await push({ "admin/src/new.ts": "github's\n" }, "new file");
    await write(path.join(box, "admin/src/new.ts"), "mine, untracked\n");
    sh(box, "fetch", "-q");
    const o = await pullFastForward(box, target);
    assert.equal(o.kind, "refused");
    assert.match(o.kind === "refused" ? o.reason : "", /untracked files here are in the commits' way/);
    assert.equal(await read(path.join(box, "admin/src/new.ts")), "mine, untracked\n");
  });

  it("a staged change in the way: its content is kept (put back unstaged)", async () => {
    const target = await push({ "admin/src/a.ts": "ONE\ntwo\nthree\nfour\nfive\nsix\nseven\n" }, "line one");
    await write(path.join(box, "admin/src/a.ts"), "one\ntwo\nthree\nfour\nfive\nsix\nseven (staged)\n");
    sh(box, "add", "admin/src/a.ts");
    sh(box, "fetch", "-q");
    const o = await pullFastForward(box, target);
    assert.deepEqual(o, { kind: "pulled", commits: 1, autostash: true });
    assert.equal(await read(path.join(box, "admin/src/a.ts")), "ONE\ntwo\nthree\nfour\nfive\nsix\nseven (staged)\n");
  });

  it("already there: nothing to do", async () => {
    assert.deepEqual(await pullFastForward(box, sh(box, "rev-parse", "HEAD")), { kind: "up-to-date" });
  });
});
