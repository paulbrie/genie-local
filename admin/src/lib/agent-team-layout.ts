/**
 * Where the Agents overlay (agent-team-overlay.tsx) draws a session's team: the chief of staff (the session) at the
 * centre, its advisors on an inner ring, its workers on the outer one, every node and its label kept inside the stage
 * whatever its width. Pure, and safe for the browser (the transcript side is agent-team-core.ts, server-only).
 */

/** `above`: its label goes over it (a node in the upper half: labels point away from the chief, clear of the rings) */
export type TeamPlace = { x: number; y: number; ring: "inner" | "outer"; labelW: number; above: boolean };
export type TeamLayout = {
  cx: number;
  cy: number;
  /** the stage's height */
  h: number;
  /** a node's and the chief's diameters */
  node: number;
  chief: number;
  inner: { rx: number; ry: number } | null;
  outer: { rx: number; ry: number } | null;
  places: Map<string, TeamPlace>;
};

/** the height under a node its label takes (two lines of title, a line of model and time, a line of what it does) */
export const LABEL_H = 72;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Ramanujan's approximation of an ellipse's perimeter. */
export function ellipsePerimeter(rx: number, ry: number): number {
  return Math.PI * (3 * (rx + ry) - Math.sqrt((3 * rx + ry) * (rx + 3 * ry)));
}

/** n angles (radians) evenly round, the first at the top, turned by `phase` steps (0..1). */
function angles(n: number, phase: number): number[] {
  const step = (2 * Math.PI) / Math.max(1, n);
  return Array.from({ length: n }, (_, i) => -Math.PI / 2 + (i + phase) * step);
}

/** The turn of the workers' ring that keeps them farthest from the advisors' angles (so no line runs through one). */
function workersPhase(nWorkers: number, advisorAngles: number[]): number {
  if (!advisorAngles.length || !nWorkers) return advisorAngles.length ? 0.5 : 0;
  let best = 0, bestGap = -1;
  for (let k = 0; k < 24; k++) {
    const phase = k / 24;
    let gap = Infinity;
    for (const a of angles(nWorkers, phase))
      for (const b of advisorAngles) {
        const d = Math.abs(((a - b + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);
        gap = Math.min(gap, d);
      }
    if (gap > bestGap + 1e-9) [best, bestGap] = [phase, gap];
  }
  return best;
}

export function layoutTeam(w: number, h: number, agents: { id: string; role: "advisor" | "worker" }[]): TeamLayout {
  const node = Math.round(clamp(Math.min(w, h) * 0.085, 40, 60));
  const chief = Math.round(node * 1.45);
  const maxLabel = clamp(w * 0.24, 84, 156);
  const padX = maxLabel / 2 + 6;
  // (a label above a node in the upper half, below one in the lower: the same room at both ends)
  const padY = node / 2 + LABEL_H + 8;
  const cx = w / 2;
  const cy = h / 2;
  const advisors = agents.filter((a) => a.role === "advisor");
  const workers = agents.filter((a) => a.role !== "advisor");

  const outerR = { rx: Math.max(node, w / 2 - padX), ry: Math.max(node, h / 2 - padY) };
  // (the inner ring hugs the chief, clear of it and of its label below it; with no workers, the advisors take the room)
  const scale = workers.length ? 0.45 : 0.8;
  const innerR = {
    rx: Math.min(Math.max(chief / 2 + node / 2 + 26, outerR.rx * scale), outerR.rx * 0.85),
    ry: Math.min(Math.max(chief / 2 + node / 2 + 56, outerR.ry * scale), outerR.ry * 0.85),
  };
  const places = new Map<string, TeamPlace>();
  const place = (id: string, a: number, r: { rx: number; ry: number }, ring: TeamPlace["ring"], labelW: number) => {
    const x = clamp(cx + r.rx * Math.cos(a), labelW / 2 + 4, w - labelW / 2 - 4);
    const y = clamp(cy + r.ry * Math.sin(a), Math.min(cy, padY - 4), Math.max(cy, h - padY + 4));
    places.set(id, { x, y, ring, labelW, above: y < cy - node * 0.6 });
  };

  const advAngles = angles(advisors.length, 0);
  const innerLabel = clamp((ellipsePerimeter(innerR.rx, innerR.ry) / Math.max(1, advisors.length)) * 0.9, 72, maxLabel);
  advisors.forEach((a, i) => place(a.id, advAngles[i], innerR, "inner", innerLabel));

  // Many workers on a small ring: every other one a step in, so their labels have twice the room.
  const per = ellipsePerimeter(outerR.rx, outerR.ry) / Math.max(1, workers.length);
  const stagger = workers.length > 5 && per < 110;
  const outerLabel = clamp(per * (stagger ? 1.8 : 0.92), 72, maxLabel);
  const wAngles = angles(workers.length, workersPhase(workers.length, advAngles));
  const steppedIn = { rx: outerR.rx * 0.8, ry: outerR.ry * 0.8 };
  workers.forEach((a, i) => place(a.id, wAngles[i], stagger && i % 2 ? steppedIn : outerR, "outer", outerLabel));

  return {
    cx,
    cy,
    h,
    node,
    chief,
    inner: advisors.length ? innerR : null,
    outer: workers.length ? outerR : null,
    places,
  };
}

/** "45s", "4m 12s", "1h 03m", "2d 4h". */
export function formatDuration(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** "980", "12.3k", "1.2M". */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n < 1000) return String(Math.max(0, Math.round(n || 0)));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}
