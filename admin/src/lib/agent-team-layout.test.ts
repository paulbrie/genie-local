import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { formatDuration, formatTokens, LABEL_H, layoutTeam } from "./agent-team-layout";

const team = (advisors: number, workers: number) => [
  ...Array.from({ length: advisors }, (_, i) => ({ id: `adv${i}`, role: "advisor" as const })),
  ...Array.from({ length: workers }, (_, i) => ({ id: `w${i}`, role: "worker" as const })),
];

describe("agent team layout", () => {
  it("keeps every node and its label inside the stage, phone to desktop", () => {
    for (const [w, h] of [[340, 520], [390, 700], [768, 600], [1440, 800], [2000, 500]])
      for (const [a, k] of [[0, 1], [1, 2], [1, 6], [2, 12], [3, 30], [4, 0]]) {
        const l = layoutTeam(w, h, team(a, k));
        assert.equal(l.places.size, a + k);
        for (const [id, p] of l.places) {
          assert.ok(p.x - p.labelW / 2 >= 0 && p.x + p.labelW / 2 <= w, `${w}x${h} ${a}+${k} ${id} x=${p.x} w=${p.labelW}`);
          const top = p.above ? p.y - l.node / 2 - LABEL_H : p.y - l.node / 2;
          const bottom = p.above ? p.y + l.node / 2 : p.y + l.node / 2 + LABEL_H;
          assert.ok(top >= 0 && bottom <= h, `${w}x${h} ${a}+${k} ${id} y=${p.y} above=${p.above}`);
        }
      }
  });

  it("puts advisors on the inner ring, workers on the outer, none on the chief", () => {
    const l = layoutTeam(1200, 700, team(1, 3));
    assert.equal(l.places.get("adv0")?.ring, "inner");
    assert.equal(l.places.get("w0")?.ring, "outer");
    for (const p of l.places.values()) assert.ok(Math.hypot(p.x - l.cx, p.y - l.cy) > l.chief / 2 + l.node / 2);
    // (the one advisor is at the top: no worker straight behind it, its line running through the advisor)
    const angle = (id: string) => Math.atan2(l.places.get(id)!.y - l.cy, l.places.get(id)!.x - l.cx);
    for (const id of ["w0", "w1", "w2"]) {
      const gap = Math.abs(((angle(id) - angle("adv0") + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);
      assert.ok(gap > Math.PI / 6, `${id} ${gap}`);
    }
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
