// The ranking of what an @ offers (T-983): fuzzy and path-aware, recent first.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { fuzzyScore, rankPaths } from "./rank";

const paths = ["src/", "src/app/", "src/app/page.tsx", "src/app/layout.tsx", "src/lib/mentions/rank.ts", "src/lib/mentions/files.ts", "docs/plan.md", "README.md", "package.json", "src/components/chief/chat-view.tsx", "src/components/chief/light-text.tsx", "notes/a-very-long-folder-name/page.tsx"];
const top = (q: string, o?: Parameters<typeof rankPaths>[2]) => rankPaths(paths, q, o).map((r) => r.path);

describe("fuzzyScore", () => {
  it("needs every letter, in order", () => {
    assert.equal(fuzzyScore("src/app/page.tsx", "zz"), null);
    assert.equal(fuzzyScore("abc", "cba"), null);
    assert.notEqual(fuzzyScore("src/app/page.tsx", "spt"), null);
    assert.equal(fuzzyScore("a", "ab"), null);
  });
  it("scores a contiguous match above a scattered one", () => {
    assert.ok(fuzzyScore("src/page.tsx", "page")! > fuzzyScore("p/a/g/e/x", "page")!);
  });
  it("scores the start of a segment above the middle of a word", () => {
    assert.ok(fuzzyScore("src/lib/rank.ts", "lr")! > fuzzyScore("src/cellar/rank.ts", "lr")!);
  });
  it("ignores case, and likes the case typed a little", () => {
    assert.notEqual(fuzzyScore("README.md", "readme"), null);
    assert.ok(fuzzyScore("README.md", "README")! > fuzzyScore("README.md", "readme")!);
  });
});

describe("rankPaths", () => {
  it("finds a file by its name first", () => {
    assert.equal(top("page")[0], "src/app/page.tsx");
    assert.equal(top("readme")[0], "README.md");
    assert.equal(top("rank")[0], "src/lib/mentions/rank.ts");
  });
  it("finds by letters across segments", () => {
    assert.equal(top("slmr")[0], "src/lib/mentions/rank.ts");
    assert.ok(top("chatv").includes("src/components/chief/chat-view.tsx"));
    assert.deepEqual(top("zzzz"), []);
  });
  it("lets a shorter path win a tie, and a name match beat a folder match", () => {
    assert.equal(top("page")[0], "src/app/page.tsx");
    assert.ok(top("page").indexOf("src/app/page.tsx") < top("page").indexOf("notes/a-very-long-folder-name/page.tsx"));
    assert.ok(top("app").indexOf("src/app/") < top("app").indexOf("src/app/page.tsx"));
  });
  it("lists folders too, with their slash", () => {
    assert.ok(top("lib").includes("src/lib/mentions/files.ts"));
    assert.equal(rankPaths(["src/", "src/a.ts"], "src")[0].dir, true);
  });
  it("puts what was mentioned lately first, the latest most", () => {
    assert.equal(top("a", { recent: ["docs/plan.md"] })[0], "docs/plan.md");
    const r = top("tsx", { recent: ["src/app/layout.tsx", "src/app/page.tsx"] });
    assert.deepEqual(r.slice(0, 2), ["src/app/layout.tsx", "src/app/page.tsx"]);
  });
  it("with nothing typed: the recent ones, then the top of the tree with folders first", () => {
    assert.deepEqual(top("", { recent: ["docs/plan.md", "gone.ts"] }).slice(0, 5), ["docs/plan.md", "src/", "package.json", "README.md"]);
    assert.ok(!top("").includes("src/app/page.tsx"));
  });
  it("a query ending in / is a prefix: what is under that folder, first level first", () => {
    const r = top("src/app/");
    assert.deepEqual(r, ["src/app/page.tsx", "src/app/layout.tsx"].sort((a, b) => r.indexOf(a) - r.indexOf(b)));
    assert.ok(!r.includes("src/app/"));
    assert.ok(top("src/")[0].split("/").length <= 3);
    assert.deepEqual(top("SRC/APP/").length, 2);
  });
  it("returns at most the limit", () => {
    const many = Array.from({ length: 500 }, (_, i) => `f/file${i}.ts`);
    assert.equal(rankPaths(many, "file").length, 50);
    assert.equal(rankPaths(many, "file", { limit: 7 }).length, 7);
  });
});
