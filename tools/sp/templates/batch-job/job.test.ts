// The harness's pure parts, and its progress screen on a screen of its own (tui's createTestApp).
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createTestApp } from "tui";

import { eta, line, plan, type Progress, rate } from "./plan.ts";
import { progressView } from "./view.ts";

describe("the plan", () => {
  it("takes half the cores and nice 10 unless told, never more workers than items", () => {
    assert.deepEqual(plan([], {}, 16, 1000, true), { workers: 8, nice: 10, tui: true });
    assert.deepEqual(plan(["--workers", "3", "--nice", "19"], {}, 16, 1000, true), { workers: 3, nice: 19, tui: true });
    assert.equal(plan([], { WORKERS: "2" }, 16, 1000, true).workers, 2);
    assert.equal(plan([], {}, 16, 3, true).workers, 3);
    assert.equal(plan([], {}, 1, 10, true).workers, 1);
    assert.equal(plan(["--workers", "zero"], {}, 4, 10, true).workers, 2);
  });

  it("draws progress only on a terminal, and not with --no-tui", () => {
    assert.equal(plan([], {}, 4, 10, false).tui, false);
    assert.equal(plan(["--no-tui"], {}, 4, 10, true).tui, false);
  });
});

const progress = (o: Partial<Progress> = {}): Progress => ({
  total: 100,
  done: 40,
  failed: 2,
  startedAt: 0,
  perSecond: [5, 5, 5, 5],
  running: [{ id: "item-43", since: 9_000 }, null],
  stopping: false,
  endedAt: null,
  ...o,
});

describe("the progress", () => {
  it("works out the rate and what's left", () => {
    const p = progress();
    assert.equal(rate(p, 10_000), 5);
    assert.equal(eta(p, 10_000), 58 / 5);
    assert.equal(eta(progress({ perSecond: [0] }), 1000), null);
    assert.equal(line(p, 10_000), "42/100 (42%) · 5.0/s · ETA 12s · 2 failed");
  });

  it("draws a bar, the workers, and stops on q", () => {
    let stopped = false;
    const p = progress();
    const t = createTestApp({
      columns: 100,
      rows: 5,
      ...progressView("job", () => p, { workers: 2, nice: 10, tui: true }, 16, () => (stopped = true), () => 10_000),
    });
    const s = t.screen().join("\n");
    assert.match(s, /^job .*42\/100 \(42%\) · 5\.0\/s · ETA 12s · 2 failed/);
    assert.match(s, /2 workers at nice 10 \(16 cores on the box\)/);
    assert.match(s, /w1 item-43 {2}1s/);
    assert.match(s, /w2 idle/);
    t.press("q");
    assert.equal(stopped, true);
  });

  it("says how it went once it's over", () => {
    const p = progress({ done: 98, failed: 2, endedAt: 64_000 });
    const t = createTestApp({ columns: 100, rows: 5, ...progressView("job", () => p, { workers: 2, nice: 10, tui: true }, 16, () => {}) });
    const s = t.screen().join("\n");
    assert.match(s, /100\/100 \(100%\)/);
    assert.match(s, /done in 1m04s · 2 failed \(below\)/);
    assert.doesNotMatch(s, /q stop/);
  });
});
