import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { sidebarBoards } from "./board-stars-core";
import { mergeStars, sameStars, starredFirst, type StarChange } from "./project-stars-core";

const b = (id: number, title = `board ${id}`) => ({ id, title });
// the board list as /api/boards sends it: not archived, most recently edited first
const live = [b(7), b(3), b(9), b(1), b(4), b(2)];
const ids = (xs: { id: number }[]) => xs.map((x) => x.id);
const starOf = (...s: number[]) => (id: number) => s.includes(id);

describe("sidebarBoards", () => {
  it("with nothing starred, is the list as before: the boards opened here, then the boards edited last", () => {
    const out = sidebarBoards(live, [b(4), b(1)], () => false, 10);
    assert.deepEqual(ids(out), [4, 1, 7, 3, 9, 2]);
    assert.ok(out.every((x) => !x.starred));
  });

  it("puts every starred board first, in the list's order, then the recent ones, none twice", () => {
    const out = sidebarBoards(live, [b(4), b(1)], starOf(1, 9), 10);
    assert.deepEqual(ids(out), [9, 1, 4, 7, 3, 2]);
    assert.deepEqual(
      out.map((x) => !!x.starred),
      [true, true, false, false, false, false],
    );
  });

  it("lists a starred board never opened here, even past the recent ones' places", () => {
    const out = sidebarBoards(live, [b(4), b(1)], starOf(2), 2);
    // (the recent ones as before, 4 and 1; the starred 2 though it's last in the list and was never opened)
    assert.deepEqual(ids(out), [2, 4, 1]);
  });

  it("keeps the recent ones as they were, less the starred ones: starring doesn't pull in another", () => {
    const before = sidebarBoards(live, [b(4), b(1), b(7)], () => false, 3);
    assert.deepEqual(ids(before), [4, 1, 7]);
    const after = sidebarBoards(live, [b(4), b(1), b(7)], starOf(1), 3);
    assert.deepEqual(ids(after), [1, 4, 7]);
  });

  it("never lists an archived or deleted board as starred: the stars come from the live list alone", () => {
    // 5 was starred and opened here, then archived: gone from the list, gone from the sidebar
    const out = sidebarBoards(live, [b(5), b(4)], starOf(5, 3), 10);
    assert.ok(!ids(out).includes(5));
    assert.deepEqual(ids(out.filter((x) => x.starred)), [3]);
  });

  it("until the list came, shows the boards opened here as they were, none starred", () => {
    const out = sidebarBoards(null, [b(5, "old name"), b(4)], starOf(5, 4), 10);
    assert.deepEqual(out, [
      { id: 5, title: "old name" },
      { id: 4, title: "board 4" },
    ]);
  });

  it("shows a board's current name, from the list", () => {
    const out = sidebarBoards([b(4, "renamed")], [b(4, "old name")], starOf(4), 10);
    assert.deepEqual(out, [{ id: 4, title: "renamed", starred: true }]);
  });

  it("is empty with no boards at all", () => {
    assert.deepEqual(sidebarBoards([], [], () => true, 10), []);
    assert.deepEqual(sidebarBoards(null, [], () => true, 10), []);
  });
});

describe("the Boards page's order (starredFirst, projects')", () => {
  it("puts the starred boards first, each group most recently edited first, as the list was", () => {
    assert.deepEqual(ids(starredFirst(live, (x) => [2, 9].includes(x.id))), [9, 2, 7, 3, 1, 4]);
  });
});

describe("board stars from a list, with the clicks made since (mergeStars, projects', by id)", () => {
  const at = (on: boolean, t: number): StarChange => ({ on, at: t });

  it("keeps a click made after the list was asked for, and drops one from before", () => {
    const changes = new Map<number, StarChange>([
      [4, at(true, 200)],
      [7, at(false, 50)],
    ]);
    assert.deepEqual([...mergeStars([7, 1], changes, 100)].sort(), [1, 4, 7]);
  });

  it("an unstar made after the list was asked for stands over it", () => {
    const changes = new Map<number, StarChange>([[7, at(false, 200)]]);
    assert.deepEqual([...mergeStars([7, 1], changes, 100)], [1]);
  });

  it("with the asking time unknown (0), this browser's clicks stand", () => {
    const changes = new Map<number, StarChange>([[3, at(true, 10)]]);
    assert.deepEqual([...mergeStars<number>([], changes, 0)], [3]);
  });

  it("compares sets of ids", () => {
    assert.ok(sameStars(new Set([1, 2]), new Set([2, 1])));
    assert.ok(!sameStars(new Set([1, 2]), new Set([1])));
    assert.ok(!sameStars(new Set([1, 2]), new Set([1, 3])));
  });
});
