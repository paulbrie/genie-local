import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { parseStat } from "./core.ts";
import { sameProcess } from "./sys.ts";

describe("acting on a process", () => {
  it("knows it's still the one picked by when it started: a pid reused since is someone else", () => {
    const me = parseStat(process.pid, readFileSync(`/proc/${process.pid}/stat`, "utf8"))!;
    assert.equal(sameProcess({ pid: process.pid, start: me.startTicks }), true);
    assert.equal(sameProcess({ pid: process.pid, start: me.startTicks + 1 }), false);
    assert.equal(sameProcess({ pid: 2 ** 22 + 7, start: 0 }), false, "a pid that's gone");
  });
});
