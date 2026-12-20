// The Chief of Staff page's columns and its view column (layout-core.ts): pure.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { columnsOf, composerTarget, NOTHING_PICKED, viewOf } from "./layout-core";

describe("the chief page's columns", () => {
  it("the rail and the view, never the main chat as a side column", () => {
    assert.deepEqual(columnsOf(), ["rail", "view"]);
    assert.ok(!(columnsOf() as string[]).includes("main"));
  });

  it("keeps a place for the project's panel at the right (step 2)", () => {
    assert.deepEqual(columnsOf({ project: true }), ["rail", "view", "project"]);
  });
});

describe("what the view shows", () => {
  it("a thread open, whatever else", () => {
    assert.deepEqual(viewOf(4, false), { kind: "thread", id: 4 });
    assert.deepEqual(viewOf(4, true, "empty"), { kind: "thread", id: 4 });
  });

  it("General once picked; with nothing picked, as NOTHING_PICKED says", () => {
    assert.deepEqual(viewOf(null, true, "empty"), { kind: "general" });
    assert.deepEqual(viewOf(null, false, "general"), { kind: "general" });
    assert.deepEqual(viewOf(null, false, "empty"), { kind: "empty" });
    assert.equal(NOTHING_PICKED, "general", "the closest to before, until the owner says otherwise");
    assert.deepEqual(viewOf(null, false), { kind: "general" });
  });
});

describe("where the composer writes", () => {
  it("always what the view shows: General as the main chat (thread null), or the thread open", () => {
    assert.deepEqual(composerTarget({ kind: "general" }), { thread: null, key: "general", label: "Message to General", placeholder: "Message the chief in General…" });
    assert.deepEqual(composerTarget({ kind: "thread", id: 12 }), { thread: 12, key: "t12", label: "Message to thread T-12", placeholder: "Reply in T-12…" });
  });

  it("nowhere while the view is empty", () => {
    assert.equal(composerTarget({ kind: "empty" }), null);
  });

  it("a draft per view: General's and each thread's keys differ", () => {
    const keys = [composerTarget(viewOf(null, true)), composerTarget(viewOf(3, true)), composerTarget(viewOf(4, true))].map((t) => t?.key);
    assert.equal(new Set(keys).size, 3);
  });
});
