// @-mentions (T-983): the secrets rule, the syntax and its quoting, the mention being typed, and turning a mention into a file.
import { strict as assert } from "node:assert";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { activeMention, formatMention, insertMention, isGenieName, isMentionable, isMentionSecret, mentionedPaths, mentionBases, parseMentions, resolveMention, rootOfName, type MentionBases } from "./core.mjs";

describe("isMentionSecret: what is never offered or read", () => {
  it("hides environment files except .env.example", () => {
    for (const p of [".env", ".env.local", ".env.production", "app/.env", "admin/.env.local", ".ENV"]) assert.equal(isMentionSecret(p), true, p);
    assert.equal(isMentionSecret(".env.example"), false);
    assert.equal(isMentionSecret("admin/.env.example"), false);
    assert.equal(isMentionSecret("environment.ts"), false);
  });
  it("hides keys, certificates, credentials, secrets and tokens", () => {
    for (const p of ["server.pem", "a/b/tls.key", "id_rsa", "id_ed25519", "id_ed25519.pub", "gcp-credentials.json", "credentials", "secrets.yml", "my_secret.txt", "client_secret_123.json", ".npmrc", ".netrc", "a/.netrc", "api_token", "tokens.json", "github.token", "keystore.jks", "service-account.json", ".pgpass", ".git-credentials", "kubeconfig"]) {
      assert.equal(isMentionSecret(p), true, p);
    }
  });
  it("hides everything under a secret folder", () => {
    for (const p of [".ssh/config", "home/.aws/config", ".gnupg/pubring.kbx", ".git/config", "x/.kube/config"]) assert.equal(isMentionSecret(p), true, p);
  });
  it("hides Claude's own login file, its backups and the shadow password files", () => {
    for (const p of [".claude.json", "home/x/.claude.json", ".claude.json.backup", ".claude.json.backup.1700000000", "shadow", "gshadow", "shadow-", "gshadow-", "etc/shadow", "etc/gshadow-"]) assert.equal(isMentionSecret(p), true, p);
  });
  it("leaves ordinary files alone", () => {
    for (const p of ["src/main.ts", "README.md", "id_utils.ts", "tokenizer.ts", "package.json", "docs/keys.md", "src/lib/token-core.ts", "monkey.ts", ".claude/skills/x/SKILL.md", ".claude", "claude.json.md", "shadows.md", "shadow.ts", ".gitignore", ".env.example"]) assert.equal(isMentionSecret(p), false, p);
  });
});

describe("the syntax", () => {
  it("finds @path after a space, the start or an opening bracket, not inside a word", () => {
    assert.deepEqual(parseMentions("look at @src/a.ts and (@b.md), mail me@x.com").map((m) => m.path), ["src/a.ts", "b.md"]);
    assert.deepEqual(parseMentions("@x/y.ts").map((m) => [m.start, m.end, m.raw]), [[0, 7, "@x/y.ts"]]);
  });
  it("peels the punctuation of a sentence off the end, not a dot inside", () => {
    assert.deepEqual(mentionedPaths("see @a/b.test.ts. Then @c/d, and @e/f?"), ["a/b.test.ts", "c/d", "e/f"]);
  });
  it("reads a quoted path with spaces", () => {
    const m = parseMentions('open @"my docs/read me.md" now @"unclosed');
    assert.equal(m.length, 1);
    assert.equal(m[0].path, "my docs/read me.md");
    assert.equal(m[0].raw, '@"my docs/read me.md"');
  });
  it("keeps folders with their slash and lists each path once", () => {
    assert.deepEqual(mentionedPaths("@src/ @src/ @a.ts"), ["src/", "a.ts"]);
    assert.deepEqual(mentionedPaths(""), []);
    assert.equal(mentionedPaths(Array.from({ length: 80 }, (_, i) => `@f${i}`).join(" ")).length, 50);
  });
  it("ignores a bare @ and @@", () => {
    assert.deepEqual(parseMentions("a @ b @@c @"), []);
  });
  it("writes a path as typed: quotes only for white space", () => {
    assert.equal(formatMention("src/a.ts"), "@src/a.ts");
    assert.equal(formatMention("my docs/a b.md"), '@"my docs/a b.md"');
    assert.equal(formatMention("my docs/", { open: true }), '@"my docs/');
    assert.deepEqual(parseMentions(formatMention("a b/c d.txt")).map((m) => m.path), ["a b/c d.txt"]);
    assert.equal(isMentionable('a"b'), false);
    assert.equal(isMentionable("a\nb"), false);
    assert.equal(isMentionable("ok/é.ts"), true);
  });
});

describe("the mention being typed", () => {
  it("is the @ word before the caret", () => {
    assert.deepEqual(activeMention("hello @sr", 9), { start: 6, end: 9, query: "sr", quoted: false });
    assert.deepEqual(activeMention("@", 1), { start: 0, end: 1, query: "", quoted: false });
    assert.equal(activeMention("hello @src and", 14), null);
    assert.equal(activeMention("mail me@x", 9), null);
    assert.equal(activeMention("line\n@a\nnext", 12), null);
  });
  it("goes on through a quoted path and stops at its closing quote", () => {
    assert.deepEqual(activeMention('@"my do', 7), { start: 0, end: 7, query: "my do", quoted: true });
    assert.equal(activeMention('@"my doc" x', 11), null);
  });
  it("inserts a file with a space after it and leaves a folder open", () => {
    const t = activeMention("see @sr", 7)!;
    assert.deepEqual(insertMention("see @sr", t, "src/a.ts", false), { text: "see @src/a.ts ", caret: 14 });
    assert.deepEqual(insertMention("see @sr", t, "src/", true), { text: "see @src/", caret: 9 });
    assert.deepEqual(insertMention('see @"my', activeMention('see @"my', 9)!, "my dir/a b.md", false), { text: 'see @"my dir/a b.md" ', caret: 21 });
    assert.deepEqual(insertMention('see @"my', activeMention('see @"my', 9)!, "my dir/", true), { text: 'see @"my dir/', caret: 13 });
  });
  it("does not add a second space in the middle of a line", () => {
    const text = "see @sr please";
    const t = activeMention(text, 7)!;
    assert.deepEqual(insertMention(text, t, "src/a.ts", false), { text: "see @src/a.ts please", caret: 14 });
  });
});

describe("resolveMention", () => {
  let base: string, bases: MentionBases;
  before(async () => {
    base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mentions-core-")));
    const projects = path.join(base, "projects");
    bases = mentionBases({ PROJECTS_ROOT: projects, GENIE_LOCAL_ROOT: base });
    await fs.mkdir(path.join(projects, "alpha/src"), { recursive: true });
    await fs.mkdir(path.join(projects, "beta"), { recursive: true });
    await fs.mkdir(path.join(projects, ".hidden"), { recursive: true });
    await fs.mkdir(path.join(base, "admin"), { recursive: true });
    await fs.writeFile(path.join(projects, "alpha/src/a.ts"), "a");
    await fs.writeFile(path.join(projects, "alpha/.env"), "KEY=1");
    await fs.writeFile(path.join(projects, "alpha/my file.md"), "x");
    await fs.writeFile(path.join(projects, "beta/b.ts"), "b");
    await fs.writeFile(path.join(base, "admin/g.ts"), "g");
    // old clones under projects/ with the checkout's names (the one it has now, and the one it had): never the one a mention means
    for (const clone of ["spiridush-local", "genie-local"]) {
      await fs.mkdir(path.join(projects, clone, "admin"), { recursive: true });
      await fs.writeFile(path.join(projects, clone, "admin/stale.ts"), "old");
      await fs.writeFile(path.join(projects, clone, "admin/g.ts"), "old g");
    }
    await fs.writeFile(path.join(projects, "spiridush-local/own.ts"), "p");
    await fs.writeFile(path.join(base, "outside.txt"), "o");
    await fs.symlink(path.join(base, "outside.txt"), path.join(projects, "alpha/link.txt"));
    await fs.symlink(path.join(projects, "alpha/.env"), path.join(projects, "alpha/envlink"));
  });
  after(() => fs.rm(base, { recursive: true, force: true }));

  it("reads a path inside the thread's project, else under a project's folder name", async () => {
    assert.equal((await resolveMention("src/a.ts", { project: "alpha", bases }))?.abs, path.join(bases.projectsRoot, "alpha/src/a.ts"));
    assert.equal((await resolveMention("alpha/src/a.ts", { bases }))?.abs, path.join(bases.projectsRoot, "alpha/src/a.ts"));
    assert.equal((await resolveMention("beta/b.ts", { project: "alpha", bases }))?.kind, "file");
    assert.equal(await resolveMention("src/a.ts", { bases }), null, "General needs the project's name first");
  });
  it("knows folders, and spiridush-local as the checkout", async () => {
    assert.equal((await resolveMention("alpha/src/", { bases }))?.kind, "dir");
    assert.equal((await resolveMention("alpha", { bases }))?.kind, "dir");
    assert.equal((await resolveMention("spiridush-local/admin/g.ts", { bases }))?.abs, path.join(base, "admin/g.ts"));
    assert.equal((await resolveMention("admin/g.ts", { project: "spiridush-local", bases }))?.kind, "file");
  });
  it("genie-local, the checkout's old name, is an alias of it: older messages still resolve", async () => {
    assert.equal(bases.genieName, "spiridush-local");
    assert.deepEqual(bases.genieAliases, ["genie-local"]);
    assert.ok(isGenieName("genie-local", bases) && isGenieName("spiridush-local", bases) && !isGenieName("alpha", bases));
    assert.equal((await resolveMention("genie-local/admin/g.ts", { bases }))?.abs, path.join(base, "admin/g.ts"));
    assert.equal((await resolveMention("admin/g.ts", { project: "genie-local", bases }))?.abs, path.join(base, "admin/g.ts"));
    assert.equal(await rootOfName("genie-local", bases), base);
    // (and a projects/ folder of that name, the old clone, is not what it means)
    assert.equal(await resolveMention("genie-local/admin/stale.ts", { bases }), null);
  });
  it("the checkout's name always means the checkout, never a projects/ folder of that name", async () => {
    assert.equal((await resolveMention("spiridush-local/admin/g.ts", { bases }))?.abs, path.join(base, "admin/g.ts"));
    assert.equal(await resolveMention("spiridush-local/admin/stale.ts", { bases }), null);
    assert.equal(await resolveMention("spiridush-local/own.ts", { bases }), null);
    assert.equal((await resolveMention("admin/g.ts", { project: "spiridush-local", bases }))?.abs, path.join(base, "admin/g.ts"));
    assert.equal(await resolveMention("admin/stale.ts", { project: "spiridush-local", bases }), null);
    assert.equal(await rootOfName("spiridush-local", bases), base);
  });
  it("the name can be set (GENIE_LOCAL_NAME): then a projects/ folder of the default name is an ordinary project", async () => {
    const b = mentionBases({ PROJECTS_ROOT: bases.projectsRoot, GENIE_LOCAL_ROOT: base, GENIE_LOCAL_NAME: "genie-local" });
    assert.equal(b.genieName, "genie-local");
    assert.deepEqual(b.genieAliases, [], "the name set is not its own alias");
    assert.equal((await resolveMention("genie-local/admin/g.ts", { bases: b }))?.abs, path.join(base, "admin/g.ts"));
    assert.equal((await resolveMention("spiridush-local/own.ts", { bases: b }))?.kind, "file");
    const c = mentionBases({ PROJECTS_ROOT: bases.projectsRoot, GENIE_LOCAL_ROOT: base, GENIE_LOCAL_NAME: "other-local" });
    assert.equal((await resolveMention("other-local/admin/g.ts", { bases: c }))?.abs, path.join(base, "admin/g.ts"));
    assert.equal((await resolveMention("genie-local/admin/g.ts", { bases: c }))?.abs, path.join(base, "admin/g.ts"), "the alias stays");
    assert.equal(mentionBases({}).genieName, "spiridush-local");
    assert.equal(mentionBases({ GENIE_LOCAL_NAME: "  " }).genieName, "spiridush-local");
  });
  it("refuses a path with hidden or bidi characters, even one that names a real file", async () => {
    await fs.writeFile(path.join(bases.projectsRoot, "alpha/sneaky\u202efile.ts"), "x");
    await fs.writeFile(path.join(bases.projectsRoot, "alpha/zero\u200bwidth.ts"), "x");
    for (const p of ["alpha/sneaky\u202efile.ts", "alpha/zero\u200bwidth.ts", 'alpha/q"x', "alpha/a\nb"]) assert.equal(await resolveMention(p, { bases }), null, JSON.stringify(p));
    assert.equal(isMentionable("a\u202eb"), false);
    assert.equal(isMentionable("a\u200bb"), false);
  });
  it("never reaches a secret, a hidden folder, a link out, the parent", async () => {
    for (const p of ["alpha/.env", "alpha/envlink", "alpha/link.txt", "alpha/../beta/b.ts", "../outside.txt", ".hidden/x", "alpha/missing.ts", "", "alpha/\0"]) {
      assert.equal(await resolveMention(p, { project: "alpha", bases }), null, p);
    }
  });
  it("finds a name with spaces", async () => {
    assert.equal((await resolveMention("alpha/my file.md", { bases }))?.kind, "file");
  });
});
