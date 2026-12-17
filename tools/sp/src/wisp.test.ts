// The wisp (wisp.ts): the mark's outline and eyes at every size, the same box at every moment, the moods, and when it
// draws again.

import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";

import {
  bitmap,
  createWisp,
  fit,
  frame,
  glyphGrid,
  holes,
  MOOD_COLOR,
  MOODS,
  moodOf,
  nextChange,
  pegged,
  pose,
  REST,
  STEP,
  WISP_BODY,
  WISP_EYES,
  type Mood,
  type Reading,
  type WispArt,
} from "./wisp.ts";

const SIZES = [2, 3, 4, 5, 6, 8, 12];
const text = (a: WispArt) => a.cells.map((l) => l.map((c) => (c.inverse ? `[${c.ch}]` : c.ch)).join("")).join("\n");
const eyes = (rows: number, p = REST) => holes(bitmap(glyphGrid(p, rows))).length;
const box = (over: Partial<Reading> = {}): Reading => ({ cpu: 5, mem: 30, disk: 50, load: 1, cores: 16, down: 0, ...over });

describe("the art", () => {
  it("is the admin's mark: the same outline and eyes", () => {
    const brand = fs.readFileSync(new URL("../../../admin/src/brand/spiridus.ts", import.meta.url), "utf8");
    assert.ok(brand.includes(WISP_BODY), "the body's path");
    for (const e of WISP_EYES) assert.match(brand, new RegExp(`${e.cx}[^\\d].*${e.cy}`), `an eye at ${e.cx},${e.cy}`);
  });

  it("is drawn in block elements only, one column each", () => {
    for (const rows of [2, 3, 4, 8])
      for (const mood of MOODS)
        for (let t = 0; t < 4000; t += 250)
          for (const line of frame(t, mood, rows).cells)
            for (const c of line) assert.ok(c.ch === " " || (c.ch.codePointAt(0)! >= 0x2580 && c.ch.codePointAt(0)! <= 0x259f), `${c.ch} at ${rows} rows`);
  });

  it("keeps one box at every size, mood and moment", () => {
    for (const rows of SIZES) {
      const { columns } = fit(rows);
      for (const mood of MOODS)
        for (let t = 0; t < 6000; t += rows > 5 ? 500 : STEP) {
          const a = frame(t, mood, rows);
          assert.equal(a.rows, rows);
          assert.equal(a.columns, columns);
          assert.equal(a.cells.length, rows);
          for (const line of a.cells) assert.equal(line.length, columns);
        }
    }
  });

  it("is taller than wide, about as the mark is", () => {
    for (const rows of SIZES) assert.ok(fit(rows).columns >= rows && fit(rows).columns <= rows * 2, `${rows} rows`);
  });

  it("has its two eyes from three rows up, at rest and at every open-eyed moment of every mood", () => {
    for (const rows of [3, 4, 5, 6, 8, 12]) {
      assert.equal(eyes(rows), 2, `${rows} rows at rest`);
      for (const mood of MOODS)
        for (let t = 0; t < 12_000; t += STEP) {
          const p = pose(t, mood);
          if (p.openL > 0.5 && p.openR > 0.5) assert.equal(eyes(rows, p), 2, `${rows} rows, ${mood} at ${t}`);
        }
    }
  });

  it("shuts them when it blinks", () => {
    for (const rows of [3, 4, 5]) assert.equal(eyes(rows, { ...REST, openL: 0.1, openR: 0.1 }), 0, `${rows} rows`);
    const calm = Array.from({ length: 80 }, (_, i) => pose(i * STEP, "calm"));
    assert.ok(calm.some((p) => p.openL < 0.5), "calm blinks within 10 s");
    assert.ok(calm.filter((p) => p.openL < 0.5).length <= 4, "and only now and then");
  });

  it("is the same drawing for the same moment", () => {
    for (const mood of MOODS)
      for (const t of [0, 640, 2500, 7333, 99_999]) assert.equal(text(frame(t, mood, 4)), text(frame(t, mood, 4)));
    const w = createWisp(3);
    assert.equal(text(w.art(1234)), text(frame(1234, "calm", 3)));
  });
});

describe("the moods", () => {
  it("are read by sp's thresholds", () => {
    assert.equal(moodOf(box()), "calm");
    assert.equal(moodOf(box({ cpu: 25 })), "busy");
    assert.equal(moodOf(box({ cpu: 80 })), "strained");
    assert.equal(moodOf(box({ mem: 78 })), "strained");
    assert.equal(moodOf(box({ cpu: 95 })), "worried");
    assert.equal(moodOf(box({ mem: 91 })), "worried");
    assert.equal(moodOf(box({ disk: 92 })), "worried");
    assert.equal(moodOf(box({ load: 17 })), "worried");
    assert.equal(moodOf(box({ down: 1 })), "worried");
    // the disk at 83 % (yellow in sp's bars) doesn't make it strained: it would be, for weeks
    assert.equal(moodOf(box({ disk: 83 })), "calm");
  });

  it("don't flap on the line between calm and busy", () => {
    assert.equal(moodOf(box({ cpu: 17 }), "calm"), "calm");
    assert.equal(moodOf(box({ cpu: 17 }), "busy"), "busy");
    assert.equal(moodOf(box({ cpu: 12 }), "busy"), "calm");
  });

  it("know when the box is pegged", () => {
    assert.equal(pegged(box()), false);
    assert.equal(pegged(box({ cpu: 93 })), true);
    assert.equal(pegged(box({ load: 20 })), true);
  });

  it("colour it only when something is wrong", () => {
    const fg = (mood: Mood) => new Set(frame(0, mood, 4).cells.flat().filter((c) => c.ch !== " ").map((c) => c.fg));
    assert.deepEqual([...fg("calm")], ["default"]);
    assert.deepEqual([...fg("busy")], ["default"]);
    assert.deepEqual([...fg("strained")], [MOOD_COLOR.strained]);
    assert.deepEqual([...fg("worried")], [MOOD_COLOR.worried]);
  });

  it("change softly: the new colour rises from the base, the old one gone after the change", () => {
    const w = createWisp(4);
    w.set("worried", 1000);
    const early = w.art(1250);
    const ink = (r: number) => early.cells[r].filter((c) => c.ch !== " ").map((c) => c.fg);
    assert.ok(ink(3).every((c) => c === MOOD_COLOR.worried), "the bottom row first");
    assert.ok(ink(0).every((c) => c === "default"), "the top row still as it was");
    const late = w.art(3000);
    assert.ok(late.cells.flat().every((c) => c.ch === " " || c.fg === MOOD_COLOR.worried));
  });

  it("wink once, with relief, when trouble is over", () => {
    const w = createWisp(4);
    w.set("worried", 0);
    w.set("calm", 5000);
    // no blink falls in this second (calm blinks at 2.5 s, then every 7 s): an eye shut is the wink
    const drawn = Array.from({ length: 8 }, (_, i) => holes(bitmap(w.art(5000 + i * STEP).cells)).length);
    assert.ok(drawn.includes(1), `one eye shut a moment: ${drawn}`);
    assert.equal(drawn.at(-1), 2, "and open again");
    assert.equal(holes(bitmap(frame(5250, "calm", 4).cells)).length, 2, "calm with no change before it doesn't wink");
  });
});

describe("when it draws again", () => {
  it("not before its cells change, and then at once", () => {
    for (const mood of MOODS)
      for (const rows of [3, 4]) {
        let t = 0;
        for (let n = 0; n < 12; n++) {
          const next = nextChange(t, mood, rows);
          assert.ok(Number.isFinite(next) && next > t, `${mood} ${rows} after ${t}`);
          for (let u = Math.floor(t / STEP) * STEP + STEP; u < next; u += STEP) assert.equal(text(frame(u, mood, rows)), text(frame(t, mood, rows)), `${mood} unchanged at ${u}`);
          assert.notEqual(text(frame(next, mood, rows)), text(frame(t, mood, rows)));
          t = next;
        }
      }
  });

  it("rests for seconds when calm", () => {
    assert.ok(nextChange(0, "calm", 3) >= 2000);
  });

  it("never, held still", () => {
    for (const mood of MOODS) {
      assert.equal(nextChange(0, mood, 4, { still: true }), Number.POSITIVE_INFINITY);
      assert.equal(text(frame(0, mood, 4, { still: true })), text(frame(5555, mood, 4, { still: true })));
    }
    assert.notEqual(text(frame(0, "worried", 4, { still: true })), text(frame(0, "calm", 4, { still: true })), "worried looks aside");
  });
});
