// The Chief of Staff page's two layouts on a wide screen (layout-core.ts): pure.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { columnsOf, DEFAULT_LAYOUT, flexibleColumn, LAYOUT_LABEL, LAYOUTS, layoutKey, parseLayout, pickLayout, sideColumn } from "./layout-core";

describe("the chief page's layout", () => {
  it("reads the two names and nothing else", () => {
    assert.equal(parseLayout("thread-middle"), "thread-middle");
    assert.equal(parseLayout("chat-middle"), "chat-middle");
    assert.equal(parseLayout(" Thread-Middle "), "thread-middle");
    for (const bad of [null, undefined, "", "thread", "middle", "chat-middle;", "__proto__", "toString"]) assert.equal(parseLayout(bad), null, String(bad));
  });

  it("is today's until someone picks the other", () => {
    assert.equal(DEFAULT_LAYOUT, "chat-middle");
    assert.equal(pickLayout(null, null), "chat-middle");
    assert.equal(pickLayout(null, "garbage"), "chat-middle");
    assert.equal(pickLayout(undefined, "thread-middle"), "thread-middle");
  });

  it("the address's ?layout= (or a click) wins over this browser's memory", () => {
    assert.equal(pickLayout("thread-middle", null), "thread-middle");
    assert.equal(pickLayout("chat-middle", "thread-middle"), "chat-middle");
    assert.equal(pickLayout("thread-middle", "chat-middle"), "thread-middle");
    // (a value it doesn't know is no value)
    assert.equal(pickLayout("sideways", "thread-middle"), "thread-middle");
    assert.equal(pickLayout("sideways", "sideways"), "chat-middle");
  });

  it("keeps a choice per person, beside the page's other keys", () => {
    assert.equal(layoutKey("Paul"), "admin.chief.layout.Paul");
  });

  it("orders the columns: the thread beside the rail in the new one, at the right in today's", () => {
    assert.deepEqual(columnsOf("thread-middle", true), ["rail", "thread", "main"]);
    assert.deepEqual(columnsOf("chat-middle", true), ["rail", "main", "thread"]);
    // (no thread open: the main chat takes the middle, never an empty column)
    for (const l of LAYOUTS) assert.deepEqual(columnsOf(l, false), ["rail", "main"]);
  });

  it("gives the flexible width to what is read in the middle, a width of its own to the side", () => {
    assert.equal(flexibleColumn("thread-middle", true), "thread");
    assert.equal(sideColumn("thread-middle", true), "main");
    assert.equal(flexibleColumn("chat-middle", true), "main");
    assert.equal(sideColumn("chat-middle", true), "thread");
    for (const l of LAYOUTS) {
      assert.equal(flexibleColumn(l, false), "main");
      assert.equal(sideColumn(l, false), null);
      // (the middle column is the flexible one, whichever it is)
      assert.equal(columnsOf(l, true)[1], flexibleColumn(l, true));
      assert.equal(columnsOf(l, true)[2], sideColumn(l, true));
    }
  });

  it("names both in words", () => {
    assert.deepEqual(Object.keys(LAYOUT_LABEL).sort(), [...LAYOUTS].sort());
    assert.equal(LAYOUT_LABEL["thread-middle"], "Thread in the middle");
    assert.equal(LAYOUT_LABEL["chat-middle"], "Main chat in the middle");
  });
});
