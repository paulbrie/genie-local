"use client";

// A pane's edge that resizes it, for the Chief of Staff page's chat on a desktop (the threads' rail, the thread beside
// the main chat, or the main chat beside the thread in the middle): drag it (pointer capture; no text selected meanwhile), arrows by 16 px, Home and End to the bounds,
// a double click back to the default. The width is a CSS variable on the chat's grid, set as the pointer moves, so
// nothing re-renders while dragging; remembered per person in this browser and put back before the first paint (the
// chat is drawn in the browser only, once its data came). The bounds follow the window: the middle column keeps room.
// The admin had no resizable pane to reuse (the terminal dock's windows use CSS `resize`); chief-chat.css draws it.

import { useEffect, useLayoutEffect, useRef } from "react";

export const PANE_STEP = 16;
/** what the middle column (the main chat, or the thread in the middle) keeps when the panes beside it grow */
export const MAIN_MIN = 360;

export type PaneSpec = {
  /** the CSS variable on the grid holding the pane's width */
  cssVar: string;
  /** localStorage key (per person) */
  storageKey: string;
  min: number;
  /** the largest the pane may be now, given the grid's width (in px) */
  max: (grid: HTMLElement) => number;
  /** which of the pane's edges the handle is on: dragging right widens a pane on the left (edge "right") */
  edge: "right" | "left";
  label: string;
};

/** A width as kept: a whole number of pixels, or null. */
export function storedWidth(raw: string | null): number | null {
  const n = Number(raw);
  return raw !== null && Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

export const clampWidth = (w: number, min: number, max: number) => Math.round(Math.min(Math.max(w, min), Math.max(min, max)));

/**
 * The handle, inside the pane it resizes (positioned on its edge by `.chf-resize[data-edge]`), within the grid marked
 * `data-pane-grid`: found from the handle itself, whose own element is there before its first layout effect (a
 * parent's ref is not yet).
 */
export function PaneHandle({ spec, controls }: { spec: PaneSpec; controls: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const gridOf = () => ref.current?.closest<HTMLElement>("[data-pane-grid]") ?? null;
  // (the bounds are read once when a drag starts: a move only sets the variable, never reads the layout back)
  const drag = useRef<{ x: number; w: number; id: number; max: number } | null>(null);

  const pane = () => ref.current?.parentElement ?? null;
  const say = (w: number, max: number) => {
    const el = ref.current;
    if (!el) return;
    el.setAttribute("aria-valuenow", String(Math.round(w)));
    el.setAttribute("aria-valuemax", String(Math.max(spec.min, Math.round(max))));
  };
  const apply = (w: number, keep: boolean, max?: number) => {
    const g = gridOf();
    if (!g) return;
    const top = max ?? spec.max(g);
    const v = clampWidth(w, spec.min, top);
    g.style.setProperty(spec.cssVar, `${v}px`);
    say(v, top);
    if (keep) localStorage.setItem(spec.storageKey, String(v));
  };
  const end = () => {
    if (!drag.current) return;
    drag.current = null;
    document.documentElement.removeAttribute("data-pane-resizing");
  };

  // what this person left, before the first paint; kept within the bounds as the window changes (never stored then)
  useLayoutEffect(() => {
    const g = gridOf();
    if (!g) return;
    const fit = () => {
      const w = storedWidth(localStorage.getItem(spec.storageKey));
      if (w !== null) apply(w, false);
      else say(pane()?.getBoundingClientRect().width ?? spec.min, spec.max(g));
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(g);
    return () => ro.disconnect();
    // (spec is the caller's constant for a mount)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spec.storageKey]);

  // a drag ended by the page going leaves nothing behind
  useEffect(() => () => document.documentElement.removeAttribute("data-pane-resizing"), []);

  return (
    <div
      ref={ref}
      className="chf-resize"
      data-edge={spec.edge}
      role="separator"
      aria-orientation="vertical"
      aria-label={spec.label}
      aria-controls={controls}
      aria-valuemin={spec.min}
      tabIndex={0}
      title="Drag to resize; double-click for the default width"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        const p = pane();
        const g = gridOf();
        if (!p || !g) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, w: p.getBoundingClientRect().width, id: e.pointerId, max: spec.max(g) };
        // (no text selected, no iframe or terminal taking the pointer, the cursor kept while dragging: chief-chat.css)
        document.documentElement.setAttribute("data-pane-resizing", "");
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d || d.id !== e.pointerId) return;
        const dx = (e.clientX - d.x) * (spec.edge === "right" ? 1 : -1);
        apply(d.w + dx, false, d.max);
      }}
      onPointerUp={(e) => {
        const d = drag.current;
        if (!d || d.id !== e.pointerId) return;
        const p = pane();
        if (p) localStorage.setItem(spec.storageKey, String(Math.round(p.getBoundingClientRect().width)));
        e.currentTarget.releasePointerCapture(e.pointerId);
        end();
      }}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onDoubleClick={() => {
        localStorage.removeItem(spec.storageKey);
        gridOf()?.style.removeProperty(spec.cssVar);
        requestAnimationFrame(() => {
          const g = gridOf();
          if (g) say(pane()?.getBoundingClientRect().width ?? spec.min, spec.max(g));
        });
      }}
      onKeyDown={(e) => {
        const p = pane();
        const g = gridOf();
        if (!p || !g) return;
        const w = p.getBoundingClientRect().width;
        const toward = spec.edge === "right" ? 1 : -1;
        let next: number | null = null;
        if (e.key === "ArrowRight") next = w + PANE_STEP * toward;
        else if (e.key === "ArrowLeft") next = w - PANE_STEP * toward;
        else if (e.key === "Home") next = spec.min;
        else if (e.key === "End") next = spec.max(g);
        if (next === null) return;
        e.preventDefault();
        apply(next, true);
      }}
    />
  );
}
