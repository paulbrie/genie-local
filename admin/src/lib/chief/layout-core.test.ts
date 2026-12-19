// The Chief of Staff page's columns on a wide screen (layout-core.ts): pure.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { columnsOf, SIDE_MAIN } from "./layout-core";

describe("the chief page's columns", () => {
  it("puts the thread beside the rail and the main chat at the right", () => {
    assert.deepEqual(columnsOf(true), ["rail", "thread", "main"]);
  });

  it("with no thread open, the main chat takes the middle, never an empty column", () => {
    assert.deepEqual(columnsOf(false), ["rail", "main"]);
  });

  it("gives the main chat as the side column bounds around its own width", () => {
    assert.ok(SIDE_MAIN.min <= SIDE_MAIN.default && SIDE_MAIN.default <= SIDE_MAIN.max);
  });
});
