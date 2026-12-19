"use client";

// A scrolling pane of the Chief of Staff page keeps its place when its size changes (a thread opened beside it, a
// column dragged, the window resized, a pane shown again) and when the page moves it among the columns (the layout
// switch puts the panes in another order in the page; an element moved there comes back scrolled to its top): at its
// end it stays at its end (a chat's newest message stays in sight); else the first piece in sight stays where it was.
// The place is noted at each scroll, and put back when the pane's box changes size (a ResizeObserver, before the paint)
// and after a move (`moved` changes: a layout effect, after the page's DOM changed and before the paint). A scroll the
// browser makes itself when the box changes size (its own scroll anchoring, or the end clamped, in a layout something
// forced before the observer runs) isn't noted: the place from before the change is the one put back.

import { useCallback, useLayoutEffect, useRef } from "react";

type Place = { end: boolean; anchor: Element | null; offset: number; top: number; w: number; h: number };

/** Within this of the end counts as the end (a fraction of a pixel left by zoom, a rounded height). */
const END_SLACK = 8;

/**
 * A callback ref for the scrolling element. `items`: a selector for the pieces held on to (messages, sections), searched
 * within it in the page's order. `moved`: a value that changes when the page moves the pane (the layout).
 */
export function useScrollKeeper(items: string, moved: unknown) {
  const el = useRef<HTMLElement | null>(null);
  const place = useRef<Place | null>(null);

  const note = useCallback(() => {
    const s = el.current;
    // (a pane not shown has no place to note: the one from before it went stays)
    if (!s || !s.isConnected || s.clientHeight === 0) return;
    const end = s.scrollHeight - s.scrollTop - s.clientHeight <= END_SLACK;
    let anchor: Element | null = null;
    let offset = 0;
    if (!end) {
      const top = s.getBoundingClientRect().top;
      for (const it of s.querySelectorAll(items)) {
        const r = it.getBoundingClientRect();
        if (r.height > 0 && r.bottom > top + 1) {
          anchor = it;
          offset = r.top - top;
          break;
        }
      }
    }
    place.current = { end, anchor, offset, top: s.scrollTop, w: s.clientWidth, h: s.clientHeight };
  }, [items]);

  // a scroll while the box is no longer the size noted is the browser's answer to the change, which restore() replaces
  const scrolled = useCallback(() => {
    const s = el.current;
    const p = place.current;
    if (s && p && (s.clientWidth !== p.w || s.clientHeight !== p.h)) return;
    note();
  }, [note]);

  const restore = useCallback(() => {
    const s = el.current;
    const p = place.current;
    if (!s || !p || !s.isConnected || s.clientHeight === 0) return;
    if (p.end) s.scrollTop = s.scrollHeight;
    else if (p.anchor?.isConnected && s.contains(p.anchor)) {
      const delta = p.anchor.getBoundingClientRect().top - s.getBoundingClientRect().top - p.offset;
      if (Math.abs(delta) >= 1) s.scrollTop += delta;
    } else s.scrollTop = p.top;
    note();
  }, [note]);

  const ref = useCallback(
    (node: HTMLElement | null) => {
      if (!node) return;
      el.current = node;
      note();
      node.addEventListener("scroll", scrolled, { passive: true });
      // (its first call, on observing, finds the place just noted: nothing moves)
      const ro = new ResizeObserver(restore);
      ro.observe(node);
      return () => {
        node.removeEventListener("scroll", scrolled);
        ro.disconnect();
        if (el.current === node) el.current = null;
      };
    },
    [note, scrolled, restore],
  );

  // after the page moved the pane (its box may well be the same size, so the observer can't be relied on for it)
  const first = useRef(true);
  useLayoutEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    restore();
  }, [moved, restore]);

  return ref;
}
