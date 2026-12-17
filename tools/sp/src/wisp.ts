// The Spiridush wisp in a terminal: the brand's mark (admin/src/brand/spiridus.ts) rasterised to block characters, in
// the brand's motions, its mood saying how the box is. Pure and on its own (no tui): `frame(time, mood, rows)` gives
// the cells to draw, the same box every time; `nextChange` says when they next differ, so a host draws nothing between.
//
// Each cell is one glyph in one colour on the terminal's own ground: the eyes are holes, so they are the ground, as in
// the admin's monochrome logo (ink wisp, eyes in the ground) on a dark or a light terminal alike. The glyphs are the
// block elements (U+2580–259F: halves, quadrants, eighths), which xterm.js draws itself to fill the cell and every
// terminal font has; a cell drawn inverse gets the eighths that only exist the other way up.

/** The wisp's body on the 32 × 32 grid (the brand's WISP_BODY). */
export const WISP_BODY = "M16 28.5c-4.4 0-8-3.4-8-7.8 0-5.6 4.6-8.6 8.4-12.4 1.6-1.6 2.4-3.4 2.2-5.3 3.8 1.6 5.4 5.6 5.4 10.2v7.5c0 4.4-3.6 7.8-8 7.8Z";
/** Its eyes (the brand's WISP_EYES). */
export const WISP_EYES = [
  { cx: 13.4, cy: 19.5, rx: 1.7, ry: 2.3 },
  { cx: 18.8, cy: 19.5, rx: 1.7, ry: 2.3 },
] as const;

/**
 * How the box is, as the wisp shows it: calm (quiet), busy (working: it flickers), strained (a meter in the yellow:
 * it flickers faster, in yellow) and worried (something wrong: it looks about, in red).
 */
export type Mood = "calm" | "busy" | "strained" | "worried";
export const MOODS: readonly Mood[] = ["calm", "busy", "strained", "worried"];

/** A colour: a palette index (the terminal's own, so it follows its theme) or "default", its ink. */
export type WispColor = number | "default";

/** Each mood's colour: the terminal's ink when all's well (the admin's logo), its yellow and red otherwise. */
export const MOOD_COLOR: Record<Mood, WispColor> = { calm: "default", busy: "default", strained: 3, worried: 1 };

/** One cell: its glyph, in `fg` on the terminal's ground, or (`inverse`) the ground's glyph on `fg`. */
export type WispCell = { ch: string; fg: WispColor; inverse: boolean };
export type WispArt = { columns: number; rows: number; cells: WispCell[][] };

// ── The shape ───────────────────────────────────────────────────────────────

type Pt = [number, number];

/** The points along an SVG path (M, L, H, V, C and Z, absolute or relative), each curve as `steps` segments. */
export function flatten(d: string, steps = 16): Pt[] {
  const tokens = d.match(/[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)/g) ?? [];
  const out: Pt[] = [];
  let x = 0;
  let y = 0;
  let cmd = "";
  let i = 0;
  const num = () => Number(tokens[i++]);
  while (i < tokens.length) {
    if (/[a-zA-Z]/.test(tokens[i])) cmd = tokens[i++];
    const rel = cmd === cmd.toLowerCase();
    const ox = rel ? x : 0;
    const oy = rel ? y : 0;
    switch (cmd.toUpperCase()) {
      case "M":
      case "L":
        x = ox + num();
        y = oy + num();
        out.push([x, y]);
        break;
      case "H":
        x = ox + num();
        out.push([x, y]);
        break;
      case "V":
        y = oy + num();
        out.push([x, y]);
        break;
      case "C": {
        const [x1, y1, x2, y2, x3, y3] = [ox + num(), oy + num(), ox + num(), oy + num(), ox + num(), oy + num()];
        for (let s = 1; s <= steps; s++) {
          const t = s / steps;
          const u = 1 - t;
          out.push([u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3]);
        }
        x = x3;
        y = y3;
        break;
      }
      case "Z":
        break;
      default:
        i++;
    }
  }
  return out;
}

const BODY = flatten(WISP_BODY);

/** Whether a point is inside a closed polygon (even-odd). */
function inside(poly: readonly Pt[], px: number, py: number): boolean {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

// ── Poses: the brand's motion states (WISP_CSS) as numbers ──────────────────

/**
 * Where the wisp is at a moment. The whole turns and bobs about its base (`.sp-root`); the body alone skews and
 * stretches (`.sp-body`, the flicker); the eyes move together (`.sp-eyes`, the look) and each opens and shuts.
 */
export type Pose = {
  /** The whole, up (−) or down, in grid units: the bob. */
  dy: number;
  /** The whole, in degrees about its base: the lean, the tilt. */
  rot: number;
  /** The body, skewed in degrees about its base: the flicker. */
  skew: number;
  /** The body, stretched up from its base: the flicker. */
  sy: number;
  /** The eyes, moved in grid units: the look. */
  lookX: number;
  lookY: number;
  /** Each eye's height, 1 open to 0.1 shut: blink, wink. */
  openL: number;
  openR: number;
  /** The eyes' size, 1 as drawn. */
  eyes: number;
};

export const REST: Pose = { dy: 0, rot: 0, skew: 0, sy: 1, lookX: 0, lookY: 0, openL: 1, openR: 1, eyes: 1 };

/** Each motion in steps of this many ms: 8 a second at most. */
export const STEP = 125;
const SHUT = 0.1;

const easeInOut = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

/** A keyframed value at `p` (0–1), eased between its stops as CSS's ease-in-out. */
function keyed(p: number, stops: readonly (readonly [number, number])[]): number {
  for (let i = 1; i < stops.length; i++) {
    const [p1, v1] = stops[i];
    const [p0, v0] = stops[i - 1];
    if (p <= p1) return p1 === p0 ? v1 : v0 + (v1 - v0) * easeInOut((p - p0) / (p1 - p0));
  }
  return stops[stops.length - 1][1];
}

const phase = (t: number, period: number, delay = 0) => ((((t - delay) % period) + period) % period) / period;

/** The brand's double blink (sp-blink: shut at 91.5 % and 96.5 % of 5 s), one step shut, one open, one shut. */
function blink(t: number, period: number, delay: number): number {
  const at = (((t - delay) % period) + period) % period;
  return (at >= 0 && at < STEP) || (at >= 2 * STEP && at < 3 * STEP) ? SHUT : 1;
}

/** sp-flicker and sp-bob: the body leans its tip over and back and stretches, the whole rises a unit. */
function flicker(t: number, period: number, amp = 1, delay = 0): Pick<Pose, "skew" | "sy" | "dy"> {
  const p = phase(t, period, delay);
  return {
    skew: amp * keyed(p, [[0, 0], [0.3, -8], [0.65, 4], [1, 0]]),
    sy: 1 + amp * keyed(p, [[0, 0], [0.3, 0.05], [0.65, -0.03], [1, 0]]),
    dy: amp * keyed(p, [[0, 0], [0.5, -1], [1, 0]]),
  };
}

/** sp-look and sp-lean: the eyes go left, then up and right, the whole leaning with them. */
function look(t: number, period: number): Pick<Pose, "lookX" | "lookY" | "rot"> {
  const p = phase(t, period);
  return {
    lookX: keyed(p, [[0, 0], [0.12, 0], [0.25, -1.8], [0.45, -1.8], [0.58, 1.6], [0.78, 1.6], [0.88, 0], [1, 0]]),
    lookY: keyed(p, [[0, 0], [0.45, 0], [0.58, -0.8], [0.78, -0.8], [0.88, 0], [1, 0]]),
    rot: keyed(p, [[0, 0], [0.12, 0], [0.25, -4], [0.45, -4], [0.58, 4], [0.78, 4], [0.88, 0], [1, 0]]),
  };
}

/** sp-wink and sp-tilt, once, `t` ms in (0.9 s): the right eye shuts, the whole tilts. */
export function wink(t: number): Pick<Pose, "openR" | "rot"> {
  const p = Math.max(0, Math.min(1, t / 900));
  return { openR: keyed(p, [[0, 1], [0.2, 1], [0.3, 0.12], [0.62, 0.12], [0.72, 1], [1, 1]]), rot: keyed(p, [[0, 0], [0.3, -9], [0.62, -9], [1, 0]]) };
}

/** A calm breath: one flicker, softer, every so often; still in between. */
const CALM_BREATH = { period: 11_000, length: 1500, at: 6000 };

/** The pose of a mood at `t` ms (from the host's start), on the STEP grid. */
export function pose(t: number, mood: Mood): Pose {
  const q = Math.floor(t / STEP) * STEP;
  switch (mood) {
    case "calm": {
      const b = blink(q, 7000, 2500);
      const into = (((q - CALM_BREATH.at) % CALM_BREATH.period) + CALM_BREATH.period) % CALM_BREATH.period;
      const breath = into < CALM_BREATH.length ? flicker(into, CALM_BREATH.length, 0.7) : { skew: 0, sy: 1, dy: 0 };
      return { ...REST, ...breath, openL: b, openR: b };
    }
    case "busy": {
      const b = blink(q, 5000, 1000);
      return { ...REST, ...flicker(q, 1500), openL: b, openR: b };
    }
    case "strained": {
      const b = blink(q, 4000, 500);
      return { ...REST, ...flicker(q, 1000, 1.15), openL: b, openR: b };
    }
    case "worried": {
      const b = blink(q, 3500, 300);
      // the eyes as they are: wider, they break into arches at this size
      return { ...REST, ...look(q, 3200), openL: b, openR: b };
    }
  }
}

/** A mood's still pose, for no motion: at rest, or looking aside when worried. */
export function still(mood: Mood): Pose {
  return mood === "worried" ? { ...REST, lookX: -1.8, rot: -4 } : REST;
}

const mix = (a: Pose, b: Pose, k: number): Pose => {
  const out = { ...a };
  for (const key of Object.keys(a) as (keyof Pose)[]) out[key] = a[key] + (b[key] - a[key]) * k;
  return out;
};

// ── Sizes ───────────────────────────────────────────────────────────────────

/** A cell's height over its width: xterm.js at the admin's line height is about 2.4, most terminals 2 to 2.2. */
export const ASPECT = 2.2;

/** Where the grid's units fall on `rows` rows: the top, a cell's height and width, and the columns it takes. */
export type Fit = { rows: number; columns: number; x0: number; y0: number; cellW: number; cellH: number };

/** The box for `rows` rows: room for the bob and the stretch above the tip, the lean and the sway either side. */
export function fit(rows: number, aspect = ASPECT): Fit {
  const top = 0.9;
  const bottom = 28.9;
  const cellH = (bottom - top) / rows;
  const cellW = cellH / aspect;
  const columns = Math.max(1, Math.round(19 / cellW));
  // centred on the body, a little right for the tip's sway
  const x0 = 16.6 - (columns * cellW) / 2;
  return { rows, columns, x0, y0: top, cellW, cellH };
}

// ── Rasterising ─────────────────────────────────────────────────────────────

/** An affine map, as SVG's: x' = a x + c y + e, y' = b x + d y + f. */
type M = [number, number, number, number, number, number];
const mul = (m: M, n: M): M => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
const inv = (m: M): M => {
  const det = m[0] * m[3] - m[1] * m[2];
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
};
const apply = (m: M, x: number, y: number): Pt => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const move = (x: number, y: number): M => [1, 0, 0, 1, x, y];
const about = (ox: number, oy: number, m: M): M => mul(move(ox, oy), mul(m, move(-ox, -oy)));
const rad = (deg: number) => (deg * Math.PI) / 180;

/** The base the whole and the body turn about (CSS: transform-origin 50% 100% of their box). */
const BASE: Pt = [16, 28.5];
/** Samples a cell is read at, across and down. */
const SX = 8;
const SY = 8;
/** How much more a sample in the eyes' band counts: the eyes must read. */
const EYE_WEIGHT = 4;

/** Which samples of a cell are ink (1) or ground (0), and how much each counts. */
type Coverage = { ink: Uint8Array; weight: Float32Array };

/** A cell's ink, sample by sample, for a pose. */
function coverage(pose: Pose, f: Fit, col: number, row: number, eyeScale = 1): Coverage {
  const p = { ...pose, eyes: pose.eyes * eyeScale };
  const root = mul(move(0, p.dy), about(BASE[0], BASE[1], [Math.cos(rad(p.rot)), Math.sin(rad(p.rot)), -Math.sin(rad(p.rot)), Math.cos(rad(p.rot)), 0, 0]));
  const body = about(BASE[0], BASE[1], mul([1, 0, Math.tan(rad(p.skew)), 1, 0, 0], [1, 0, 0, p.sy, 0, 0]));
  const toBody = inv(mul(root, body));
  // The eyes go where the whole's turn and the look take their centres, upright, by whole pixels (half a cell): a
  // slanted eye, or one between two pixels, breaks into slits at this size.
  const snap = (v: number, size: number) => Math.round(v / size) * size;
  const eyes = WISP_EYES.map((e, i) => {
    const open = i === 0 ? p.openL : p.openR;
    const [cx, cy] = apply(root, e.cx, e.cy);
    const sx = snap(cx - e.cx + p.lookX, f.cellW / 2);
    const sy = snap(cy - e.cy + p.lookY, f.cellH / 2);
    return { m: inv(mul(move(sx, sy), about(e.cx, e.cy, [1, 0, 0, open, 0, 0]))), e, sx, sy };
  });
  const ink = new Uint8Array(SX * SY);
  const weight = new Float32Array(SX * SY);
  const [l, r] = eyes;
  const band = { x0: l.e.cx + l.sx - l.e.rx * p.eyes - 0.3, x1: r.e.cx + r.sx + r.e.rx * p.eyes + 0.3, y0: Math.min(l.e.cy + l.sy, r.e.cy + r.sy) - l.e.ry * p.eyes, y1: Math.max(l.e.cy + l.sy, r.e.cy + r.sy) + l.e.ry * p.eyes };
  for (let sy = 0; sy < SY; sy++) {
    for (let sx = 0; sx < SX; sx++) {
      const x = f.x0 + (col + (sx + 0.5) / SX) * f.cellW;
      const y = f.y0 + (row + (sy + 0.5) / SY) * f.cellH;
      const [bx, by] = apply(toBody, x, y);
      let on = inside(BODY, bx, by);
      if (on) {
        for (const { m, e } of eyes) {
          const [ex, ey] = apply(m, x, y);
          const dx = (ex - e.cx) / (e.rx * p.eyes);
          const dy = (ey - e.cy) / (e.ry * p.eyes);
          if (dx * dx + dy * dy <= 1) on = false;
        }
      }
      const i = sy * SX + sx;
      ink[i] = on ? 1 : 0;
      weight[i] = x >= band.x0 && x <= band.x1 && y >= band.y0 && y <= band.y1 ? EYE_WEIGHT : 1;
    }
  }
  return { ink, weight };
}

/** A glyph and the samples it inks. */
type Glyph = { ch: string; inverse: boolean; mask: Uint8Array; cost: number };

const maskOf = (on: (x: number, y: number) => boolean) => {
  const m = new Uint8Array(SX * SY);
  for (let y = 0; y < SY; y++) for (let x = 0; x < SX; x++) m[y * SX + x] = on(x, y) ? 1 : 0;
  return m;
};

/** The glyphs to draw with: "blocks" (quadrants and eighths), "quadrants", or "halves" (▀ ▄ █ only). */
export type Technique = "blocks" | "quadrants" | "halves";

function glyphs(technique: Technique): Glyph[] {
  const out: Glyph[] = [];
  const add = (ch: string, on: (x: number, y: number) => boolean, cost = 0, inverse = false) => {
    const mask = maskOf(inverse ? (x, y) => !on(x, y) : on);
    if (!out.some((g) => g.mask.every((v, i) => v === mask[i]))) out.push({ ch, inverse, mask, cost });
  };
  const H = SY / 2;
  const W = SX / 2;
  add(" ", () => false);
  add("█", () => true);
  add("▀", (_x, y) => y < H);
  add("▄", (_x, y) => y >= H);
  if (technique === "halves") return out;
  add("▌", (x) => x < W);
  add("▐", (x) => x >= W);
  const quads: [string, number][] = [["▘", 0b1000], ["▝", 0b0100], ["▖", 0b0010], ["▗", 0b0001], ["▛", 0b1110], ["▜", 0b1101], ["▙", 0b1011], ["▟", 0b0111]];
  for (const [ch, bits] of quads) add(ch, (x, y) => !!(bits & (1 << (3 - ((y < H ? 0 : 2) + (x < W ? 0 : 1))))), 0.05);
  if (technique === "quadrants") return out;
  // eighths: lower and left as they are, upper and right the other way up (inverse) but for ▔ and ▕
  const LOWER = "▁▂▃▄▅▆▇";
  const LEFT = "▏▎▍▌▋▊▉";
  for (let k = 1; k < 8; k++) {
    add(LOWER[k - 1], (_x, y) => y >= SY - k, 0.1);
    add(LEFT[k - 1], (x) => x < k, 0.1);
  }
  add("▔", (_x, y) => y < 1, 0.1);
  add("▕", (x) => x >= SX - 1, 0.1);
  for (let k = 1; k < 8; k++) {
    // inverse: the ink is the glyph's ground
    add(LOWER[8 - k - 1], (_x, y) => y >= SY - (8 - k), 0.3, true); // upper k/8
    add(LEFT[8 - k - 1], (x) => x < 8 - k, 0.3, true); // right k/8
  }
  return out;
}

const GLYPHS: Record<Technique, Glyph[]> = { blocks: glyphs("blocks"), quadrants: glyphs("quadrants"), halves: glyphs("halves") };

/** The glyph whose ink is nearest the cell's, the eyes' band counting more; there, only halves and quadrants. */
function best(c: Coverage, set: readonly Glyph[]): Glyph {
  let pick = set[0];
  let least = Number.POSITIVE_INFINITY;
  const eyes = c.weight.some((w) => w > 1);
  for (const g of set) {
    if (eyes && g.cost >= 0.1) continue;
    let err = g.cost;
    for (let i = 0; i < c.ink.length; i++) if (c.ink[i] !== g.mask[i]) err += c.weight[i];
    if (err < least) {
      least = err;
      pick = g;
    }
  }
  return pick;
}

/** Per size, how it's drawn best (found by eye and by `holes`: both eyes open, the outline true). */
export const TUNED: Record<number, DrawOptions> = {
  2: { technique: "blocks", dx: -0.25 },
  3: { technique: "blocks", dx: 0.125, dy: 0.25 },
  4: { technique: "blocks", dx: -0.125, dy: 0.125 },
  5: { technique: "blocks", dx: -0.25, dy: 0.125 },
};

export type DrawOptions = {
  technique?: Technique;
  aspect?: number;
  /** The eyes, larger than drawn (small sizes need it to read). */
  eyeScale?: number;
  /** The grid moved under the mark, in fractions of a cell: where the eyes fall on cell edges. */
  dx?: number;
  dy?: number;
};

const cache = new Map<string, { ch: string; inverse: boolean }[][]>();
const CACHE_MAX = 512;

/** The glyphs of a pose on `rows` rows (kept: a pose's drawing is asked for again and again). */
export function glyphGrid(p: Pose, rows: number, opts: DrawOptions = {}): { ch: string; inverse: boolean }[][] {
  const o = { ...TUNED[rows], ...opts };
  const technique = o.technique ?? "blocks";
  const base = fit(rows, o.aspect);
  const f = { ...base, x0: base.x0 - (o.dx ?? 0) * base.cellW, y0: base.y0 - (o.dy ?? 0) * base.cellH };
  const key = `${rows}|${technique}|${f.cellW.toFixed(4)}|${o.eyeScale ?? 1}|${o.dx ?? 0}|${o.dy ?? 0}|${Object.values(p)
    .map((v) => Math.round(v * 100))
    .join(",")}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const set = GLYPHS[technique];
  const rasterise = (q: Pose) => {
    const grid: { ch: string; inverse: boolean }[][] = [];
    for (let r = 0; r < f.rows; r++) {
      const line: { ch: string; inverse: boolean }[] = [];
      for (let c = 0; c < f.columns; c++) {
        const g = best(coverage(q, f, c, r, o.eyeScale ?? 1), set);
        line.push({ ch: g.ch, inverse: g.inverse });
      }
      grid.push(line);
    }
    return grid;
  };
  let grid = rasterise(p);
  // open eyes that don't come out as two (one pushed into the outline by a glance, at a small size): looking ahead
  if (p.openL > 0.5 && p.openR > 0.5 && holes(bitmap(grid)).length !== 2) {
    const ahead = rasterise({ ...p, lookX: 0, lookY: 0 });
    if (holes(bitmap(ahead)).length === 2) grid = ahead;
  }
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(key, grid);
  return grid;
}

/** A pose drawn on `rows` rows in one colour. */
export function draw(p: Pose, rows: number, fg: WispColor = "default", opts: DrawOptions = {}): WispArt {
  const grid = glyphGrid(p, rows, opts);
  return { rows: grid.length, columns: grid[0]?.length ?? 0, cells: grid.map((line) => line.map((g) => ({ ...g, fg }))) };
}

/** The samples a glyph inks, as drawn (inverse: the other way). */
export function glyphMask(ch: string, inverse: boolean): Uint8Array {
  for (const set of Object.values(GLYPHS)) for (const g of set) if (g.ch === ch && g.inverse === inverse) return g.mask;
  const blank = maskOf(() => false);
  return inverse ? blank.map((v) => 1 - v) : blank;
}

/** A drawing as pixels (SX × SY a cell): what a terminal shows of it. */
export function bitmap(grid: readonly (readonly { ch: string; inverse: boolean }[])[]): { w: number; h: number; px: Uint8Array } {
  const h = grid.length * SY;
  const w = (grid[0]?.length ?? 0) * SX;
  const px = new Uint8Array(w * h);
  grid.forEach((line, r) =>
    line.forEach((g, c) => {
      const m = glyphMask(g.ch, g.inverse);
      for (let y = 0; y < SY; y++) for (let x = 0; x < SX; x++) px[(r * SY + y) * w + c * SX + x] = m[y * SX + x];
    }),
  );
  return { w, h, px };
}

/** The holes in the ink that don't reach the edge, largest first (their sizes in pixels): the eyes. */
export function holes(bm: { w: number; h: number; px: Uint8Array }): number[] {
  const seen = new Uint8Array(bm.w * bm.h);
  const out: number[] = [];
  for (let start = 0; start < bm.px.length; start++) {
    if (bm.px[start] || seen[start]) continue;
    let size = 0;
    let open = false;
    const stack = [start];
    seen[start] = 1;
    while (stack.length) {
      const i = stack.pop()!;
      size++;
      const x = i % bm.w;
      const y = (i - x) / bm.w;
      if (x === 0 || y === 0 || x === bm.w - 1 || y === bm.h - 1) open = true;
      for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
        if (nx < 0 || ny < 0 || nx >= bm.w || ny >= bm.h) continue;
        const j = ny * bm.w + nx;
        if (!bm.px[j] && !seen[j]) {
          seen[j] = 1;
          stack.push(j);
        }
      }
    }
    if (!open) out.push(size);
  }
  return out.sort((a, b) => b - a);
}

// ── Frames ──────────────────────────────────────────────────────────────────

/** How long a change of mood takes: the colour rises from the base to the tip, the motion eases over. */
export const CHANGE_MS = 750;

/** A mood change in progress: from which mood, since when (ms, the host's clock). */
export type Change = { from: Mood; since: number };

export type FrameOptions = DrawOptions & {
  /** Still: the mood's still pose and colour, nothing moving. */
  still?: boolean;
  /** The mood it is leaving, for a soft change. */
  change?: Change | null;
};

/** The wisp at `time` (ms, the host's clock) in a mood, on `rows` rows: the same box at any time. */
export function frame(time: number, mood: Mood, rows: number, opts: FrameOptions = {}): WispArt {
  if (opts.still) return draw(still(mood), rows, MOOD_COLOR[mood], opts);
  const change = opts.change;
  let p = pose(time, mood);
  const q = Math.floor(time / STEP) * STEP;
  const k = change ? Math.max(0, Math.min(1, (q - change.since) / CHANGE_MS)) : 1;
  if (change && k < 1) p = mix(pose(time, change.from), p, easeInOut(k));
  // relief: back to calm from trouble, it winks once
  if (change && mood === "calm" && (change.from === "worried" || change.from === "strained")) {
    const w = wink(q - change.since);
    if (q - change.since < 900) p = { ...p, openR: Math.min(p.openR, w.openR), rot: p.rot + w.rot };
  }
  const art = draw(p, rows, MOOD_COLOR[mood], opts);
  if (change && k < 1) {
    // the new colour rises from the base: the bottom row first
    const risen = Math.floor(k * (art.rows + 1));
    art.cells.forEach((line, r) => {
      if (art.rows - r > risen) for (const cell of line) cell.fg = MOOD_COLOR[change.from];
    });
  }
  return art;
}

const same = (a: WispArt, b: WispArt) => a.cells.every((line, r) => line.every((c, i) => c.ch === b.cells[r][i].ch && c.inverse === b.cells[r][i].inverse && c.fg === b.cells[r][i].fg));

/**
 * When the drawing next differs from the one at `time` (ms, the host's clock), looking up to `horizon` ms ahead:
 * the host draws again then, and nothing in between. Infinity when nothing changes before the horizon.
 */
export function nextChange(time: number, mood: Mood, rows: number, opts: FrameOptions = {}, horizon = 15_000): number {
  if (opts.still) return Number.POSITIVE_INFINITY;
  const now = frame(time, mood, rows, opts);
  const q = Math.floor(time / STEP) * STEP;
  for (let t = q + STEP; t <= time + horizon; t += STEP) if (!same(now, frame(t, mood, rows, opts))) return t;
  return Number.POSITIVE_INFINITY;
}

// ── The mood from the box ───────────────────────────────────────────────────

/** What the mood is read from: shares 0–100, the 1-minute load and the cores, and how many needed services are down. */
export type Reading = { cpu: number; mem: number; disk: number; load: number; cores: number; down: number };

/**
 * The mood, by sp's own thresholds (ui.ts): worried at red (CPU or memory or disk at 90 %, a load over the cores, a
 * service down), strained at yellow (CPU or memory at 75 %), busy from a fifth of the box's CPU (where sp's rows turn
 * yellow), else calm. `cpu` is best a short average. Coming down from busy waits for 15 % (no flapping on the line).
 */
export function moodOf(r: Reading, before: Mood = "calm"): Mood {
  if (r.cpu >= 90 || r.mem >= 90 || r.disk >= 90 || r.load > r.cores || r.down > 0) return "worried";
  if (r.cpu >= 75 || r.mem >= 75) return "strained";
  if (r.cpu >= 20 || (before !== "calm" && r.cpu >= 15)) return "busy";
  return "calm";
}

/** Whether the box is pegged: then the wisp moves only when the host draws anyway. */
export const pegged = (r: Reading) => r.cpu >= 90 || r.load > r.cores;

/**
 * A wisp that keeps its mood and its last change: `set` when the box is read again, `art` to draw, `next` for when to
 * draw again.
 */
export function createWisp(rows: number, opts: DrawOptions & { still?: boolean } = {}) {
  let mood: Mood = "calm";
  let change: Change | null = null;
  const o = (): FrameOptions => ({ ...opts, change });
  return {
    get mood() {
      return mood;
    },
    rows,
    /** A new mood at `time`: a soft change from the one before. */
    set(next: Mood, time: number) {
      if (next === mood) return;
      change = { from: mood, since: time };
      mood = next;
    },
    art: (time: number, rowsNow = rows) => frame(time, mood, rowsNow, o()),
    next: (time: number, rowsNow = rows) => nextChange(time, mood, rowsNow, o()),
  };
}

/** The wisp as text with ANSI colours (256-colour palette), for plain stdout: a line per row. */
export function ansi(art: WispArt, color = true): string[] {
  return art.cells.map((line) =>
    line
      .map((c) => {
        if (!color) return c.inverse ? "\x1b[7m" + c.ch + "\x1b[27m" : c.ch;
        const fg = c.fg === "default" ? "39" : `38;5;${c.fg}`;
        return `\x1b[${fg}${c.inverse ? ";7" : ""}m${c.ch}\x1b[0m`;
      })
      .join(""),
  );
}
