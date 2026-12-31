// The files an @ offers (T-983): git's list or a bounded walk, no secrets, kept briefly, per project or all of them.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { PathError } from "@/lib/files/guard";

import { checkMentions, clearMentionCache, entriesOf, listingOf, mentionRoots, MENTION_LIMITS, readyWithin, searchMentions, walkFiles } from "./files";

let base: string, projects: string;
const saved = { ...process.env };
const w = async (p: string, text = "x") => {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, text);
};

before(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mentions-files-")));
  projects = path.join(base, "projects");
  process.env.ADMIN_FILES_ROOTS = base;
  process.env.PROJECTS_ROOT = projects;
  process.env.GENIE_LOCAL_ROOT = path.join(base, "checkout");
  // a repository: a tracked file, an untracked one, an ignored one, a secret, a nested folder
  const repo = path.join(projects, "withgit");
  await w(path.join(repo, "src/main.ts"));
  await w(path.join(repo, "notes.md"));
  await w(path.join(repo, ".gitignore"), "ignored.txt\nbuild/\n");
  await w(path.join(repo, "ignored.txt"));
  await w(path.join(repo, ".env"), "K=1");
  await w(path.join(repo, ".env.example"), "K=");
  await w(path.join(repo, "a space/file one.md"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["add", "src/main.ts", ".gitignore", ".env"], { cwd: repo });
  // no repository: a walk
  const plain = path.join(projects, "plain");
  await w(path.join(plain, "index.html"));
  await w(path.join(plain, "node_modules/x/index.js"));
  await w(path.join(plain, ".next-dev/cache.js"));
  await w(path.join(plain, "dist/out.js"));
  await w(path.join(plain, "__pycache__/m.pyc"));
  await w(path.join(plain, ".git/config"));
  await w(path.join(plain, ".ssh/id_rsa"));
  await w(path.join(plain, "app/server.py"));
  await w(path.join(plain, "app/.env.local"));
  await w(path.join(plain, "app/creds/secrets.json"));
  // spiridush-local's own checkout, with a projects/ folder that is not offered as its own
  await w(path.join(base, "checkout/admin/page.ts"));
  await w(path.join(base, "checkout/projects/dup/x.ts"));
  // an old clone under projects/ named like the checkout, with other files
  await w(path.join(projects, "spiridush-local/admin/stale.ts"));
  await w(path.join(projects, "spiridush-local/OLD.md"));
  // and one under the checkout's older name, which is an alias of it
  await w(path.join(projects, "genie-local/admin/stale.ts"));
  await w(path.join(projects, "genie-local/OLD.md"));
  await fs.symlink(path.join(base, "checkout"), path.join(projects, "plain/link"));
});
after(async () => {
  for (const k of ["ADMIN_FILES_ROOTS", "PROJECTS_ROOT", "GENIE_LOCAL_ROOT"]) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  await fs.rm(base, { recursive: true, force: true });
});

describe("entriesOf", () => {
  it("keeps files and their folders, never a secret or an unwritable name", () => {
    const r = entriesOf(["a/b.ts", "a/.env", ".env.example", "k.pem", 'q"x', "a/c/d.md"]);
    assert.deepEqual(r.entries.filter((e) => !e.endsWith("/")), ["a/b.ts", ".env.example", "a/c/d.md"]);
    assert.deepEqual(r.entries.filter((e) => e.endsWith("/")), ["a/", "a/c/"]);
    assert.equal(r.truncated, false);
  });
  it("stops at the cap and says so", () => {
    const r = entriesOf(Array.from({ length: 20 }, (_, i) => `f${i}.ts`), 5);
    assert.equal(r.entries.length, 5);
    assert.equal(r.truncated, true);
  });
});

describe("listing a folder", () => {
  it("uses git where the folder is a repository: tracked and untracked, not ignored", async () => {
    clearMentionCache();
    const l = await listingOf(path.join(projects, "withgit"));
    assert.ok(l.entries.includes("src/main.ts") && l.entries.includes("notes.md") && l.entries.includes("a space/file one.md"));
    assert.ok(l.entries.includes("src/") && l.entries.includes("a space/"));
    assert.ok(!l.entries.includes("ignored.txt"), "gitignored");
    assert.ok(!l.entries.includes(".env"), "a tracked secret is still never offered");
    assert.ok(l.entries.includes(".env.example"));
  });
  it("walks a folder with no repository, skipping the build folders, links and secrets", async () => {
    const { files } = await walkFiles(path.join(projects, "plain"));
    assert.deepEqual(files.sort(), ["app/.env.local", "app/server.py", "index.html"].sort().concat(["app/creds/secrets.json"]).sort());
    clearMentionCache();
    const l = await listingOf(path.join(projects, "plain"));
    assert.deepEqual(l.entries.filter((e) => !e.endsWith("/")).sort(), ["app/server.py", "index.html"]);
    assert.ok(!l.entries.some((e) => /node_modules|\.next|dist|__pycache__|\.git|\.ssh|link/.test(e)));
  });
  it("a folder inside someone else's repository is walked, not read through the parent", async () => {
    const inner = path.join(projects, "withgit/src");
    clearMentionCache();
    assert.deepEqual((await listingOf(inner)).entries, ["main.ts"]);
  });
  it("a walk stops at its cap and its time", async () => {
    const r = await walkFiles(path.join(projects, "withgit"), { cap: 2 });
    assert.equal(r.files.length, 2);
    assert.equal(r.truncated, true);
    assert.equal((await walkFiles(path.join(projects, "withgit"), { ms: -1 })).truncated, true);
  });
  it("is kept: the same answer for the next ask, until it is cleared", async () => {
    clearMentionCache();
    const dir = path.join(projects, "withgit");
    const a = await listingOf(dir);
    await w(path.join(dir, "later.md"));
    assert.equal((await listingOf(dir)).at, a.at);
    assert.ok(!(await listingOf(dir)).entries.includes("later.md"));
    clearMentionCache();
    assert.ok((await listingOf(dir)).entries.includes("later.md"));
  });
});

describe("what an @ offers", () => {
  it("a project's paths as they are", async () => {
    clearMentionCache();
    const r = await searchMentions("withgit", "main");
    assert.equal(r.scope, "project");
    assert.deepEqual(r.items[0], { path: "src/main.ts", dir: false });
  });
  it("no project: every project's, named first, and spiridush-local's own without its projects/", async () => {
    clearMentionCache();
    const r = await searchMentions(null, "page");
    assert.equal(r.scope, "all");
    assert.deepEqual(r.items.map((i) => i.path), ["spiridush-local/admin/page.ts"]);
    assert.ok((await searchMentions(null, "main")).items.some((i) => i.path === "withgit/src/main.ts"));
    assert.equal((await searchMentions(null, "dup")).items.some((i) => i.path.includes("projects/dup")), false);
  });
  it("typing a project's name and a slash narrows to it", async () => {
    const r = await searchMentions(null, "plain/");
    assert.ok(r.items.length > 0 && r.items.every((i) => i.path.startsWith("plain/")));
    assert.deepEqual((await searchMentions(null, "")).items.map((i) => i.path), ["spiridush-local/", "plain/", "withgit/"].sort((a, b) => a.localeCompare(b)));
  });
  it("never lists a secret, whatever is typed", async () => {
    for (const q of [".env", "env", "secret", "id_rsa", "ssh", "creds"]) {
      for (const scope of [null, "withgit", "plain"]) {
        const items = (await searchMentions(scope, q)).items;
        assert.ok(!items.some((i) => /(^|\/)\.env($|\.local)|secret|id_rsa|\.ssh/i.test(i.path)), `${scope} ${q}`);
      }
    }
  });
  it("answers at most 50", async () => {
    const dir = path.join(projects, "many");
    for (let i = 0; i < 80; i++) await w(path.join(dir, `file${i}.ts`));
    clearMentionCache();
    assert.equal((await searchMentions("many", "file")).items.length, 50);
  });
  it("a project that is not there, or a bad name, is refused", async () => {
    await assert.rejects(() => mentionRoots("nope"), (e: PathError) => e.status === 404);
    await assert.rejects(() => mentionRoots("../x"), (e: PathError) => e.status === 400);
    await assert.rejects(() => mentionRoots(".hidden"), PathError);
  });
});

describe("the checkout's name and a stale clone of it under projects/", () => {
  it("lists and finds the checkout, never the clone, in General and as a project", async () => {
    clearMentionCache();
    const roots = await mentionRoots(null);
    assert.equal(roots.filter((r) => r.name === "spiridush-local").length, 1);
    assert.equal(roots.find((r) => r.name === "spiridush-local")?.dir, path.join(base, "checkout"));
    const all = (await searchMentions(null, "spiridush-local/")).items.map((i) => i.path);
    assert.ok(all.includes("spiridush-local/admin/page.ts"));
    assert.ok(!all.some((p) => /stale|OLD/.test(p)));
    const own = (await searchMentions("spiridush-local", "")).items.map((i) => i.path);
    assert.ok(own.includes("admin/") && !own.includes("OLD.md"));
    assert.ok(!(await searchMentions("spiridush-local", "stale")).items.some((i) => i.path.includes("stale")));
    const c = await checkMentions(["spiridush-local/admin/page.ts", "spiridush-local/OLD.md", "admin/page.ts", "OLD.md"], "spiridush-local");
    assert.equal(c["spiridush-local/admin/page.ts"]?.abs, path.join(base, "checkout/admin/page.ts"));
    assert.equal(c["admin/page.ts"]?.abs, path.join(base, "checkout/admin/page.ts"));
    assert.equal(c["spiridush-local/OLD.md"], null);
    assert.equal(c["OLD.md"], null);
  });
  it("genie-local, its old name, still finds the checkout (older messages), never the clone under that name", async () => {
    clearMentionCache();
    assert.equal((await mentionRoots(null)).some((r) => r.name === "genie-local"), false, "not listed twice, nor as a project");
    assert.equal((await mentionRoots("genie-local"))[0].dir, path.join(base, "checkout"));
    const own = (await searchMentions("genie-local", "")).items.map((i) => i.path);
    assert.ok(own.includes("admin/") && !own.includes("OLD.md"));
    const c = await checkMentions(["genie-local/admin/page.ts", "genie-local/OLD.md", "admin/page.ts"], "genie-local");
    assert.equal(c["genie-local/admin/page.ts"]?.abs, path.join(base, "checkout/admin/page.ts"));
    assert.equal(c["genie-local/OLD.md"], null);
    assert.equal(c["admin/page.ts"]?.abs, path.join(base, "checkout/admin/page.ts"));
  });
  it("follows GENIE_LOCAL_NAME", async () => {
    process.env.GENIE_LOCAL_NAME = "genie-local";
    try {
      clearMentionCache();
      const names = (await mentionRoots(null)).map((r) => r.name);
      assert.ok(names.includes("genie-local") && names.includes("spiridush-local"), names.join());
      assert.equal((await mentionRoots(null)).find((r) => r.name === "genie-local")?.dir, path.join(base, "checkout"));
      // (the name it set is the checkout's; the default name's folder is an ordinary project then)
      assert.equal((await mentionRoots(null)).find((r) => r.name === "spiridush-local")?.dir, path.join(projects, "spiridush-local"));
    } finally {
      delete process.env.GENIE_LOCAL_NAME;
      clearMentionCache();
    }
  });
});

describe("General reads every project at once within one budget", () => {
  it("readyWithin returns what is settled and leaves the rest running", async () => {
    let late = false;
    const slow = new Promise<number>((r) => setTimeout(() => { late = true; r(2); }, 80));
    const t = Date.now();
    const out = await readyWithin([Promise.resolve(1), slow, Promise.reject(new Error("x"))], 20);
    assert.deepEqual(out, [1, undefined, undefined]);
    assert.ok(Date.now() - t < 70 && !late);
    assert.equal(await slow, 2);
  });
  it("is marked truncated when a project is not ready in time, and the next ask has it", async () => {
    clearMentionCache();
    const saved = MENTION_LIMITS.overallMs;
    (MENTION_LIMITS as { overallMs: number }).overallMs = 0;
    try {
      const first = await searchMentions(null, "main");
      assert.equal(first.truncated, true);
    } finally {
      (MENTION_LIMITS as { overallMs: number }).overallMs = saved;
    }
    await new Promise((r) => setTimeout(r, 400));
    const second = await searchMentions(null, "main");
    assert.ok(second.items.some((i) => i.path === "withgit/src/main.ts"));
  });
});

describe("checkMentions", () => {
  it("says which mentioned paths are there, with where, and never a secret or an escape", async () => {
    const r = await checkMentions(["src/main.ts", "withgit/notes.md", "nope.ts", ".env", "../x", "withgit/src/"], "withgit");
    assert.equal(r["src/main.ts"]?.kind, "file");
    assert.equal(r["src/main.ts"]?.abs, path.join(projects, "withgit/src/main.ts"));
    assert.equal(r["withgit/notes.md"]?.kind, "file");
    assert.equal(r["withgit/src/"]?.kind, "dir");
    assert.equal(r["nope.ts"], null);
    assert.equal(r[".env"], null);
    assert.equal(r["../x"], null);
  });
  it("checks at most 50", async () => {
    const r = await checkMentions(Array.from({ length: 80 }, (_, i) => `f${i}`), null);
    assert.equal(Object.keys(r).length, 50);
  });
  it("sees only what the explorer's roots allow", async () => {
    process.env.ADMIN_FILES_ROOTS = path.join(base, "elsewhere");
    try {
      assert.equal((await checkMentions(["withgit/notes.md"], null))["withgit/notes.md"], null);
      await assert.rejects(() => mentionRoots("withgit"), (e: PathError) => e.status === 403);
    } finally {
      process.env.ADMIN_FILES_ROOTS = base;
    }
  });
});
