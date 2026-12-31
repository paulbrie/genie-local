import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { isQuietKey, mergeHits, nextIndexAfterRefresh } from "./list-state";

const h = (...p: string[]) => p.map((path) => ({ path, dir: path.endsWith("/") }));

describe("nextIndexAfterRefresh", () => {
  it("keeps the highlighted item when it is still there, wherever it moved", () => {
    assert.equal(nextIndexAfterRefresh(h("a", "b", "c"), 2, h("a", "b", "c")), 2);
    assert.equal(nextIndexAfterRefresh(h("a", "b", "c"), 1, h("x", "y", "b")), 2);
  });
  it("falls back to the top when it is gone, or nothing was highlighted", () => {
    assert.equal(nextIndexAfterRefresh(h("a", "b", "c"), 1, h("a", "c")), 0);
    assert.equal(nextIndexAfterRefresh([], 0, h("a")), 0);
    assert.equal(nextIndexAfterRefresh(h("a"), 5, h("a")), 0);
  });
});

describe("mergeHits", () => {
  it("lists the project's own first, then the others' without repeating a path", () => {
    assert.deepEqual(mergeHits(h("a", "b"), h("b", "o/c")).map((x) => x.path), ["a", "b", "o/c"]);
    assert.deepEqual(mergeHits([], h("o/")), h("o/"));
  });
});

describe("isQuietKey", () => {
  it("is true for the keys the list handles and the ones that change nothing", () => {
    for (const k of ["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape", "Shift", "Control", "Alt", "Meta", "CapsLock", "F5"]) assert.equal(isQuietKey(k), true, k);
  });
  it("is false for the ones that move the caret or write", () => {
    for (const k of ["ArrowLeft", "ArrowRight", "Home", "End", "Backspace", "Delete", "a", "/", "PageUp"]) assert.equal(isQuietKey(k), false, k);
  });
});
