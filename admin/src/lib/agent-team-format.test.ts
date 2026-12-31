import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { distinctLabels, formatDuration, formatTokens } from "./agent-team-format";

describe("agent team labels and numbers", () => {
  it("tells apart labels whose titles read alike", () => {
    const goal = "Goal: we are evaluating how accurately vision models read the gauges";
    const labels = distinctLabels([
      { title: `${goal} in set A (the boiler room).`, startedAt: "2026-12-14T20:00:00Z" },
      { title: "Fix the README.", startedAt: "2026-12-14T20:01:00Z" },
      { title: `${goal} in set B (the pumping station).`, startedAt: "2026-12-14T20:02:00Z" },
      { title: "Review the plan.", startedAt: "2026-12-14T20:09:00Z" },
      { title: "Review the plan.", startedAt: "2026-12-14T20:03:00Z" },
    ]);
    assert.deepEqual(labels, [
      "Goal: we … set A (the boiler room).",
      "Fix the README.",
      "Goal: we … set B (the pumping station).",
      "#2 Review the plan.",
      "#1 Review the plan.",
    ]);
    // titles that only share their start keep their own
    assert.deepEqual(distinctLabels([{ title: "Extract the tickets", startedAt: null }, { title: "Extract the routes", startedAt: null }]), [
      "Extract the tickets",
      "Extract the routes",
    ]);
  });

  it("formats durations and token counts", () => {
    assert.equal(formatDuration(45_000), "45s");
    assert.equal(formatDuration(252_000), "4m 12s");
    assert.equal(formatDuration(3_780_000), "1h 03m");
    assert.equal(formatDuration(null), "—");
    assert.equal(formatTokens(980), "980");
    assert.equal(formatTokens(12_345), "12k");
    assert.equal(formatTokens(1_234), "1.2k");
    assert.equal(formatTokens(1_200_000), "1.2M");
  });
});
