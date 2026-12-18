/**
 * Where a hand-made menu goes (ui/menu-layer.tsx, MenuLayer): pure, so it's tested. Every menu opened at the pointer
 * (a right-click) or under a button goes through it, so none runs past the window's edges: opened at the pointer,
 * down and right of it; where the window ends below, above it; where neither has room, moved in until it fits,
 * MENU_MARGIN from the window's edge; and taller than the window, held MENU_MARGIN from its top and bottom, its height
 * capped (it scrolls inside). The same across: right of the pointer, else left of it, else moved in; wider than the
 * window, capped. Under a button the same, but rather than cover the button it goes on the side with more room, its
 * height capped to that. All in the coordinates `position: fixed` uses (the layout viewport's, as clientX and
 * getBoundingClientRect), the viewport being what's visible of it (the visual viewport on a phone, pinch-zoomed or
 * with the keyboard up).
 */

export type Box = { x: number; y: number; w: number; h: number };

export type MenuPlace = {
  left: number;
  top: number;
  /** its height capped (it scrolls inside), or null: as tall as it is */
  maxHeight: number | null;
  /** its width capped, or null */
  maxWidth: number | null;
};

/** Kept between a menu and the window's edges. */
export const MENU_MARGIN = 8;

/**
 * A menu of `size` (as it is drawn, uncapped) opened at `at`: a point (w and h 0: the pointer) or a button's box, the
 * menu `offset` px under it (or over it) and lined up with its left edge (`align: "start"`) or its right edge
 * (`"end"`; at a point, either is the point). `viewport`: what's visible.
 */
export function placeMenu(
  at: Box,
  size: { w: number; h: number },
  viewport: Box,
  { align = "start", offset = 0, margin = MENU_MARGIN }: { align?: "start" | "end"; offset?: number; margin?: number } = {},
): MenuPlace {
  const point = at.w === 0 && at.h === 0;
  const lo = { x: viewport.x + margin, y: viewport.y + margin };
  const hi = { x: viewport.x + viewport.w - margin, y: viewport.y + viewport.h - margin };
  const roomW = Math.max(0, hi.x - lo.x);
  const roomH = Math.max(0, hi.y - lo.y);

  // Down: under it, else over it, else (a point) moved up to fit or (a button) on the side with more room, capped.
  let top: number;
  let maxHeight: number | null = null;
  const below = at.y + at.h + offset;
  const above = at.y - offset - size.h;
  if (below + size.h <= hi.y && below >= lo.y) top = below;
  else if (above >= lo.y && above + size.h <= hi.y) top = above;
  else if (point && size.h <= roomH) top = Math.min(Math.max(below, lo.y), hi.y - size.h);
  else if (point) {
    top = lo.y;
    maxHeight = roomH;
  } else {
    const roomBelow = Math.max(0, hi.y - below);
    const roomAbove = Math.max(0, at.y - offset - lo.y);
    maxHeight = Math.max(roomBelow, roomAbove);
    top = roomBelow >= roomAbove ? below : at.y - offset - maxHeight;
  }

  // Across: its edge on the point or the button's (`align`), else the other way, else moved in; capped when wider.
  let left: number;
  let maxWidth: number | null = null;
  const first = align === "start" ? at.x : at.x + at.w - size.w;
  const other = point ? at.x - size.w : align === "start" ? at.x + at.w - size.w : at.x;
  if (size.w > roomW) {
    left = lo.x;
    maxWidth = roomW;
  } else if (first >= lo.x && first + size.w <= hi.x) left = first;
  else if (other >= lo.x && other + size.w <= hi.x) left = other;
  else left = Math.min(Math.max(first, lo.x), hi.x - size.w);

  return { left, top, maxHeight, maxWidth };
}
