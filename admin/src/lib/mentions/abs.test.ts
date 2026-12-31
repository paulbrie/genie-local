// @-mentions of any file of the server (T-983): `/…` and `~/…` paths: resolving, listing one folder, from a project's thread.
import { strict as assert } from "node:assert";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { absHasSecret, cleanAbs, isAbsMention, resolveAbsMention } from "./abs.mjs";
import { resolveMention } from "./core.mjs";
import { checkMentions, clearMentionCache, listAbsFolder, searchMentions } from "./files";

let base: string, home: string, outside: string;
const saved = { ...process.env };
const w = async (p: string, text = "x") => {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, text);
};
const paths = (r: { items: { path: string }[] }) => r.items.map((i) => i.path);

before(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mentions-abs-")));
  outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mentions-out-")));
  home = path.join(base, "root/home");
  const srv = path.join(base, "root/etc");
  for (const f of ["hosts", "hostname", "nginx/nginx.conf", "nginx/.env", "nginx/ssl.key", "ssl/server.pem", "ssh/known", "ghost.txt", ".hidden", "shadow", "gshadow-", "sec-secret-x/a.txt", ".ssh/config"]) await w(path.join(srv, f));
  for (const f of ["notes.md", "docs/readme.md", ".env.local", ".ssh/id_rsa", ".bashrc", "my file.txt"]) await w(path.join(home, f));
  for (const f of [".claude/settings.json", ".claude.json", ".claude.json.backup.1"]) await w(path.join(home, f));
  await w(path.join(base, "root/projects/alpha/.claude/skills/s.md"));
  await fs.symlink(path.join(home, ".claude"), path.join(srv, "claude-link"));
  for (let i = 0; i < 70; i++) await w(path.join(base, "root/many", `item${i}.txt`));
  await w(path.join(outside, "leak.txt"));
  await w(path.join(outside, ".env"));
  await fs.symlink(outside, path.join(srv, "out-link"));
  await fs.symlink(path.join(outside, "leak.txt"), path.join(srv, "leak-link"));
  await fs.symlink(path.join(srv, "hosts"), path.join(srv, "hosts-link"));
  await fs.symlink(path.join(srv, "nginx"), path.join(srv, "nginx-link"));
  await fs.symlink(path.join(home, ".env.local"), path.join(srv, "env-link"));
  await fs.mkdir(path.join(base, "root/noperm"));
  await w(path.join(base, "root/noperm/f"));
  await fs.chmod(path.join(base, "root/noperm"), 0o000);
  // projects, for the thread's other projects
  for (const f of ["alpha/src/app.ts", "alpha/README.md", "beta/README.md", "beta/lib/util.ts"]) await w(path.join(base, "root/projects", f));
  await w(path.join(base, "root/checkout/admin/page.ts"));
  process.env.ADMIN_FILES_ROOTS = path.join(base, "root");
  process.env.PROJECTS_ROOT = path.join(base, "root/projects");
  process.env.GENIE_LOCAL_ROOT = path.join(base, "root/checkout");
  process.env.HOME = home;
  clearMentionCache();
});
after(async () => {
  await fs.chmod(path.join(base, "root/noperm"), 0o755).catch(() => {});
  for (const k of ["ADMIN_FILES_ROOTS", "PROJECTS_ROOT", "GENIE_LOCAL_ROOT", "HOME"]) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  await fs.rm(base, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

describe("the syntax of an absolute mention", () => {
  it("is a path that starts with / or ~/", () => {
    for (const p of ["/etc", "/", "~/", "~/x", "~"]) assert.equal(isAbsMention(p), true, p);
    for (const p of ["etc/x", "a/~/b", "./x", "", "~x"]) assert.equal(isAbsMention(p), false, p);
  });
  it("is cleaned: home expanded, never .., control or bidi characters", () => {
    assert.equal(cleanAbs("~/a/b"), path.join(home, "a/b"));
    assert.equal(cleanAbs("/x/y/"), "/x/y");
    for (const p of ["/a/../b", "~/../x", "/a/./b", "/a\u202eb", "/a\nb", '/a"b', "/a\0b", "x/y"]) assert.equal(cleanAbs(p), null, JSON.stringify(p));
  });
  it("sees a secret in any folder on the way", () => {
    for (const p of ["/h/.ssh/id", "/h/.env", "/a/secrets/b.txt", "/a/.git/config", "/x/.aws"]) assert.equal(absHasSecret(p), true, p);
    for (const p of ["/etc/hosts", "/h/.bashrc", "/h/.env.example", "/proj/.claude/skills/x/SKILL.md", "/proj/.claude"]) assert.equal(absHasSecret(p), false, p);
  });
});

describe("the HOME's .claude and Claude's login file", () => {
  it("only HOME's own .claude is secret; a project's .claude/ stays mentionable", async () => {
    assert.equal(absHasSecret(path.join(home, ".claude")), true);
    assert.equal(absHasSecret(path.join(home, ".claude/projects/x.jsonl")), true);
    assert.equal(absHasSecret(path.join(base, "root/projects/alpha/.claude/skills/s.md")), false);
    assert.equal(absHasSecret(path.join(home, "sub/.claude/x")), false);
    assert.equal(await resolveMention("~/.claude"), null);
    assert.equal(await resolveMention("~/.claude/settings.json"), null);
    assert.equal(await resolveMention("~/.claude.json"), null);
    assert.equal((await resolveMention(path.join(base, "root/projects/alpha/.claude/skills/s.md")))?.kind, "file");
  });
  it("is never listed, nor descended into, and a link into it is not offered", async () => {
    for (const q of ["~/.", "~/.c", "~/.claude", "~/.claude.j"]) {
      assert.ok(!paths(await searchMentions(null, q)).some((p) => p.startsWith("~/.claude")), q);
    }
    assert.deepEqual((await searchMentions(null, "~/.claude/")).items, []);
    assert.deepEqual((await searchMentions(null, `${home}/.claude/`)).items, []);
    assert.ok(paths(await searchMentions("alpha", `${path.join(base, "root/projects/alpha")}/.c`)).includes(`${path.join(base, "root/projects/alpha")}/.claude/`));
    assert.ok(paths(await searchMentions(null, `${path.join(base, "root/projects/alpha/.claude")}/`)).length > 0);
    assert.ok(!paths(await searchMentions(null, `${path.join(base, "root/etc")}/cl`)).includes(path.join(base, "root/etc/claude-link/")));
  });
  it("shadow files are not listed", async () => {
    const got = paths(await searchMentions(null, `${path.join(base, "root/etc")}/sh`));
    assert.ok(!got.some((p) => /shadow/.test(p)), String(got));
  });
});

describe("resolving an absolute mention", () => {
  const e = (p: string) => path.join(base, "root/etc", p);
  it("finds a file or a folder, by its path or ~", async () => {
    assert.deepEqual(await resolveMention(e("hosts")), { abs: e("hosts"), kind: "file", root: path.join(base, "root"), rel: "etc/hosts" });
    assert.equal((await resolveMention(e("nginx/")))?.kind, "dir");
    assert.equal((await resolveMention("~/docs/readme.md"))?.abs, path.join(home, "docs/readme.md"));
    assert.equal((await resolveMention("~/", { project: "x" }))?.kind, "dir");
    assert.equal((await resolveMention("~/my file.txt"))?.kind, "file");
  });
  it("is the same from a project's thread as anywhere", async () => {
    assert.equal((await resolveMention(e("hosts"), { project: "alpha" }))?.abs, e("hosts"));
  });
  it("is null for a missing path, a secret, one under a secret folder, a link out or a link to a secret", async () => {
    for (const p of [e("nope"), e("nginx/.env"), e("nginx/ssl.key"), "~/.env.local", "~/.ssh/id_rsa", "~/.ssh", e(".ssh/config"), e("sec-secret-x/a.txt"), e("out-link/leak.txt"), e("leak-link"), e("env-link"), e("../../x"), "~/../x"]) {
      assert.equal(await resolveMention(p), null, p);
    }
  });
  it("follows a link that stays inside the roots", async () => {
    assert.equal((await resolveMention(e("hosts-link")))?.kind, "file");
    assert.equal((await resolveMention(e("nginx-link/nginx.conf")))?.kind, "file");
    assert.equal(await resolveMention(e("nginx-link/.env")), null);
  });
  it("stays inside the explorer's roots (ADMIN_FILES_ROOTS)", async () => {
    assert.equal(await resolveAbsMention(path.join(outside, "leak.txt")), null);
    process.env.ADMIN_FILES_ROOTS = outside;
    try {
      assert.equal((await resolveAbsMention(path.join(outside, "leak.txt")))?.kind, "file");
      assert.equal(await resolveAbsMention(e("hosts")), null);
    } finally {
      process.env.ADMIN_FILES_ROOTS = path.join(base, "root");
    }
  });
  it("mention-check answers for them, from a thread with a project too", async () => {
    const r = await checkMentions([e("hosts"), "~/notes.md", e("nginx/.env"), "/nope/x"], "alpha");
    assert.equal(r[e("hosts")]?.kind, "file");
    assert.equal(r["~/notes.md"]?.abs, path.join(home, "notes.md"));
    assert.equal(r[e("nginx/.env")], null);
    assert.equal(r["/nope/x"], null);
  });
});

describe("listing one folder (@/etc/ng)", () => {
  const e = (p = "") => path.join(base, "root/etc", p);
  it("matches the last part against the folder's entries, ranked", async () => {
    const r = await searchMentions(null, `${e()}/ho`);
    assert.equal(r.scope, "path");
    assert.deepEqual(paths(r).slice(0, 2).sort(), [e("hostname"), e("hosts")].sort());
    assert.ok(paths(r).every((p) => p.startsWith(e() + "/")));
    assert.ok(paths(await searchMentions("alpha", `${e()}/ng`)).includes(e("nginx/")), "from a project's thread too");
  });
  it("lists a folder with a trailing slash, folders first and marked", async () => {
    const r = await searchMentions(null, `${e()}/`);
    assert.equal(r.items[0].dir, true);
    assert.ok(r.items.some((i) => i.path === e("hosts") && !i.dir));
    assert.ok(r.items.some((i) => i.path === e("nginx/") && i.dir));
    assert.equal(paths(r).includes(e(".hidden")), false, "hidden ones only when a dot is typed");
    assert.ok(paths(await searchMentions(null, `${e()}/.h`)).includes(e(".hidden")));
  });
  it("~/ is the HOME of the process", async () => {
    const r = await searchMentions(null, "~/");
    assert.deepEqual(paths(r).slice(0, 1), ["~/docs/"]);
    assert.ok(paths(r).includes("~/notes.md") && paths(r).includes("~/my file.txt"));
    assert.deepEqual(paths(await searchMentions(null, "~/docs/")), ["~/docs/readme.md"]);
  });
  it("never lists a secret, whatever is typed, and never descends into a secret folder", async () => {
    for (const q of [`${e()}/.`, `${e("nginx")}/`, `${e("nginx")}/e`, `${e("nginx")}/key`, `${e()}/sec`, `${e()}/ssl`, "~/.", "~/.e", "~/id", `${e()}/env`]) {
      const got = paths(await searchMentions(null, q));
      assert.ok(!got.some((p) => /\.env|\.key$|id_rsa|sec-secret|\.ssh|env-link/.test(p)), `${q}: ${got}`);
    }
    for (const q of [`${e(".ssh")}/`, "~/.ssh/", `${e("sec-secret-x")}/`]) assert.deepEqual((await searchMentions(null, q)).items, [], q);
    assert.ok(paths(await searchMentions(null, `${e("nginx")}/`)).includes(e("nginx/nginx.conf")));
  });
  it("offers a link only when it stays inside the roots and isn't a secret", async () => {
    const got = paths(await searchMentions(null, `${e()}/link`));
    assert.ok(got.includes(e("hosts-link")) && got.includes(e("nginx-link/")));
    assert.ok(!got.includes(e("leak-link")) && !got.includes(e("out-link/")));
    assert.ok(!paths(await searchMentions(null, `${e()}/out`)).includes(e("out-link/")));
    assert.deepEqual((await searchMentions(null, `${e("out-link")}/`)).items, []);
  });
  it("gives an empty list, not an error, for an unreadable, missing or non-folder path", async () => {
    for (const q of [`${path.join(base, "root/noperm")}/`, `${e()}/nope/`, `${e("hosts")}/`, "/nonexistent/dir/x", `${e()}/../x`, "~/../"]) {
      const r = await searchMentions(null, q);
      assert.deepEqual(r, { items: [], truncated: false, scope: "path" }, q);
    }
    assert.deepEqual(await listAbsFolder("~"), { items: [], truncated: false, scope: "path" });
  });
  it("shows at most 50 and says it was cut", async () => {
    const r = await searchMentions(null, `${path.join(base, "root/many")}/item`);
    assert.equal(r.items.length, 50);
    assert.equal(r.truncated, true);
    assert.equal((await searchMentions(null, `${e()}/ho`)).truncated, false);
  });
  it("is outside the roots: nothing", async () => {
    assert.deepEqual((await searchMentions(null, `${outside}/`)).items, []);
  });
  it("ranks what was mentioned lately first", async () => {
    const r = await searchMentions(null, `${e()}/`, [e("ghost.txt")]);
    assert.equal(r.items[0].path, e("ghost.txt"));
  });
});

describe("the other projects from a project's thread", () => {
  it("part=own is the project's alone; part=others is the rest, named first, the project left out", async () => {
    clearMentionCache();
    const own = await searchMentions("alpha", "readme");
    assert.deepEqual(paths(own), ["README.md"]);
    const others = await searchMentions("alpha", "readme", [], "others");
    assert.equal(others.scope, "others");
    assert.deepEqual(paths(others), ["beta/README.md"]);
    assert.ok(!paths(await searchMentions("alpha", "app", [], "others")).some((p) => p.startsWith("alpha/")));
  });
  it("includes the checkout, and typing <project>/ narrows to it", async () => {
    assert.ok(paths(await searchMentions("alpha", "page", [], "others")).includes("spiridush-local/admin/page.ts"));
    const alias = await searchMentions("alpha", "genie-local/", [], "others");
    assert.ok(alias.items.length > 0 && paths(alias).every((p) => p.startsWith("spiridush-local/")), "the old name narrows to the checkout");
    const n = await searchMentions("alpha", "beta/", [], "others");
    assert.ok(n.items.length > 0 && paths(n).every((p) => p.startsWith("beta/")));
    assert.deepEqual((await searchMentions("alpha", "", [], "others")).items, [], "nothing typed: the project's own only");
  });
  it("a prefixed path resolves from the thread, as in General", async () => {
    assert.equal((await resolveMention("beta/lib/util.ts", { project: "alpha" }))?.kind, "file");
    const r = (await checkMentions(["beta/lib/util.ts", "spiridush-local/admin/page.ts", "genie-local/admin/page.ts"], "alpha"));
    assert.equal(r["spiridush-local/admin/page.ts"]?.kind, "file");
    assert.equal(r["genie-local/admin/page.ts"]?.kind, "file");
  });
});
