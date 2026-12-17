import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Key } from "tui";

import { follow, freshPick, listMove, moveTo, settle, tabLabels } from "./focus.ts";

const key = (name: Key["name"], o: Partial<Key> = {}): Key => ({ name, text: "", base: name, event: "press", ctrl: false, alt: false, shift: false, alone: true, ...o });

describe("a picked row", () => {
  it("stays on its item as the list is read again, wherever it goes", () => {
    const p = moveTo(freshPick(), ["a", "b", "c", "d"], 2);
    assert.equal(p.key, "c");
    assert.equal(follow(p, ["c", "a", "b", "d"]), 0);
    assert.equal(follow(p, ["a", "b", "x", "y", "d", "c"]), 5);
  });

  it("goes to the nearest item when its own is gone: the one after it first, then before", () => {
    const p = moveTo(freshPick(), ["a", "b", "c", "d", "e"], 2);
    assert.equal(follow(p, ["e", "d", "b", "a"]), 1);
    assert.equal(follow(p, ["e", "b", "a"]), 1);
    assert.equal(follow(p, ["a", "e"]), 1);
    // none of its neighbours either: the same row, within the list
    assert.equal(follow(p, ["x", "y", "z", "w"]), 2);
    assert.equal(follow(p, ["x"]), 0);
    assert.equal(follow(p, []), -1);
  });

  it("is the first row until a row is picked, whatever is first", () => {
    let p = freshPick();
    p = settle(p, ["a", "b"]);
    assert.equal(p.index, 0);
    assert.equal(p.key, null);
    p = settle(p, ["b", "a"]);
    assert.equal(p.index, 0);
  });

  it("settles on the item it followed, and keeps the list for the next time", () => {
    let p = moveTo(freshPick(), ["a", "b", "c"], 1);
    p = settle(p, ["a", "c"]);
    assert.deepEqual([p.index, p.key], [1, "c"]);
    p = settle(p, ["c", "a"]);
    assert.deepEqual([p.index, p.key], [0, "c"]);
    // an empty list keeps what it had, at row 0
    p = settle(p, []);
    assert.deepEqual([p.index, p.key], [0, "c"]);
    p = settle(p, ["z", "c"]);
    assert.deepEqual([p.index, p.key], [1, "c"]);
  });

  it("moves by the list keys, within the list", () => {
    assert.equal(listMove(key("down"), 3, 10), 4);
    assert.equal(listMove(key("up"), 3, 10), 2);
    assert.equal(listMove(key("pagedown"), 3, 50), 13);
    assert.equal(listMove(key("pageup"), 3, 50, 20), -17);
    assert.equal(listMove(key("home"), 3, 10), 0);
    assert.equal(listMove(key("end"), 3, 10), 9);
    assert.equal(listMove(key("char", { text: "n", base: "n", ctrl: true }), 3, 10), 4);
    assert.equal(listMove(key("char", { text: "p", base: "p", ctrl: true }), 3, 10), 2);
    assert.equal(listMove(key("char", { text: "k", base: "k" }), 3, 10), null);
    assert.equal(listMove(key("down", { alt: true }), 3, 10), null);
    // moveTo clamps
    assert.equal(moveTo(freshPick(), ["a", "b"], -17).index, 0);
    assert.equal(moveTo(freshPick(), ["a", "b"], 13).key, "b");
  });
});

describe("the tabs' labels", () => {
  const labels = ["Overview", "Processes", "Agents"];
  it("are in full when they all fit", () => {
    assert.deepEqual(tabLabels(labels, 1, 40), [" 1 Overview ", " 2 Processes ", " 3 Agents "]);
  });
  it("are numbers but the open one when they don't, so it always shows", () => {
    assert.deepEqual(tabLabels(labels, 2, 20), [" 1 ", " 2 ", " 3 Agents "]);
    assert.deepEqual(tabLabels(labels, 0, 20), [" 1 Overview ", " 2 ", " 3 "]);
  });
});
