/**
 * Where the Agents overlay's tree view (agent-team-tree-view.tsx) draws a session's team: the chief of staff (the
 * session) with its advisors on one side and its workers on the other, each agent's helpers past it, to any depth.
 * Top down: advisors above the chief, workers below, their helpers further down, rows wrapping to the stage's width.
 * Left to right: advisors left, workers right, helpers further right, a column per generation (no wrapping: it scrolls).
 * Narrower than LIST_BELOW, left to right is an indented list: the chief on top, a row per agent, deeper ones indented.
 *
 * Within a parent, the live ones first (running, quiet, or holding a live helper or the agent picked), then the rest
 * by start. In a big team (more than FOLD_FROM agents) a parent's finished ones (2 or more, nothing live under them)
 * fold into one "N finished" node, which opens them (`open`, by its key) and stays after them to fold them again.
 *
 * Every slot (a node, its label under it, the gap where lines run) is its own; a parent's helpers are a block under
 * it that no other block overlaps; lines run in the gaps between slots: a stem from the parent, a bus along the gap
 * before each row (and, rows wrapped, a lane down the block's side), a drop to each child. Nothing but a line's own
 * ends sits on a node. Pure and safe for the browser; tested (agent-team-tree.test.ts).
 */

import { LABEL_H } from "@/lib/agent-team-layout";

export type TreeView = "down" | "right";
export type TreeMode = TreeView | "list";
export type TreePoint = { x: number; y: number };

/** the chief of staff's key: no agent's id has a colon (AGENT_ID_RE) */
export const CHIEF = ":chief";
/** a team bigger than this folds each parent's finished ones */
export const FOLD_FROM = 8;
/** a parent folds this many finished ones or more */
export const FOLD_MIN = 2;
/** left to right narrower than this (the stage's width) is a list */
export const LIST_BELOW = 560;

export const NODE = 48;
export const LIST_NODE = 40;
export const CHIEF_SIZE = Math.round(NODE * 1.45);
export const LABEL_W = 140;
/** the chief's box (agent-team-overlay.tsx's Chief) and the height of its three lines under it */
export const CHIEF_W = 168;
const CHIEF_LABEL = 60;
/** a node to its label (the label's margin) */
const LABEL_GAP = 6;
export const PAD = 24;
/** a list row: the node beside its label (two lines of title, model and time, what it does) */
export const LIST_ROW = 80;
export const LIST_INDENT = 32;
/** the lane a wrapped block's lines run down */
const LANE = 20;

export type TreeAgentIn = {
  id: string;
  role: "advisor" | "worker";
  /** the agent that started it; null (or one not in the team) is the chief's */
  parent: string | null;
  state: string;
  startedAt: string | null;
};

export type TreeOptions = {
  view: TreeView;
  /** the stage's width: top down wraps to it, left to right is a list below LIST_BELOW */
  width: number;
  /** the folds open, by key */
  open?: ReadonlySet<string>;
  /** an agent never folded away (the one picked), nor the parents above it */
  keep?: string | null;
};

export type TreeItem = {
  kind: "agent" | "fold";
  /** an agent's id, or a fold's key (`fold:<parent>:<side>`) */
  key: string;
  /** the node's centre */
  x: number;
  y: number;
  /** its parent: an agent's id or CHIEF */
  parent: string;
  /** 1 for the chief's own */
  depth: number;
  side: "advisors" | "workers";
  /** a fold: the agents it holds (helpers too), and whether they show */
  count?: number;
  open?: boolean;
  /** a list's row: from the node's left edge to the stage's right */
  rowW?: number;
};

/** `path`: from the parent's centre to the child's, through the gaps; `drop`: its own last part, off the shared bus */
export type TreeEdge = { to: string; path: TreePoint[]; drop: TreePoint[] };

export type TreeLayout = {
  mode: TreeMode;
  /** the canvas: wider or taller than the stage, it scrolls */
  w: number;
  h: number;
  chief: TreePoint;
  /** the agents' and the chief's diameters, a label's width */
  node: number;
  chiefSize: number;
  labelW: number;
  items: TreeItem[];
  edges: TreeEdge[];
  /** the lines siblings share (stems, buses, lanes), drawn once and quiet */
  bones: TreePoint[][];
};

const isLive = (s: string) => s === "running" || s === "quiet";

// ── The forest: who hangs where, in which order, what folds ─────────────────

type Vis = {
  kind: "agent" | "fold" | "chief" | "root";
  key: string;
  side: TreeItem["side"];
  kids: Vis[];
  count?: number;
  open?: boolean;
};

function forest(agents: TreeAgentIn[], opts: TreeOptions): { advisors: Vis[]; workers: Vis[] } {
  const byId = new Map<string, TreeAgentIn>();
  for (const a of agents) if (!byId.has(a.id) && a.id !== CHIEF) byId.set(a.id, a);
  const list = [...byId.values()];
  const parentOf = new Map<string, string>();
  for (const a of list) parentOf.set(a.id, a.parent && a.parent !== a.id && byId.has(a.parent) ? a.parent : CHIEF);
  // (a loop: every agent on it hangs under the chief; nobody is given a parent the data didn't name)
  for (const a of list) {
    const seen = new Set<string>();
    let cur = a.id;
    while (cur !== CHIEF && !seen.has(cur)) {
      seen.add(cur);
      cur = parentOf.get(cur) ?? CHIEF;
    }
    if (cur !== CHIEF) {
      const loop: string[] = [];
      let x = cur;
      do {
        loop.push(x);
        x = parentOf.get(x) ?? CHIEF;
      } while (x !== cur && x !== CHIEF);
      for (const id of loop) parentOf.set(id, CHIEF);
    }
  }
  const kidsOf = new Map<string, TreeAgentIn[]>();
  for (const a of list) {
    const p = parentOf.get(a.id) ?? CHIEF;
    kidsOf.set(p, [...(kidsOf.get(p) ?? []), a]);
  }
  // hot: live, or the one kept, or holding either somewhere under it (never folded, first among its siblings)
  const hot = new Map<string, boolean>();
  const size = new Map<string, number>();
  const visit = (id: string): void => {
    let h = id !== CHIEF && (isLive(byId.get(id)!.state) || id === opts.keep);
    let n = id === CHIEF ? 0 : 1;
    for (const k of kidsOf.get(id) ?? []) {
      visit(k.id);
      h ||= hot.get(k.id)!;
      n += size.get(k.id)!;
    }
    hot.set(id, h);
    size.set(id, n);
  };
  visit(CHIEF);
  const rank = (a: TreeAgentIn) => (isLive(a.state) ? 0 : hot.get(a.id) ? 1 : 2);
  const order = (x: TreeAgentIn, y: TreeAgentIn) =>
    rank(x) - rank(y) || (x.startedAt ?? "").localeCompare(y.startedAt ?? "") || x.id.localeCompare(y.id);
  const folding = list.length > FOLD_FROM;

  const group = (parent: string, side: TreeItem["side"], members: TreeAgentIn[]): Vis[] => {
    const sorted = [...members].sort(order);
    const node = (a: TreeAgentIn): Vis => ({ kind: "agent", key: a.id, side, kids: group(a.id, side, kidsOf.get(a.id) ?? []) });
    const quiet = sorted.filter((a) => rank(a) === 2);
    if (!folding || quiet.length < FOLD_MIN) return sorted.map(node);
    const key = `fold:${parent}:${side}`;
    const open = !!opts.open?.has(key);
    const count = quiet.reduce((n, a) => n + (size.get(a.id) ?? 1), 0);
    const fold: Vis = { kind: "fold", key, side, kids: [], count, open };
    return [...(open ? sorted : sorted.filter((a) => rank(a) !== 2)).map(node), fold];
  };
  const top = kidsOf.get(CHIEF) ?? [];
  return {
    advisors: group(CHIEF, "advisors", top.filter((a) => a.role === "advisor")),
    workers: group(CHIEF, "workers", top.filter((a) => a.role !== "advisor")),
  };
}

// ── The tree: blocks of slots, on two axes ──────────────────────────────────
//
// Worked on a breadth axis (b: along a row of siblings) and a depth axis (d: from parent to child); top down b is x
// and d is y, left to right the other way round. The advisors' side is laid out the same way from a root at d = 0,
// then turned over (d → the chief's d − d): so that a node still comes before its label once turned, its slot is
// written the other way round (gap, label, node) and its bus runs in the gap before its row's own nodes.

/** a slot's size (sb along breadth, sd along depth) and its node's centre in it */
type Slot = { sb: number; sd: number; nb: number; nd: number };
/** `wrap`: the breadth a row wraps at; `start`: a parent at the start of its helpers' breadth (left to right: level
 *  with its first, the live ones, not halfway down a long column), else over their middle */
type Geo = { agent: Slot; chief: Slot; root: Slot; gap: number; wrap: number; start: boolean };

function geometry(view: TreeView, width: number, mirror: boolean): Geo {
  const flip = (s: Slot): Slot => (mirror ? { ...s, nd: s.sd - s.nd } : s);
  if (view === "down") {
    const gap = 36;
    const agent = { sb: LABEL_W + 16, sd: NODE + LABEL_GAP + LABEL_H + gap, nb: (LABEL_W + 16) / 2, nd: NODE / 2 };
    const chief = { sb: CHIEF_W + 16, sd: CHIEF_SIZE + CHIEF_LABEL + gap, nb: (CHIEF_W + 16) / 2, nd: CHIEF_SIZE / 2 };
    return { agent: flip(agent), chief, root: { ...chief, sd: CHIEF_SIZE / 2 + 6, nd: 0 }, gap, wrap: Math.max(agent.sb, width - 2 * PAD), start: false };
  }
  const gap = 60;
  const agent = { sb: NODE + LABEL_GAP + LABEL_H + 20, sd: LABEL_W + gap, nb: NODE / 2, nd: LABEL_W / 2 };
  const chief = { sb: CHIEF_SIZE + CHIEF_LABEL + 20, sd: CHIEF_W + gap, nb: CHIEF_SIZE / 2, nd: CHIEF_W / 2 };
  return { agent: flip(agent), chief, root: { ...chief, sd: CHIEF_W / 2 + 6, nd: 0 }, gap, wrap: Infinity, start: true };
}

/** `off`: where its helpers start along breadth, past its own start (left to right: level with it) */
type Block = { v: Vis; slot: Slot; kids: Block[]; rows: Block[][]; lane: number; groupB: number; off: number; B: number; D: number };

function measure(v: Vis, g: Geo, maxB: number): Block {
  const slot = v.kind === "chief" ? g.chief : v.kind === "root" ? g.root : g.agent;
  const kids = v.kids.map((k) => measure(k, g, Math.max(g.agent.sb, maxB - LANE)));
  const rows: Block[][] = [];
  const total = kids.reduce((s, k) => s + k.B, 0);
  if (kids.length && total <= maxB) rows.push(kids);
  else {
    let row: Block[] = [], rowB = 0;
    for (const k of kids) {
      if (row.length && rowB + k.B > maxB - LANE) {
        rows.push(row);
        row = [];
        rowB = 0;
      }
      row.push(k);
      rowB += k.B;
    }
    if (row.length) rows.push(row);
  }
  const lane = rows.length > 1 ? LANE : 0;
  const groupB = rows.length ? lane + Math.max(...rows.map((r) => r.reduce((s, k) => s + k.B, 0))) : 0;
  const groupD = rows.reduce((s, r) => s + Math.max(...r.map((k) => k.D)), 0);
  const off = g.start && rows.length ? Math.max(0, slot.nb - g.agent.nb) : 0;
  return { v, slot, kids, rows, lane, groupB, off, B: Math.max(slot.sb, off + groupB), D: slot.sd + groupD };
}

type Raw = { items: { v: Vis; b: number; d: number; parent: string; depth: number }[]; edges: { to: string; path: [number, number][]; drop: [number, number][] }[]; bones: [number, number][][] };

/** Places a block with its top-left corner at (b0, d0); returns its node's centre. `mirror`: buses before rows. */
function place(k: Block, b0: number, d0: number, mirror: boolean, g: Geo, out: Raw, parent: string, depth: number): [number, number] {
  const gap = g.gap;
  const pb = b0 + (g.start ? 0 : (k.B - k.slot.sb) / 2) + k.slot.nb;
  const pd = d0 + k.slot.nd;
  if (k.v.kind === "agent" || k.v.kind === "fold") out.items.push({ v: k.v, b: pb, d: pd, parent, depth });
  if (!k.rows.length) return [pb, pd];
  const groupLeft = b0 + (g.start ? k.off : (k.B - k.groupB) / 2);
  const laneB = groupLeft + k.lane / 2;
  let rowTop = d0 + k.slot.sd;
  const buses: number[] = [];
  const me = k.v.kind === "agent" ? k.v.key : CHIEF;
  k.rows.forEach((row, r) => {
    const bus = mirror ? rowTop + gap / 2 : rowTop - gap / 2;
    buses.push(bus);
    let bb = groupLeft + k.lane;
    const xs: number[] = [];
    for (const kid of row) {
      const [cb, cd] = place(kid, bb, rowTop, mirror, g, out, me, depth + 1);
      bb += kid.B;
      xs.push(cb);
      const path: [number, number][] =
        r === 0
          ? [[pb, pd], [pb, buses[0]], [cb, bus], [cb, cd]]
          : [[pb, pd], [pb, buses[0]], [laneB, buses[0]], [laneB, bus], [cb, bus], [cb, cd]];
      out.edges.push({ to: kid.v.key, path, drop: [[cb, bus], [cb, cd]] });
    }
    const ends = r === 0 ? [...xs, pb] : [...xs, laneB];
    if (r > 0 || k.lane) ends.push(laneB);
    out.bones.push([[Math.min(...ends), bus], [Math.max(...ends), bus]]);
    rowTop += Math.max(...row.map((x) => x.D));
  });
  out.bones.push([[pb, pd], [pb, buses[0]]]);
  if (k.lane) out.bones.push([[laneB, buses[0]], [laneB, buses[buses.length - 1]]]);
  return [pb, pd];
}

/** a polyline without repeated points or straight-through corners */
function clean(pts: TreePoint[]): TreePoint[] {
  const out: TreePoint[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - p.x) < 0.01 && Math.abs(last.y - p.y) < 0.01) continue;
    const prev = out[out.length - 2];
    if (last && prev && ((Math.abs(prev.x - last.x) < 0.01 && Math.abs(last.x - p.x) < 0.01) || (Math.abs(prev.y - last.y) < 0.01 && Math.abs(last.y - p.y) < 0.01)))
      out[out.length - 1] = p;
    else out.push(p);
  }
  return out;
}

function layoutTreeAxes(f: { advisors: Vis[]; workers: Vis[] }, view: TreeView, width: number): TreeLayout {
  const gw = geometry(view, width, false);
  const ga = geometry(view, width, true);
  const wBlock = measure({ kind: "chief", key: CHIEF, side: "workers", kids: f.workers }, gw, gw.wrap);
  const aBlock = f.advisors.length ? measure({ kind: "root", key: CHIEF, side: "advisors", kids: f.advisors }, ga, ga.wrap) : null;

  const w: Raw = { items: [], edges: [], bones: [] };
  const a: Raw = { items: [], edges: [], bones: [] };
  const [wb] = place(wBlock, 0, 0, false, gw, w, CHIEF, 0);
  const [ab] = aBlock ? place(aBlock, 0, 0, true, ga, a, CHIEF, 0) : [0];
  // the chief's centre: both sides' roots on it, the advisors turned over above (before) it
  const cb = Math.max(wb, aBlock ? ab : 0);
  const cd = Math.max(gw.chief.nd, aBlock ? aBlock.D : 0);
  const shiftW = cb - wb, shiftA = cb - ab;
  const wd0 = cd - gw.chief.nd;
  const B = Math.max(shiftW + wBlock.B, aBlock ? shiftA + aBlock.B : 0);
  const D = Math.max(wd0 + wBlock.D, cd);
  const pt = (b: number, d: number): TreePoint => (view === "down" ? { x: b + PAD, y: d + PAD } : { x: d + PAD, y: b + PAD });
  const fromW = ([b, d]: [number, number]) => pt(b + shiftW, d + wd0);
  const fromA = ([b, d]: [number, number]) => pt(b + shiftA, cd - d);

  const items: TreeItem[] = [];
  const edges: TreeEdge[] = [];
  const bones: TreePoint[][] = [];
  // (the advisors first: the order of the nodes is the order Tab goes through them)
  for (const [raw, map] of [[a, fromA], [w, fromW]] as const) {
    for (const it of raw.items) {
      const p = map([it.b, it.d]);
      items.push({
        kind: it.v.kind === "fold" ? "fold" : "agent",
        key: it.v.key,
        ...p,
        parent: it.parent,
        depth: it.depth,
        side: it.v.side,
        ...(it.v.kind === "fold" ? { count: it.v.count, open: it.v.open } : {}),
      });
    }
    for (const e of raw.edges) edges.push({ to: e.to, path: clean(e.path.map(map)), drop: clean(e.drop.map(map)) });
    for (const b of raw.bones) bones.push(b.map(map));
  }
  const size = pt(B, D);
  return {
    mode: view,
    w: Math.ceil(size.x + PAD),
    h: Math.ceil(size.y + PAD),
    chief: pt(cb, cd),
    node: NODE,
    chiefSize: CHIEF_SIZE,
    labelW: LABEL_W,
    items,
    edges,
    bones: bones.map(clean).filter((b) => b.length > 1),
  };
}

// ── The list: a row each, deeper ones indented ──────────────────────────────

function layoutList(f: { advisors: Vis[]; workers: Vis[] }, width: number): TreeLayout {
  const w = Math.max(width, 2 * PAD + CHIEF_W);
  const chief = { x: w / 2, y: PAD + CHIEF_SIZE / 2 };
  const bus = PAD + CHIEF_SIZE + CHIEF_LABEL + 6;
  const laneX = PAD + 4;
  const items: TreeItem[] = [];
  const edges: TreeEdge[] = [];
  const bones: TreePoint[][] = [];
  let top = bus + 12;
  let maxW = w;
  const visit = (v: Vis, depth: number, parent: string, from: TreePoint): TreePoint => {
    const x = laneX + depth * LIST_INDENT;
    const y = top + LIST_NODE / 2 + 2;
    top += LIST_ROW;
    const left = x - LIST_NODE / 2;
    const rowW = Math.max(160, w - PAD - left);
    maxW = Math.max(maxW, left + rowW + PAD);
    items.push({
      kind: v.kind === "fold" ? "fold" : "agent",
      key: v.key,
      x,
      y,
      parent,
      depth,
      side: v.side,
      rowW,
      ...(v.kind === "fold" ? { count: v.count, open: v.open } : {}),
    });
    const laneOf = parent === CHIEF ? laneX : from.x;
    const path = parent === CHIEF ? [chief, { x: chief.x, y: bus }, { x: laneX, y: bus }, { x: laneX, y }, { x, y }] : [from, { x: from.x, y }, { x, y }];
    edges.push({ to: v.key, path: clean(path), drop: clean([{ x: laneOf, y }, { x, y }]) });
    const me = { x, y };
    let last: number | null = null;
    for (const k of v.kids) last = visit(k, depth + 1, v.key, me).y;
    if (last !== null) bones.push([me, { x: me.x, y: last }]);
    return me;
  };
  let last: number | null = null;
  for (const v of [...f.advisors, ...f.workers]) last = visit(v, 1, CHIEF, chief).y;
  if (last !== null) bones.push([chief, { x: chief.x, y: bus }], [{ x: chief.x, y: bus }, { x: laneX, y: bus }], [{ x: laneX, y: bus }, { x: laneX, y: last }]);
  return {
    mode: "list",
    w: Math.ceil(maxW),
    h: Math.ceil(Math.max(top, bus) + PAD),
    chief,
    node: LIST_NODE,
    chiefSize: CHIEF_SIZE,
    labelW: LABEL_W,
    items,
    edges,
    bones: bones.map(clean).filter((b) => b.length > 1),
  };
}

export function layoutTree(agents: TreeAgentIn[], opts: TreeOptions): TreeLayout {
  const f = forest(agents, opts);
  return opts.view === "right" && opts.width < LIST_BELOW ? layoutList(f, opts.width) : layoutTreeAxes(f, opts.view, opts.width);
}

/**
 * A polyline as an SVG path, its corners rounded (r, or less where a leg is short). Straight lines keep their ends,
 * so the dashes of a flowing line still start at the parent.
 */
export function roundedPath(pts: TreePoint[], r = 8): string {
  if (!pts.length) return "";
  const f = (n: number) => n.toFixed(1);
  let d = `M ${f(pts[0].x)} ${f(pts[0].y)}`;
  for (let i = 1; i < pts.length; i++) {
    const p = pts[i];
    const next = pts[i + 1];
    if (!next) {
      d += ` L ${f(p.x)} ${f(p.y)}`;
      break;
    }
    const prev = pts[i - 1];
    const lin = Math.hypot(p.x - prev.x, p.y - prev.y), lout = Math.hypot(next.x - p.x, next.y - p.y);
    const k = Math.min(r, lin / 2, lout / 2);
    if (k < 0.5) {
      d += ` L ${f(p.x)} ${f(p.y)}`;
      continue;
    }
    const a = { x: p.x - ((p.x - prev.x) / lin) * k, y: p.y - ((p.y - prev.y) / lin) * k };
    const b = { x: p.x + ((next.x - p.x) / lout) * k, y: p.y + ((next.y - p.y) / lout) * k };
    d += ` L ${f(a.x)} ${f(a.y)} Q ${f(p.x)} ${f(p.y)} ${f(b.x)} ${f(b.y)}`;
  }
  return d;
}
