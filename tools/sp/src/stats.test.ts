import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createTestApp } from "tui";

import { drawStats, memDetail, pct, serviceLine, serviceState, statsLayout, type StatsData, statsRows } from "./stats.ts";

const G = 1024 ** 3;
const svc = (unit: string, active: string) => ({ unit: `${unit}.service`, active });
const words = (line: ReturnType<typeof serviceLine>) => line.map((seg) => seg.map((s) => s.text).join(""));

describe("the box's block", () => {
  it("lays its parts out to fit, the graphs taking what's left, side by side when there's room", () => {
    for (let w = 30; w <= 300; w++) {
      const L = statsLayout(w);
      const used = L.label + L.value + L.bar + 2 + (L.detail ? L.detail + 2 : 0) + (L.side ? 1 + 2 * L.graph + 3 : L.graph);
      assert.ok(used <= w, `${w} columns: ${used} used`);
    }
    assert.equal(statsLayout(120).side, true);
    assert.equal(statsLayout(100).side, false);
    assert.ok(statsLayout(80).graph >= 8);
    assert.equal(statsLayout(80).detail, 16);
    assert.equal(statsLayout(45).detail, 0);
  });

  it("says a share in four columns, whatever it is", () => {
    assert.equal(pct(7.4), "  7%");
    assert.equal(pct(39.6), " 40%");
    assert.equal(pct(100), "100%");
    assert.equal(pct(130), "100%");
    assert.equal(pct(-3), "  0%");
    assert.equal(memDetail({ total: 32 * G, available: 8 * G }, 30), "24G of 32G · 8.0G free");
    assert.equal(memDetail({ total: 32 * G, available: 8 * G }, 16), "24G of 32G");
  });

  it("names a service down first, quiet ones running, and admin-dev off as it's meant to be", () => {
    const list = [svc("admin", "active"), svc("admin-dev", "inactive"), svc("nginx", "failed"), svc("docker", "inactive"), svc("code-server", "activating")];
    assert.equal(serviceState(list[1]), "off");
    assert.equal(serviceState(list[3]), "down");
    assert.deepEqual(words(serviceLine(list, 200)), ["✗ nginx failed", "✗ docker down", "◐ code-server starting", "● admin", "○ admin-dev off"]);
    // narrower: the running ones counted, then the ones off too; trouble always named
    assert.deepEqual(words(serviceLine(list, 78)), ["✗ nginx failed", "✗ docker down", "◐ code-server starting", "● 1 up", "○ admin-dev off"]);
    assert.deepEqual(words(serviceLine(list, 40)), ["✗ nginx failed", "✗ docker down", "◐ code-server starting", "● 1 up", "○ 1 off"]);
  });

  const data = (o: Partial<StatsData> = {}): StatsData => ({
    cpu: 47,
    perCore: [90, 10, 5, 0],
    cores: 4,
    mem: { total: 32 * G, available: 8 * G, swapTotal: 0, swapFree: 0 },
    disk: { size: 100 * G, used: 83 * G, free: 17 * G },
    services: [svc("admin", "active")],
    cpuSamples: [],
    memSamples: [],
    now: 1_000_000,
    ...o,
  });
  const draw = (columns: number, d: StatsData) =>
    createTestApp({ columns, rows: statsRows(d), view: (frame) => drawStats(frame, { x: 0, y: 0, columns, rows: statsRows(d) }, d) }).screen();

  it("shows swap only when there is some", () => {
    assert.equal(statsRows(data()), 5);
    assert.doesNotMatch(draw(120, data()).join("\n"), /SWAP/);
    const swap = data({ mem: { total: 32 * G, available: 8 * G, swapTotal: 8 * G, swapFree: 6 * G } });
    assert.equal(statsRows(swap), 6);
    assert.match(draw(120, swap)[2], /^SWAP  25% ━+╸?─+ +2\.0G of 8\.0G/);
  });

  it("reads in a line a row: name, share, bar, what it is; the graphs say they're collecting until they can", () => {
    const s = draw(120, data());
    assert.match(s[0], /^CPU   47% ━+╸?─+ {2}[▁-█ ]{4} 4 cores/);
    assert.match(s[1], /^MEM   75% ━+╸?─+ {2}24G of 32G · 8\.0G free/);
    assert.match(s[2], /^DISK  83% ━+╸?─+ {2}17G free of 100G/);
    assert.match(s[1], /collecting… +collecting…/);
    assert.match(s[2], /CPU 10 min ago +now +MEM 10 min ago +now$/);
    assert.match(s[3], /^● admin$/);
    // every part keeps its place whatever the numbers: nothing moves
    for (const cpu of [0, 5, 100]) {
      const other = draw(120, data({ cpu }));
      assert.equal(other[0].indexOf("4 cores"), s[0].indexOf("4 cores"));
      assert.equal(other[1].indexOf("collecting"), s[1].indexOf("collecting"));
    }
  });

  it("draws its history from the right as it comes, without the words once full", () => {
    const now = 1_000_000;
    const samples = Array.from({ length: 300 }, (_, i) => ({ t: now - i * 2000, v: 50, ms: 2000 }));
    const s = draw(120, data({ cpuSamples: samples, memSamples: samples, now }));
    assert.doesNotMatch(s.join("\n"), /collecting/);
    assert.match(s[1], /[▁-█]{20,}/);
  });

  it("keeps to a narrow screen", () => {
    const s = draw(45, data());
    for (const line of s) assert.ok(line.length <= 45);
    assert.match(s[2], /^DISK  83% ━+╸?─+ {2}17G free$/);
  });
});
