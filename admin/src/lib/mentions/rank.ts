// Ranking the files offered after an `@` (T-983), pure and tested (rank.test.ts). Claude-Code-like fuzzy and path-aware:
// every letter of what was typed must appear in the path in order; contiguous runs and letters at the start of a
// segment or of the file name score higher; a match in the file name beats one in a folder; shorter paths win ties; and
// files this person mentioned lately (kept in their browser, sent with the question) come first. A folder is a path
// ending in `/`. A query ending in `/` is a prefix: `cluj-twin/` lists what is under that folder.

export type Ranked = { path: string; dir: boolean; score: number };

const MATCH = 16;
const CONSECUTIVE = 14;
const BOUNDARY = 12;
const NAME_START = 8;
const GAP = 1.2;
const CASE = 1;

const isBoundary = (p: string, j: number) => j === 0 || "/-_. ".includes(p[j - 1]) || (p[j - 1] >= "a" && p[j - 1] <= "z" && p[j] >= "A" && p[j] <= "Z");

/** The fuzzy score of `q` in `path` (both as typed; the match is case-insensitive), or null when a letter is missing. */
export function fuzzyScore(path: string, q: string): number | null {
  const n = path.length, m = q.length;
  if (!m) return 0;
  if (m > n) return null;
  const p = path.toLowerCase(), t = q.toLowerCase();
  // (cheap test first: the letters in order at all?)
  let at = 0;
  for (let j = 0; j < n && at < m; j++) if (p[j] === t[at]) at++;
  if (at < m) return null;
  const nameAt = path.endsWith("/") ? path.lastIndexOf("/", n - 2) + 1 : path.lastIndexOf("/") + 1;
  const NEG = -Infinity;
  let prev = new Array<number>(n).fill(NEG);
  for (let i = 0; i < m; i++) {
    const cur = new Array<number>(n).fill(NEG);
    // run: the best earlier match of q[i-1] k <= j, less a gap for each letter skipped since
    let run = NEG;
    for (let j = 0; j < n; j++) {
      if (i > 0 && j >= 2) run = Math.max(run - GAP, prev[j - 2] - GAP);
      else run -= GAP;
      if (p[j] !== t[i]) continue;
      const base = MATCH + (isBoundary(path, j) ? BOUNDARY : 0) + (j === nameAt ? NAME_START : 0) + (path[j] === q[i] ? CASE : 0);
      if (i === 0) {
        // (the first letter: later in the path costs a little, so a match near the start of a segment wins)
        cur[j] = base - Math.min(j, 30) * 0.15;
        continue;
      }
      const joined = j > 0 ? prev[j - 1] + CONSECUTIVE : NEG;
      const best = Math.max(joined, run);
      if (best === NEG) continue;
      cur[j] = best + base;
    }
    prev = cur;
  }
  let best = NEG;
  for (let j = 0; j < n; j++) if (prev[j] > best) best = prev[j];
  return best === NEG ? null : best;
}

/** What the query is worth beyond its letters: contiguous in the file name, at its start, or the whole name. */
function nameBonus(path: string, q: string): number {
  const dir = path.endsWith("/");
  const bare = dir ? path.slice(0, -1) : path;
  const name = bare.slice(bare.lastIndexOf("/") + 1).toLowerCase();
  const t = q.toLowerCase().replace(/\/+$/, "");
  const tn = t.slice(t.lastIndexOf("/") + 1);
  if (!tn) return 0;
  if (name === tn) return 120;
  if (name.startsWith(tn)) return 70;
  const stem = name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : name;
  if (stem === tn) return 110;
  if (name.includes(tn)) return 40;
  if (bare.toLowerCase().includes(t)) return 20;
  return 0;
}

/** How much a recent mention adds: the latest most, falling off down the list. */
const recentBonus = (i: number) => (i < 0 ? 0 : Math.max(20, 90 - i * 4));

/**
 * The best `limit` paths for what was typed after the `@`. With nothing typed: the recent ones, then the top of the
 * tree (folders first). `recent` lists the paths this person mentioned lately, the latest first.
 */
export function rankPaths(paths: readonly string[], query: string, opts: { recent?: readonly string[]; limit?: number } = {}): Ranked[] {
  const limit = opts.limit ?? 50;
  const recent = opts.recent ?? [];
  const rank = new Map<string, number>();
  recent.forEach((r, i) => rank.set(r, i));
  const q = query.trim();
  const out: Ranked[] = [];
  const dirOf = (p: string) => p.endsWith("/");
  if (!q) {
    const set = new Set(paths);
    for (const r of recent) if (set.has(r) && out.length < limit) out.push({ path: r, dir: dirOf(r), score: 1000 - (rank.get(r) ?? 0) });
    const top = paths
      .filter((p) => !rank.has(p) && p.replace(/\/$/, "").split("/").length <= 1)
      .sort((a, b) => Number(dirOf(b)) - Number(dirOf(a)) || a.localeCompare(b));
    for (const p of top) {
      if (out.length >= limit) break;
      out.push({ path: p, dir: dirOf(p), score: 0 });
    }
    return out;
  }
  const prefix = q.endsWith("/") ? q.toLowerCase() : null;
  const scored: Ranked[] = [];
  for (const p of paths) {
    let s: number | null;
    if (prefix) {
      const lower = p.toLowerCase();
      if (!lower.startsWith(prefix) || lower === prefix) continue;
      // (inside the folder: the first level before the deeper ones; shorter and recent first)
      const depth = p.slice(prefix.length).replace(/\/$/, "").split("/").length;
      s = 100 - depth * 8;
    } else {
      s = fuzzyScore(p, q);
      if (s === null) continue;
      s += nameBonus(p, q);
    }
    s += recentBonus(rank.get(p) ?? -1);
    s -= p.length * 0.25;
    // (a folder among files of the same name: equal, the folder first: one more step in)
    scored.push({ path: p, dir: dirOf(p), score: s });
  }
  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path));
  return scored.slice(0, limit);
}
