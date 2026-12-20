// What is kept between runs: owner-only, and never a message that holds what looks like a credential.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { createDemoSource } from "./sources/demo.ts";
import { fileStore } from "./store.ts";

describe("the state file", () => {
  it("is owner-only, and leaves out a message with a key in it", async () => {
    const dir = path.join(mkdtempSync(path.join(tmpdir(), "cos-tui-store-")), "state");
    try {
      const store = fileStore(dir);
      store.save({ history: ["hello", "the key is sk-" + "ant-api03-abcdefghijklmnopqrstuvwxyz0123", "bye"], theme: "light" });
      await new Promise((r) => setTimeout(r, 500));
      const file = path.join(dir, "state.json");
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal(statSync(dir).mode & 0o777, 0o700);
      const kept = JSON.parse(readFileSync(file, "utf8"));
      assert.deepEqual(kept.history, ["hello", "bye"]);
      assert.deepEqual(fileStore(dir).load().history, ["hello", "bye"]);
      assert.equal(fileStore(dir).load().theme, "light");
    } finally {
      rmSync(path.dirname(dir), { recursive: true, force: true });
    }
  });
});

describe("the demo", () => {
  it("moves with its clock: a worker hands back, the chief of staff writes, a choice comes and goes", () => {
    let t = Date.parse("2026-12-17T11:00:00Z");
    const demo = createDemoSource({ now: () => t, timers: false, promptAt: 40 });
    const totals = () => demo.snapshot().agents.find((a) => a.id === "a-totals")!;
    assert.equal(totals().state, "running");
    const before = demo.snapshot().turns.length;
    for (let i = 0; i < 300; i++) {
      t += 100;
      demo.tick();
    }
    assert.equal(totals().state, "done");
    assert.ok(demo.snapshot().turns.length > before);
    assert.equal(demo.snapshot().cos.status === "prompt", false);
    for (let i = 0; i < 150; i++) {
      t += 100;
      demo.tick();
    }
    assert.equal(demo.snapshot().cos.status, "prompt");
    assert.ok(demo.snapshot().cos.prompt?.some((l) => /Do you want to proceed/.test(l)));
    for (let i = 0; i < 320; i++) {
      t += 100;
      demo.tick();
    }
    assert.notEqual(demo.snapshot().cos.status, "prompt");
  });
});
