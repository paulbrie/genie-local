import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { type Box, MENU_MARGIN, placeMenu } from "./menu-place";

const pt = (x: number, y: number): Box => ({ x, y, w: 0, h: 0 });
const VIEW: Box = { x: 0, y: 0, w: 1000, h: 700 };

describe("placeMenu at the pointer", () => {
  it("opens down and right of the pointer where there's room", () => {
    assert.deepEqual(placeMenu(pt(100, 100), { w: 200, h: 300 }, VIEW), { left: 100, top: 100, maxHeight: null, maxWidth: null });
  });

  it("opens above the pointer near the bottom edge", () => {
    assert.deepEqual(placeMenu(pt(100, 600), { w: 200, h: 300 }, VIEW), { left: 100, top: 300, maxHeight: null, maxWidth: null });
  });

  it("opens left of the pointer near the right edge", () => {
    assert.deepEqual(placeMenu(pt(900, 100), { w: 200, h: 300 }, VIEW), { left: 700, top: 100, maxHeight: null, maxWidth: null });
  });

  it("opens up and left in the bottom-right corner", () => {
    assert.deepEqual(placeMenu(pt(990, 690), { w: 200, h: 300 }, VIEW), { left: 790, top: 390, maxHeight: null, maxWidth: null });
  });

  it("is moved in from the top-left corner's margin", () => {
    assert.deepEqual(placeMenu(pt(2, 3), { w: 200, h: 300 }, VIEW), { left: MENU_MARGIN, top: MENU_MARGIN, maxHeight: null, maxWidth: null });
  });

  it("is moved up to end at the bottom margin when it fits neither below nor above", () => {
    const p = placeMenu(pt(100, 350), { w: 200, h: 500 }, VIEW);
    assert.equal(p.top, 700 - MENU_MARGIN - 500);
    assert.equal(p.maxHeight, null);
  });

  it("the owner's screenshot: Home's menu (14 rows) low in a 628 px window is moved up, its last row inside", () => {
    const p = placeMenu(pt(350, 290), { w: 224, h: 489 }, { x: 0, y: 0, w: 698, h: 628 });
    assert.equal(p.top + 489, 628 - MENU_MARGIN);
    assert.equal(p.left, 350);
    assert.equal(p.maxHeight, null);
  });

  it("taller than the window: held at the margins, its height capped (it scrolls)", () => {
    assert.deepEqual(placeMenu(pt(100, 400), { w: 200, h: 900 }, VIEW), { left: 100, top: MENU_MARGIN, maxHeight: 700 - 2 * MENU_MARGIN, maxWidth: null });
  });

  it("a tiny window: capped across and down, inside", () => {
    const view = { x: 0, y: 0, w: 200, h: 150 };
    assert.deepEqual(placeMenu(pt(150, 120), { w: 224, h: 489 }, view), { left: MENU_MARGIN, top: MENU_MARGIN, maxHeight: 134, maxWidth: 184 });
  });

  it("a phone at 390 px: left of the pointer near the right edge, capped in a short window", () => {
    const view = { x: 0, y: 0, w: 390, h: 400 };
    assert.deepEqual(placeMenu(pt(300, 380), { w: 224, h: 489 }, view), { left: 76, top: MENU_MARGIN, maxHeight: 384, maxWidth: null });
  });

  it("keeps to the visible part of a phone's page (pinch-zoomed, or the keyboard up)", () => {
    const visual = { x: 50, y: 100, w: 400, h: 300 };
    assert.deepEqual(placeMenu(pt(300, 380), { w: 200, h: 150 }, visual), { left: 100, top: 230, maxHeight: null, maxWidth: null });
    // (the pointer at the visible part's top-left: moved in from it, not from the page's)
    assert.deepEqual(placeMenu(pt(52, 101), { w: 200, h: 150 }, visual), { left: 58, top: 108, maxHeight: null, maxWidth: null });
  });

  it("whatever the pointer and the size, it is inside the window, MENU_MARGIN from its edges", () => {
    const views = [VIEW, { x: 0, y: 0, w: 390, h: 844 }, { x: 0, y: 0, w: 320, h: 180 }, { x: 30, y: 60, w: 500, h: 400 }];
    for (const v of views) {
      for (let x = v.x; x <= v.x + v.w; x += 37) {
        for (let y = v.y; y <= v.y + v.h; y += 41) {
          for (const size of [{ w: 160, h: 72 }, { w: 224, h: 489 }, { w: 600, h: 1200 }]) {
            const p = placeMenu(pt(x, y), size, v);
            const w = p.maxWidth ?? size.w;
            const h = p.maxHeight ?? size.h;
            const at = `${JSON.stringify(v)} at ${x},${y} size ${size.w}x${size.h}`;
            assert.ok(p.left >= v.x + MENU_MARGIN && p.left + w <= v.x + v.w - MENU_MARGIN, `across: ${at}`);
            assert.ok(p.top >= v.y + MENU_MARGIN && p.top + h <= v.y + v.h - MENU_MARGIN, `down: ${at}`);
            assert.ok(h <= size.h && w <= size.w, `never grown: ${at}`);
          }
        }
      }
    }
  });
});

describe("placeMenu under a button", () => {
  const button = { x: 100, y: 10, w: 30, h: 30 };

  it("opens `offset` px under it, by its left edge", () => {
    assert.deepEqual(placeMenu(button, { w: 224, h: 300 }, VIEW, { offset: 4 }), { left: 100, top: 44, maxHeight: null, maxWidth: null });
  });

  it("by its right edge (align end)", () => {
    const right = { x: 900, y: 10, w: 30, h: 30 };
    assert.deepEqual(placeMenu(right, { w: 320, h: 200 }, VIEW, { align: "end", offset: 4 }), { left: 610, top: 44, maxHeight: null, maxWidth: null });
  });

  it("by its right edge on a phone where that runs off the left: moved in", () => {
    const b = { x: 150, y: 10, w: 30, h: 30 };
    const p = placeMenu(b, { w: 320, h: 200 }, { x: 0, y: 0, w: 390, h: 844 }, { align: "end", offset: 4 });
    assert.equal(p.left, MENU_MARGIN);
  });

  it("by its left edge near the right edge: lined up with its right edge instead", () => {
    const b = { x: 900, y: 10, w: 30, h: 30 };
    assert.equal(placeMenu(b, { w: 256, h: 200 }, VIEW, { offset: 2 }).left, 930 - 256);
  });

  it("over it near the bottom", () => {
    const low = { x: 100, y: 600, w: 30, h: 30 };
    assert.deepEqual(placeMenu(low, { w: 200, h: 300 }, VIEW, { offset: 4 }), { left: 100, top: 296, maxHeight: null, maxWidth: null });
  });

  it("fitting neither under nor over it: on the side with more room, capped, never over the button", () => {
    const mid = { x: 100, y: 300, w: 30, h: 30 };
    assert.deepEqual(placeMenu(mid, { w: 200, h: 500 }, VIEW, { offset: 4 }), { left: 100, top: 334, maxHeight: 358, maxWidth: null });
    const lower = { x: 100, y: 420, w: 30, h: 30 };
    assert.deepEqual(placeMenu(lower, { w: 200, h: 900 }, VIEW, { offset: 4 }), { left: 100, top: MENU_MARGIN, maxHeight: 408, maxWidth: null });
  });
});
