// The Chief of Staff page's columns and its view column (layout-core.ts): pure.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { columnsFor, columnsOf, composerTarget, NOTHING_PICKED, PANEL_FROM, PANEL_QUERY, panelCollapsed, panelFor, panelKey, panelMode, viewOf } from "./layout-core";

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

describe("the project's panel beside a thread (step 2 of D-73)", () => {
  const known = { id: 4, project: "armata", projectTag: { label: "Armata", known: true }, ticket: 12 };

  it("what it is about: a project of this server, a tag only, or none", () => {
    assert.deepEqual(panelFor({ kind: "thread", id: 4 }, known), { kind: "project", slug: "armata", label: "Armata", ticket: 12 });
    assert.deepEqual(panelFor({ kind: "thread", id: 4 }, { ...known, projectTag: { label: "armata-v9", known: false }, project: "armata-v9" }), { kind: "tag", slug: "armata-v9", label: "armata-v9" });
    assert.deepEqual(panelFor({ kind: "thread", id: 4 }, { ...known, project: null, projectTag: null }), { kind: "unset" });
    // (a known project's label falls back to its folder name)
    assert.deepEqual(panelFor({ kind: "thread", id: 4 }, { ...known, projectTag: { label: "", known: true } }), { kind: "project", slug: "armata", label: "armata", ticket: 12 });
  });

  it("no panel for General, nothing picked, or a thread not known yet (or another one)", () => {
    assert.equal(panelFor({ kind: "general" }, known), null);
    assert.equal(panelFor({ kind: "empty" }, known), null);
    assert.equal(panelFor({ kind: "thread", id: 4 }, null), null);
    assert.equal(panelFor({ kind: "thread", id: 5 }, known), null);
  });

  it("a column from 1280 px (a strip once collapsed), a sheet below, none without a panel", () => {
    assert.equal(PANEL_FROM, 1280);
    assert.equal(PANEL_QUERY, "(min-width: 1280px)");
    const p = panelFor({ kind: "thread", id: 4 }, known);
    assert.equal(panelMode(p, true, false), "column");
    assert.equal(panelMode(p, true, true), "strip");
    assert.equal(panelMode(p, false, false), "sheet");
    assert.equal(panelMode(p, false, true), "sheet", "collapsing is the column's: under 1280 px the sheet is always there to open");
    assert.equal(panelMode(null, true, false), "none");
    assert.equal(panelMode(null, false, false), "none");
    assert.equal(panelMode({ kind: "unset" }, true, false), "column", "a thread of no project has its panel too (its own facts)");
  });

  it("the third column while a column or a strip; General keeps the width", () => {
    assert.deepEqual(columnsFor("column"), ["rail", "view", "project"]);
    assert.deepEqual(columnsFor("strip"), ["rail", "view", "project"]);
    assert.deepEqual(columnsFor("sheet"), ["rail", "view"]);
    assert.deepEqual(columnsFor(panelMode(panelFor({ kind: "general" }, known), true, false)), ["rail", "view"]);
  });

  it("collapsed is remembered per person in this browser, open unless they collapsed it", () => {
    assert.equal(panelKey("Paul"), "admin.chief.panel.Paul");
    assert.equal(panelCollapsed("closed"), true);
    for (const raw of [null, "open", "", "1", "true"]) assert.equal(panelCollapsed(raw), false);
  });
});
