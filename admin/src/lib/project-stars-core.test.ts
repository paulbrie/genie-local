import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { mergeStars, sameStars, sidebarProjects, starredFirst, type StarChange } from "./project-stars-core";

const p = (slug: string, running = false) => ({ slug, running });
// as the server sends them: by slug
const list = [p("acccess", true), p("armata", true), p("carsim"), p("genie"), p("m1", true), p("rts"), p("teleport")];
const slugs = (xs: { slug: string }[]) => xs.map((x) => x.slug);
const starOf = (...s: string[]) => (slug: string) => s.includes(slug);

describe("starredFirst", () => {
  it("puts the starred first, each group keeping the order it had", () => {
    const out = starredFirst(list, (x) => ["rts", "armata"].includes(x.slug));
    assert.deepEqual(slugs(out), ["armata", "rts", "acccess", "carsim", "genie", "m1", "teleport"]);
  });

  it("leaves the list as it was with nothing starred, or everything", () => {
    assert.deepEqual(slugs(starredFirst(list, () => false)), slugs(list));
    assert.deepEqual(slugs(starredFirst(list, () => true)), slugs(list));
  });

  it("keeps a sort made before it within each group (the widget's running first)", () => {
    const byRunning = [...list].sort((a, b) => Number(b.running) - Number(a.running) || a.slug.localeCompare(b.slug));
    const out = starredFirst(byRunning, (x) => ["rts", "m1", "carsim"].includes(x.slug));
    assert.deepEqual(slugs(out), ["m1", "carsim", "rts", "acccess", "armata", "genie", "teleport"]);
  });
});

describe("sidebarProjects", () => {
  it("with nothing starred: the whole list, no row to unfold", () => {
    const s = sidebarProjects(list, () => false, { expanded: false, open: null });
    assert.deepEqual(slugs(s.top), slugs(list));
    assert.deepEqual(s.below, []);
    assert.equal(s.folds, false);
    assert.equal(s.more, 0);
  });

  it("with everything starred: the whole list, no row either", () => {
    const s = sidebarProjects(list, () => true, { expanded: false, open: null });
    assert.deepEqual(slugs(s.top), slugs(list));
    assert.equal(s.folds, false);
  });

  it("folded: the starred ones, then a row for the rest, counting those that run", () => {
    const s = sidebarProjects(list, starOf("rts", "carsim"), { expanded: false, open: null });
    assert.deepEqual(slugs(s.top), ["carsim", "rts"]);
    assert.deepEqual(s.below, []);
    assert.equal(s.folds, true);
    assert.equal(s.more, 5);
    assert.equal(s.moreRunning, 3);
  });

  it("unfolded: the rest under the row, in their order", () => {
    const s = sidebarProjects(list, starOf("rts", "carsim"), { expanded: true, open: null });
    assert.deepEqual(slugs(s.top), ["carsim", "rts"]);
    assert.deepEqual(slugs(s.below), ["acccess", "armata", "genie", "m1", "teleport"]);
    assert.equal(s.folds, true);
    assert.equal(s.more, 5);
  });

  it("folded, the open project stays in sight under the starred ones, and isn't counted in the row", () => {
    const s = sidebarProjects(list, starOf("rts"), { expanded: false, open: "m1" });
    assert.deepEqual(slugs(s.top), ["rts", "m1"]);
    assert.equal(s.more, 5);
    assert.equal(s.moreRunning, 2);
  });

  it("unfolded, the open project is in its own place, not twice", () => {
    const s = sidebarProjects(list, starOf("rts"), { expanded: true, open: "m1" });
    assert.deepEqual(slugs(s.top), ["rts"]);
    assert.deepEqual(slugs(s.below), ["acccess", "armata", "carsim", "genie", "m1", "teleport"]);
  });

  it("an open project that's starred is just among the starred", () => {
    const s = sidebarProjects(list, starOf("rts", "genie"), { expanded: false, open: "rts" });
    assert.deepEqual(slugs(s.top), ["genie", "rts"]);
    assert.equal(s.more, 5);
  });

  it("the open one alone among the rest: no row, nothing hidden", () => {
    const two = [p("a"), p("b")];
    const s = sidebarProjects(two, starOf("a"), { expanded: false, open: "b" });
    assert.deepEqual(slugs(s.top), ["a", "b"]);
    assert.equal(s.folds, false);
    assert.equal(s.more, 0);
  });

  it("a starred slug that's no longer listed (archived) changes nothing", () => {
    const s = sidebarProjects(list, starOf("gone"), { expanded: false, open: null });
    assert.deepEqual(slugs(s.top), slugs(list));
    assert.equal(s.folds, false);
  });
});

describe("mergeStars", () => {
  const changes = new Map<string, StarChange>([
    ["rts", { on: true, at: 2000 }],
    ["m1", { on: false, at: 2000 }],
    ["genie", { on: true, at: 500 }],
  ]);

  it("lays the clicks made after the list was asked for over it", () => {
    assert.deepEqual([...mergeStars(["m1", "carsim"], changes, 1000)].sort(), ["carsim", "rts"]);
  });

  it("leaves to the server the clicks made before it was asked (it has them, or it refused them)", () => {
    assert.deepEqual([...mergeStars(["carsim"], changes, 1000)].sort(), ["carsim", "rts"]);
    assert.deepEqual([...mergeStars(["carsim"], changes, 3000)], ["carsim"]);
  });

  it("with no clicks, the server's", () => {
    assert.deepEqual([...mergeStars(["a", "b"], new Map(), 0)], ["a", "b"]);
  });
});

describe("sameStars", () => {
  it("compares as sets", () => {
    assert.equal(sameStars(new Set(["a", "b"]), new Set(["b", "a"])), true);
    assert.equal(sameStars(new Set(["a"]), new Set(["a", "b"])), false);
    assert.equal(sameStars(new Set(["a", "c"]), new Set(["a", "b"])), false);
  });
});
