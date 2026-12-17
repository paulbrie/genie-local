// The page's half of the hang watch (hang-watch-core.ts says why): a worker of its own, a beat a second with what
// the page is doing, and a note for each long animation frame (at most one in LONG_FRAME_EVERY_MS). Started once a
// tab, by the terminal dock (which the root layout mounts once, not in a frame).
import { BASE_PATH } from "@/lib/config";
import {
  frameScripts,
  type HangContext,
  LONG_FRAME_EVERY_MS,
  LONG_FRAME_MS,
  pagePath,
  RECENT_S,
  sumRecent,
} from "@/lib/hang-watch-core";
import { takeTerminalStats } from "@/lib/terminal-bridge";

type Sample = { rx: number; msgs: number; maxMsg: number };

let started = false;

export function startHangWatch(): void {
  if (started || typeof window === "undefined" || typeof Worker === "undefined") return;
  started = true;
  const url = `${BASE_PATH}/api/client-hang`;
  let worker: Worker;
  try {
    worker = new Worker(new URL("./hang-worker.ts", import.meta.url), { type: "module" });
  } catch {
    return;
  }

  // The last RECENT_S seconds of each terminal's byte counts; the rest of a terminal as it is now.
  const recent = new Map<string, Sample[]>();
  let last: ReturnType<typeof takeTerminalStats> = [];
  const sample = () => {
    last = takeTerminalStats();
    const live = new Set(last.map((t) => t.name));
    for (const name of recent.keys()) if (!live.has(name)) recent.delete(name);
    for (const t of last) {
      const s = recent.get(t.name) ?? [];
      s.push({ rx: t.rx, msgs: t.msgs, maxMsg: t.maxMsg });
      if (s.length > RECENT_S) s.shift();
      recent.set(t.name, s);
    }
  };
  const context = (): HangContext => ({
    page: pagePath(location.pathname, BASE_PATH).slice(0, 200),
    uptimeS: Math.round(performance.now() / 1000),
    dpr: window.devicePixelRatio,
    terms: last.slice(0, 40).map((t) => ({ ...t, ...sumRecent(recent.get(t.name) ?? []) })),
  });

  worker.postMessage({ url, hidden: document.hidden, ctx: context() });
  setInterval(() => {
    sample();
    worker.postMessage({ hidden: document.hidden, ctx: context() });
  }, 1000);
  document.addEventListener("visibilitychange", () => worker.postMessage({ hidden: document.hidden, ctx: context() }));

  if (!PerformanceObserver.supportedEntryTypes?.includes("long-animation-frame")) return;
  let noted = -Infinity;
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      if (e.duration < LONG_FRAME_MS || performance.now() - noted < LONG_FRAME_EVERY_MS) continue;
      noted = performance.now();
      const scripts = frameScripts((e as PerformanceEntry & { scripts?: Parameters<typeof frameScripts>[0] }).scripts);
      void fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "long-frame", ms: Math.round(e.duration), ctx: context(), scripts }),
        keepalive: true,
      }).catch(() => {
        /* the log is best effort */
      });
    }
  }).observe({ type: "long-animation-frame" });
}
