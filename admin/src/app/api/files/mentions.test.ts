// The @-mention ops of /api/files (T-983): `mentions` (what an @ offers) and `mention-check` (which mentioned paths are
// there): admin session only like the rest of the route, inside the explorer's roots, no secret, capped.
import { strict as assert } from "node:assert";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";

import { clearMentionCache } from "@/lib/mentions/files";
import { isPeerApi, isPublicPath } from "@/lib/proxy-rules";
import { GET } from "./route";

let base: string, projects: string;
const saved = { ...process.env };
const get = (q: string) => GET(new NextRequest(`http://localhost/api/files?${q}`));
const enc = encodeURIComponent;
const w = async (p: string) => {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, "x");
};

before(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mentions-route-")));
  projects = path.join(base, "projects");
  for (const f of ["alpha/src/app.ts", "alpha/.env", "alpha/README.md", "beta/lib/util.ts", "beta/id_rsa"]) await w(path.join(projects, f));
  await w(path.join(base, "checkout/admin/page.ts"));
  process.env.ADMIN_FILES_ROOTS = base;
  process.env.PROJECTS_ROOT = projects;
  process.env.GENIE_LOCAL_ROOT = path.join(base, "checkout");
  clearMentionCache();
});
after(async () => {
  for (const k of ["ADMIN_FILES_ROOTS", "PROJECTS_ROOT", "GENIE_LOCAL_ROOT"]) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  await fs.rm(base, { recursive: true, force: true });
});

describe("/api/files?op=mentions", () => {
  it("is behind the admin session: not a public path, not a peer's API", () => {
    assert.equal(isPublicPath("/api/files", "GET"), false);
    assert.equal(isPeerApi("/api/files"), false);
  });
  it("lists a project's files and folders, ranked", async () => {
    const r = await get(`op=mentions&project=alpha&q=app`);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.scope, "project");
    assert.deepEqual(j.items[0], { path: "src/app.ts", dir: false });
    assert.ok(j.items.every((i: { path: string }) => !i.path.includes("alpha/")));
  });
  it("lists every project's with the folder name first when none is named", async () => {
    const j = await (await get(`op=mentions&q=util`)).json();
    assert.equal(j.scope, "all");
    assert.equal(j.items[0].path, "beta/lib/util.ts");
    assert.ok((await (await get(`op=mentions&q=page`)).json()).items.some((i: { path: string }) => i.path === "spiridush-local/admin/page.ts"));
  });
  it("never lists a secret file", async () => {
    for (const q of ["env", "id_rsa", ""]) {
      const j = await (await get(`op=mentions&q=${enc(q)}`)).json();
      assert.ok(!j.items.some((i: { path: string }) => /\.env$|id_rsa/.test(i.path)), q);
    }
    assert.ok(!(await (await get(`op=mentions&project=alpha&q=env`)).json()).items.some((i: { path: string }) => i.path === ".env"));
  });
  it("puts the paths mentioned lately first", async () => {
    const j = await (await get(`op=mentions&project=alpha&q=r&recent=${enc("README.md")}`)).json();
    assert.equal(j.items[0].path, "README.md");
  });
  it("at most 50 answers", async () => {
    for (let i = 0; i < 70; i++) await w(path.join(projects, "many", `file${i}.ts`));
    clearMentionCache();
    assert.equal((await (await get(`op=mentions&project=many&q=file`)).json()).items.length, 50);
  });
  it("refuses a project that is not there or is not a name, and a folder outside the roots", async () => {
    assert.equal((await get(`op=mentions&project=nope`)).status, 404);
    assert.equal((await get(`op=mentions&project=${enc("../etc")}`)).status, 400);
    assert.equal((await get(`op=mentions&project=${enc(".hidden")}`)).status, 400);
    process.env.ADMIN_FILES_ROOTS = path.join(base, "other");
    try {
      assert.equal((await get(`op=mentions&project=alpha`)).status, 403);
      assert.deepEqual((await (await get(`op=mentions&q=app`)).json()).items, []);
    } finally {
      process.env.ADMIN_FILES_ROOTS = base;
    }
  });
});

describe("/api/files?op=mention-check", () => {
  it("answers for each path asked: where it is, or null", async () => {
    const j = await (await get(`op=mention-check&project=alpha&paths=${enc("src/app.ts\n.env\nbeta/lib/util.ts\nnope.ts\n../x")}`)).json();
    assert.equal(j.found["src/app.ts"].abs, path.join(projects, "alpha/src/app.ts"));
    assert.equal(j.found["beta/lib/util.ts"].kind, "file");
    for (const p of [".env", "nope.ts", "../x"]) assert.equal(j.found[p], null, p);
  });
  it("asks at most 50 at a time", async () => {
    const j = await (await get(`op=mention-check&paths=${enc(Array.from({ length: 90 }, (_, i) => `p${i}`).join("\n"))}`)).json();
    assert.equal(Object.keys(j.found).length, 50);
  });
});

describe("/api/files?op=mentions: any file of the server", () => {
  it("lists one folder for a q that starts with /, with no project needed, and not a secret", async () => {
    const j = await (await get(`op=mentions&q=${enc(`${projects}/alpha/`)}`)).json();
    assert.equal(j.scope, "path");
    assert.deepEqual(j.items.map((i: { path: string }) => i.path).sort(), [`${projects}/alpha/README.md`, `${projects}/alpha/src/`]);
    const k = await (await get(`op=mentions&project=alpha&q=${enc(`${projects}/beta/`)}`)).json();
    assert.ok(k.items.some((i: { path: string }) => i.path === `${projects}/beta/lib/`));
    assert.ok(!k.items.some((i: { path: string }) => /id_rsa/.test(i.path)));
  });
  it("an unknown or outside folder is an empty list, not an error", async () => {
    for (const q of ["/nonexistent/x", "/etc/ho", "~/../"]) {
      const r = await get(`op=mentions&q=${enc(q)}`);
      assert.equal(r.status, 200);
      assert.deepEqual((await r.json()).items, [], q);
    }
  });
  it("part=others gives the rest of the projects after a thread's own", async () => {
    const j = await (await get(`op=mentions&project=alpha&part=others&q=util`)).json();
    assert.equal(j.scope, "others");
    assert.deepEqual(j.items.map((i: { path: string }) => i.path), ["beta/lib/util.ts"]);
  });
  it("mention-check accepts an absolute path inside the roots, not a secret or one outside", async () => {
    const j = await (await get(`op=mention-check&project=alpha&paths=${enc(`${projects}/beta/lib/util.ts\n${projects}/beta/id_rsa\n/etc/passwd\nbeta/lib/util.ts`)}`)).json();
    assert.equal(j.found[`${projects}/beta/lib/util.ts`].kind, "file");
    assert.equal(j.found[`${projects}/beta/id_rsa`], null);
    assert.equal(j.found["/etc/passwd"], null);
    assert.equal(j.found["beta/lib/util.ts"].kind, "file");
  });
});
