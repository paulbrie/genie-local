// The files mentioned lately, kept in the browser (T-983).
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { loadRecent, pushRecent, readRecent, RECENT_MAX, saveRecent } from "./recent";

const store = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
};

describe("recent mentions", () => {
  it("puts the latest first, once, up to the limit", () => {
    assert.deepEqual(pushRecent(["a", "b", "c"], "b"), ["b", "a", "c"]);
    assert.equal(pushRecent(Array.from({ length: RECENT_MAX }, (_, i) => `f${i}`), "new").length, RECENT_MAX);
  });
  it("reads only a list of strings", () => {
    assert.deepEqual(readRecent('["a","b"]'), ["a", "b"]);
    assert.deepEqual(readRecent("{}"), []);
    assert.deepEqual(readRecent("not json"), []);
    assert.deepEqual(readRecent(null), []);
    assert.deepEqual(readRecent('["a",3,null]'), ["a"]);
  });
  it("is kept per project, and a failing store is no list", () => {
    const s = store();
    saveRecent("alpha", "src/a.ts", s);
    saveRecent("alpha", "b.ts", s);
    saveRecent(null, "alpha/x.ts", s);
    assert.deepEqual(loadRecent("alpha", s), ["b.ts", "src/a.ts"]);
    assert.deepEqual(loadRecent(null, s), ["alpha/x.ts"]);
    const bad = { getItem: () => { throw new Error("no"); }, setItem: () => { throw new Error("no"); } };
    assert.deepEqual(loadRecent("alpha", bad), []);
    saveRecent("alpha", "z", bad);
  });
});
