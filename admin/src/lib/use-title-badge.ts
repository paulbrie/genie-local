"use client";

import { useEffect, useRef } from "react";

import { badgedTitle, iconLabel, plainTitle } from "@/lib/title-badge";

/** Where a favicon link's own address is kept while it shows the badge. */
const ORIGINAL = "data-spiridus-href";

const iconLinks = () => [...document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]')];

/** The favicon with the count drawn on it (a PNG data URL), or null when it can't be drawn (the title says it alone). */
async function drawBadge(src: string, count: number): Promise<string | null> {
  try {
    const img = new Image();
    img.decoding = "async";
    img.src = src;
    await img.decode();
    const size = 64;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const c = canvas.getContext("2d");
    if (!c) return null;
    c.drawImage(img, 0, 0, size, size);
    const label = iconLabel(count);
    const r = label.length > 1 ? 21 : 18;
    c.beginPath();
    c.arc(size - r, r, r, 0, Math.PI * 2);
    c.fillStyle = "#dc2626";
    c.fill();
    c.lineWidth = 4;
    c.strokeStyle = "#ffffff";
    c.stroke();
    c.fillStyle = "#ffffff";
    c.font = `bold ${label.length > 1 ? 24 : 28}px system-ui, sans-serif`;
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.fillText(label, size - r, r + 1);
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  }
}

/**
 * Shows a count in the browser tab: "(3) <title>" and a red badge on the favicon, both put back as they were at 0. The
 * root layout's metadata sets the one title every page has; Next may write it again on a navigation, so a watch on the
 * document's head puts the count back in front whenever the title loses it (and on a favicon link that comes back).
 * Called once, by the sidebar (every admin page; not a page in a frame, which has none).
 */
export function useTitleBadge(count: number) {
  const want = useRef(count);
  const drawn = useRef<{ count: number; url: string | null } | null>(null);

  useEffect(() => {
    want.current = count;
    let alive = true;
    const apply = async () => {
      const n = want.current;
      // (only a title the page has: written with none, document.title makes a <title> of its own, which then hides the
      // one Next puts in after a navigation; empty, between two pages, there's nothing to put a count on)
      if (document.querySelector("head title") && document.title !== badgedTitle(document.title, n)) document.title = badgedTitle(document.title, n);
      const links = iconLinks();
      if (n <= 0) {
        for (const l of links) {
          const was = l.getAttribute(ORIGINAL);
          if (was !== null) {
            l.removeAttribute(ORIGINAL);
            if (l.href !== was) l.href = was;
          }
        }
        return;
      }
      const first = links[0];
      if (!first) return;
      const src = first.getAttribute(ORIGINAL) ?? first.href;
      if (!drawn.current || drawn.current.count !== n) drawn.current = { count: n, url: await drawBadge(src, n) };
      const url = drawn.current.url;
      if (!alive || !url || want.current !== n) return;
      for (const l of iconLinks()) {
        if (l.getAttribute(ORIGINAL) === null) l.setAttribute(ORIGINAL, l.href);
        if (l.href !== url) l.href = url;
      }
    };
    void apply();
    // the title or the icons written again (a navigation): the count back in front
    let queued = false;
    const watch = new MutationObserver(() => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        const n = want.current;
        const titleOk = document.title === badgedTitle(document.title, n);
        const iconsOk = n <= 0 || iconLinks().every((l) => l.getAttribute(ORIGINAL) !== null);
        if (!titleOk || !iconsOk) void apply();
      });
    });
    watch.observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["href"] });
    return () => {
      alive = false;
      watch.disconnect();
    };
  }, [count]);

  // gone (signed out, the sidebar unmounted): the tab as it was
  useEffect(
    () => () => {
      document.title = plainTitle(document.title);
      for (const l of iconLinks()) {
        const was = l.getAttribute(ORIGINAL);
        if (was !== null) {
          l.removeAttribute(ORIGINAL);
          l.href = was;
        }
      }
    },
    [],
  );
}
