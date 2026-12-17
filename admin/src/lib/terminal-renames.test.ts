import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { renamedSince } from "./terminal-renames";

// Carry the renames out on a browser's names as terminal-dock.tsx does (one by one, a name moved only if it's there),
// and say where each session's window ended up.
function carry(names: Record<string, string>, renames: [string, string][]) {
  const out = { ...names };
  for (const [from, to] of renames) {
    if (!(from in out)) continue;
    out[to] = out[from];
    delete out[from];
  }
  return out;
}

describe("renamedSince", () => {
  it("is nothing when nothing was renamed, or with no list before", () => {
    const list = [{ id: "$1", name: "a" }, { id: "$2", name: "b" }];
    assert.deepEqual(renamedSince(list, list), []);
    assert.deepEqual(renamedSince([], list), []);
  });
  it("finds a session called otherwise by its id, and leaves out the new and the gone", () => {
    assert.deepEqual(
      renamedSince(
        [{ id: "$1", name: "a" }, { id: "$2", name: "b" }],
        [{ id: "$1", name: "Chief of Staff" }, { id: "$3", name: "c" }],
      ),
      [["a", "Chief of Staff"]],
    );
  });
  it("ignores lists without ids (an older server)", () => {
    assert.deepEqual(renamedSince([{ name: "a" }], [{ name: "b" }]), []);
  });
  it("frees a name before another takes it: the former Chief of Staff first, whatever the list's order", () => {
    const before = [{ id: "$6", name: "armata-530" }, { id: "$20", name: "Chief of Staff" }];
    const after = [{ id: "$6", name: "Chief of Staff" }, { id: "$20", name: "former Chief of Staff" }];
    const renames = renamedSince(before, after);
    assert.deepEqual(renames, [
      ["Chief of Staff", "former Chief of Staff"],
      ["armata-530", "Chief of Staff"],
    ]);
    assert.deepEqual(carry({ "armata-530": "$6", "Chief of Staff": "$20" }, renames), {
      "Chief of Staff": "$6",
      "former Chief of Staff": "$20",
    });
  });
  it("swaps two names through a third", () => {
    const renames = renamedSince(
      [{ id: "$1", name: "a" }, { id: "$2", name: "b" }],
      [{ id: "$1", name: "b" }, { id: "$2", name: "a" }],
    );
    assert.equal(renames.length, 3);
    assert.deepEqual(carry({ a: "$1", b: "$2" }, renames), { a: "$2", b: "$1" });
  });
});
