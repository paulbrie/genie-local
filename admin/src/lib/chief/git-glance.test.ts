// The project panel's git (git-glance.ts) on throwaway repositories in a temporary folder: the branch, ahead and behind
// its origin by local refs, uncommitted changes (a rename counted once), the last commits, the server's own repository
// shown for a clone of it, a project with none, a repository with no commit; the cache that never waits long.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { gitCache, parseCommits, projectGit, readGlance, remoteKey, statusCount } from "./git-glance";
import type { PanelGit } from "./panel-core";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
let root = "";
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { env: ENV, encoding: "utf8" });
const commit = (dir: string, file: string, msg: string) => {
  writeFileSync(path.join(dir, file), `${msg}\n`);
  git(dir, "add", file);
  git(dir, "commit", "-q", "-m", msg);
};

describe("the project panel's git", () => {
  let origin = "";
  let admin = "";
  let clone = "";
  let other = "";

  before(() => {
    root = mkdtempSync(path.join(tmpdir(), "chief-git-"));
    origin = path.join(root, "origin.git");
    admin = path.join(root, "admin");
    clone = path.join(root, "projects", "genie-local");
    other = path.join(root, "projects", "armata");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env: ENV });
    execFileSync("git", ["init", "-q", "-b", "main", admin], { env: ENV });
    git(admin, "remote", "add", "origin", origin);
    commit(admin, "a.txt", "admin: first");
    commit(admin, "b.txt", "admin: second");
    git(admin, "push", "-q", "origin", "main");
    // a clone of the same origin (as projects/genie-local is of /opt/project), left behind
    execFileSync("git", ["clone", "-q", origin, clone], { env: ENV });
    // the admin's checkout moves on: two commits not pushed, one pushed after the clone was fetched
    commit(admin, "c.txt", "admin: third\n\nwith a body");
    git(admin, "push", "-q", "origin", "main");
    commit(admin, "d.txt", "admin: fourth, not pushed");
    commit(admin, "e.txt", "admin: fifth, not pushed");
    git(admin, "fetch", "-q", "origin");
    // uncommitted: a change, a new file, a rename (staged)
    writeFileSync(path.join(admin, "a.txt"), "changed\n");
    writeFileSync(path.join(admin, "new.txt"), "new\n");
    renameSync(path.join(admin, "b.txt"), path.join(admin, "b2.txt"));
    git(admin, "add", "-A", "b.txt", "b2.txt");
    // a repository of its own, another origin, with nothing pushed
    execFileSync("git", ["init", "-q", "-b", "main", other], { env: ENV });
    git(other, "remote", "add", "origin", "git@github.com:someone/armata.git");
    commit(other, "x.txt", "armata: one");
  });

  after(() => rmSync(root, { recursive: true, force: true }));

  it("a checkout's branch, its standing against origin by local refs, its changes and last commits", async () => {
    const g = await readGlance(admin);
    assert.equal(g.branch, "main");
    assert.deepEqual(g.sync, { origin: true, onOrigin: true, ahead: 2, behind: 0 });
    assert.equal(g.changes, 3, "a change, a new file, a rename counted once");
    assert.deepEqual(
      g.commits.map((c) => c.subject),
      ["admin: fifth, not pushed", "admin: fourth, not pushed", "admin: third", "admin: second", "admin: first"],
    );
    assert.match(g.commits[0].sha, /^[0-9a-f]{7,}$/);
    assert.ok(!Number.isNaN(Date.parse(g.commits[0].at)));
  });

  it("behind its origin once origin moved (nothing fetched by the panel: the clone's own refs)", async () => {
    git(clone, "fetch", "-q", "origin");
    const g = await readGlance(clone);
    assert.deepEqual(g.sync, { origin: true, onOrigin: true, ahead: 0, behind: 1 });
    assert.equal(g.changes, 0);
  });

  it("a branch not on origin: its commits to push", async () => {
    const g = await readGlance(other);
    assert.deepEqual(g.sync, { origin: true, onOrigin: false, ahead: 1, behind: 0 });
  });

  it("a clone of the server's own repository shows that repository, named so; another repository its own", async () => {
    const own = (await projectGit([{ app: "", path: clone }], { adminRepo: admin })) as Extract<PanelGit, { state: "ok" }>;
    assert.equal(own.state, "ok");
    assert.equal(own.own, true);
    assert.equal(own.dir, admin);
    assert.equal(own.cloneDir, clone);
    assert.equal(own.commits[0].subject, "admin: fifth, not pushed");
    const mine = (await projectGit([{ app: "", path: other }], { adminRepo: admin })) as Extract<PanelGit, { state: "ok" }>;
    assert.deepEqual([mine.own, mine.dir, mine.cloneDir], [false, other, null]);
    const self = (await projectGit([{ app: "", path: admin }], { adminRepo: admin })) as Extract<PanelGit, { state: "ok" }>;
    assert.equal(self.own, false, "the server's own folder is never 'a clone of itself'");
  });

  it("several repositories: the first read, the others named; none at all; one with no commit", async () => {
    const two = (await projectGit([
      { app: "server", path: other },
      { app: "web", path: clone },
    ])) as Extract<PanelGit, { state: "ok" }>;
    assert.deepEqual([two.app, two.others], ["server", ["web"]]);
    assert.deepEqual(await projectGit([]), { state: "none" });
    const empty = path.join(root, "projects", "empty");
    execFileSync("git", ["init", "-q", "-b", "main", empty], { env: ENV });
    const e = (await projectGit([{ app: "", path: empty }])) as Extract<PanelGit, { state: "ok" }>;
    assert.deepEqual([e.state, e.branch, e.commits, e.changes], ["ok", "main", [], 0]);
    const gone = await projectGit([{ app: "", path: path.join(root, "nowhere") }]);
    assert.equal(gone.state, "failed");
  });

  it("writes nothing: its status doesn't refresh the index (no lock an agent's commit could meet)", async () => {
    const index = path.join(admin, ".git", "index");
    // (a tracked file touched: a plain `git status` would rewrite the index to note its new stat)
    utimesSync(path.join(admin, "c.txt"), new Date(), new Date(Date.now() + 5_000));
    const before = statSync(index).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    await readGlance(admin);
    assert.equal(statSync(index).mtimeMs, before);
  });
});

describe("the project panel's git, its pieces", () => {
  it("a remote compared without its user, token, scheme, .git or case", () => {
    assert.equal(remoteKey("https://github.com/paulbrie/genie-local.git"), "github.com/paulbrie/genie-local");
    assert.equal(remoteKey("https://x-access-token:SECRET@github.com/PaulBrie/genie-local"), "github.com/paulbrie/genie-local");
    assert.equal(remoteKey("git@github.com:paulbrie/genie-local.git"), "github.com/paulbrie/genie-local");
    assert.equal(remoteKey("ssh://git@github.com:22/paulbrie/genie-local.git/"), "github.com/paulbrie/genie-local");
    assert.notEqual(remoteKey("https://github.com/paulbrie/genie.git"), remoteKey("https://github.com/paulbrie/genie-local.git"));
    assert.equal(remoteKey(""), null);
    assert.equal(remoteKey(null), null);
  });

  it("status entries, a rename's old path not counted; log records", () => {
    assert.equal(statusCount(" M a.txt\0?? new.txt\0R  b2.txt\0b.txt\0"), 3);
    assert.equal(statusCount(""), 0);
    assert.deepEqual(parseCommits("abc1234\x1f2026-12-20T10:00:00Z\x1fone\x1e\ndef5678\x1f2026-12-19T10:00:00Z\x1ftwo\x1e"), [
      { sha: "abc1234", at: "2026-12-20T10:00:00Z", subject: "one" },
      { sha: "def5678", at: "2026-12-19T10:00:00Z", subject: "two" },
    ]);
  });

  it("kept a while; older, the kept one at once while one read runs; none kept, 'reading' rather than a wait", async () => {
    let t = 0;
    let reads = 0;
    let release: (v: PanelGit) => void = () => {};
    const cache = gitCache({ keepMs: 1000, waitMs: 20, now: () => t });
    const slow = () =>
      new Promise<PanelGit>((resolve) => {
        reads++;
        release = resolve;
      });
    assert.deepEqual(await cache("a", slow), { state: "reading" });
    assert.deepEqual(await cache("a", slow), { state: "reading" });
    assert.equal(reads, 1, "one read at a time per project");
    release({ state: "none" });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(await cache("a", slow), { state: "none" });
    t = 2000;
    assert.deepEqual(await cache("a", slow), { state: "none" }, "the kept one, at once, while a new read runs");
    assert.equal(reads, 2);
    release({ state: "failed", why: "x" });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(await cache("a", slow), { state: "failed", why: "x" });
    assert.deepEqual(await cache("b", async () => ({ state: "none" })), { state: "none" }, "a quick read is waited for");
    assert.deepEqual(await cache("c", async () => Promise.reject(new Error("boom"))), { state: "failed", why: "boom" });
  });
});
