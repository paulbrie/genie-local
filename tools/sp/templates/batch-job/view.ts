// The job's progress, drawn under the command that started it (tui's inline mode): one bar for the whole, a line per
// worker, and what the keys do. Its last frame stays on the terminal when the job ends.

import { type AppOptions, drawMeter, drawSparkline, type Frame, type Key, matchesShortcut, text, truncate } from "tui";

import { line, type Plan, type Progress, span } from "./plan.ts";

export function progressView(name: string, get: () => Progress, p: Plan, cores: number, onStop: () => void, now = () => Date.now()): AppOptions {
  function view(frame: Frame) {
    const r = frame.rect;
    const s = get();
    const t = s.endedAt ?? now();
    const finished = s.done + s.failed;
    let x = text(frame, r.x, r.y, `${name} `, frame.theme.heading);
    const bar = Math.max(10, Math.min(40, r.columns - 60));
    drawMeter(frame, { x, y: r.y, columns: bar, rows: 1 }, s.total ? finished / s.total : 1, { style: s.failed ? { fg: 3 } : frame.theme.primary });
    x = text(frame, x + bar + 1, r.y, line(s, t), {}, r);
    if (s.perSecond.length > 1) drawSparkline(frame, { x: x + 1, y: r.y, columns: Math.max(0, r.columns - x - 1), rows: 1 }, s.perSecond, { style: frame.theme.muted });
    if (s.endedAt) {
      const how = `${s.stopping ? "stopped" : "done"} in ${span((s.endedAt - s.startedAt) / 1000)}${s.failed ? ` · ${s.failed} failed (below)` : ""}`;
      text(frame, r.x, r.y + 1, how, s.failed ? { fg: 3 } : frame.theme.success);
      return;
    }
    text(frame, r.x, r.y + 1, truncate(`${p.workers} worker${p.workers === 1 ? "" : "s"} at nice ${p.nice} (${cores} cores on the box)${s.stopping ? " · stopping: finishing what's running" : ""}`, r.columns, "…"), s.stopping ? { fg: 3 } : frame.theme.muted);
    s.running.forEach((w, i) => {
      if (r.y + 2 + i >= r.y + r.rows - 1) return;
      const label = w ? `${w.id}  ${span((t - w.since) / 1000)}` : "idle";
      text(frame, r.x, r.y + 2 + i, truncate(`  w${i + 1} ${label}`, r.columns, "…"), w ? {} : frame.theme.muted);
    });
    text(frame, r.x, r.y + r.rows - 1, s.stopping ? "" : "q stop (finishes what's running)", frame.theme.muted);
  }

  function keys(key: Key): boolean {
    if (matchesShortcut(key, "q") && !get().stopping) {
      onStop();
      return true;
    }
    return false;
  }

  return { view, keys };
}
