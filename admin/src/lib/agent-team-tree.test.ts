import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { LABEL_H } from "./agent-team-layout";
import {
  CHIEF,
  CHIEF_W,
  FOLD_FROM,
  layoutTree,
  LIST_BELOW,
  LIST_ROW,
  roundedPath,
  type TreeAgentIn,
  type TreeLayout,
  type TreeOptions,
  type TreePoint,
} from "./agent-team-tree";

const at = (i: number) => new Date(Date.parse("2026-12-16T10:00:00Z") + i * 60_000).toISOString();

/** n agents, a seeded mix: advisors and workers, helpers of helpers, every state */
function team(n: number, seed = 7): TreeAgentIn[] {
  let s = seed;
  const rnd = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
  const states = ["running", "quiet", "done", "done", "done", "failed", "stopped"];
  const out: TreeAgentIn[] = [];
  for (let i = 0; i < n; i++) {
    const parent = i > 0 && rnd() < 0.4 ? out[Math.floor(rnd() * i)].id : null;
    out.push({ id: `a${i}`, role: !parent && rnd() < 0.2 ? "advisor" : "worker", parent, state: states[Math.floor(rnd() * states.length)], startedAt: at(i) });
  }
  return out;
}

type Box = { key: string; x1: number; y1: number; x2: number; y2: number };

/** what each node takes: its node, its label (under it; beside it in a list), the chief's box */
function boxes(l: TreeLayout): Box[] {
  const out: Box[] = [{ key: CHIEF, x1: l.chief.x - CHIEF_W / 2, y1: l.chief.y - l.chiefSize / 2, x2: l.chief.x + CHIEF_W / 2, y2: l.chief.y + l.chiefSize / 2 + 58 }];
  for (const it of l.items)
    out.push(
      l.mode === "list"
        ? { key: it.key, x1: it.x - l.node / 2, y1: it.y - l.node / 2 - 2, x2: it.x - l.node / 2 + (it.rowW ?? 0), y2: it.y - l.node / 2 + LIST_ROW - 6 }
        : { key: it.key, x1: it.x - l.labelW / 2, y1: it.y - l.node / 2, x2: it.x + l.labelW / 2, y2: it.y + l.node / 2 + 6 + LABEL_H },
    );
  return out;
}

const overlap = (a: Box, b: Box) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;

/** an axis-aligned segment through a box's inside (touching its edge isn't) */
function crosses(p: TreePoint, q: TreePoint, b: Box): boolean {
  const e = 1;
  return Math.max(p.x, q.x) > b.x1 + e && Math.min(p.x, q.x) < b.x2 - e && Math.max(p.y, q.y) > b.y1 + e && Math.min(p.y, q.y) < b.y2 - e;
}
const inside = (p: TreePoint, b: Box) => p.x >= b.x1 && p.x <= b.x2 && p.y >= b.y1 && p.y <= b.y2;

/** Everything a layout must keep, whatever the team. Returns the layout. */
function check(agents: TreeAgentIn[], opts: TreeOptions, what: string): TreeLayout {
  const l = layoutTree(agents, opts);
  const bx = boxes(l);
  // inside the canvas
  for (const b of bx) assert.ok(b.x1 >= 0 && b.y1 >= 0 && b.x2 <= l.w + 0.5 && b.y2 <= l.h + 0.5, `${what}: ${b.key} out of the canvas ${JSON.stringify(b)} ${l.w}x${l.h}`);
  // no two overlap
  for (let i = 0; i < bx.length; i++)
    for (let j = i + 1; j < bx.length; j++) assert.ok(!overlap(bx[i], bx[j]), `${what}: ${bx[i].key} overlaps ${bx[j].key}`);
  // every agent once, or counted in a closed fold
  const ids = new Set(agents.map((a) => a.id));
  const shown = l.items.filter((i) => i.kind === "agent").map((i) => i.key);
  assert.equal(new Set(shown).size, shown.length, `${what}: an agent twice`);
  const folded = l.items.filter((i) => i.kind === "fold" && !i.open).reduce((n, i) => n + (i.count ?? 0), 0);
  assert.equal(shown.length + folded, ids.size, `${what}: shown ${shown.length} + folded ${folded} ≠ ${ids.size}`);
  // a parent before its child: workers' side down (or right), advisors' up (or left), a list down and in
  const pos = new Map<string, TreePoint>([[CHIEF, l.chief], ...l.items.map((i) => [i.key, i] as [string, TreePoint])]);
  for (const it of l.items) {
    const p = pos.get(it.parent);
    assert.ok(p, `${what}: ${it.key}'s parent ${it.parent} not drawn`);
    const [dp, dc] = l.mode === "down" ? [p.y, it.y] : l.mode === "right" ? [p.x, it.x] : [p.y, it.y];
    if (l.mode === "list") assert.ok(it.y > p.y && it.x > (it.parent === CHIEF ? 0 : p.x), `${what}: list ${it.key} not under ${it.parent}`);
    else if (it.side === "workers") assert.ok(dc > dp, `${what}: ${it.key} not past ${it.parent}`);
    else assert.ok(dc < dp, `${what}: advisor ${it.key} not before ${it.parent}`);
  }
  // a line touches only its own two nodes; a shared line only the node it leaves
  for (const e of l.edges) {
    const child = l.items.find((i) => i.key === e.to)!;
    const own = new Set([child.key, child.parent]);
    for (let k = 1; k < e.path.length; k++)
      for (const b of bx) if (!own.has(b.key)) assert.ok(!crosses(e.path[k - 1], e.path[k], b), `${what}: line to ${e.to} crosses ${b.key}`);
  }
  for (const bone of l.bones)
    for (let k = 1; k < bone.length; k++)
      for (const b of bx) if (!inside(bone[0], b) && !inside(bone[bone.length - 1], b)) assert.ok(!crosses(bone[k - 1], bone[k], b), `${what}: a shared line crosses ${b.key}`);
  return l;
}

const VIEWS: [TreeOptions["view"], number][] = [
  ["down", 390],
  ["down", 768],
  ["down", 1440],
  ["right", 390],
  ["right", 700],
  ["right", 1440],
];

describe("agent team tree", () => {
  it("lays out 0, 1, 7, 30 and 60 agents, top down and left to right, phone to desktop, nothing overlapping", () => {
    for (const n of [0, 1, 7, 30, 60])
      for (const seed of [1, 7, 42])
        for (const [view, width] of VIEWS) {
          const agents = team(n, seed);
          check(agents, { view, width }, `${n}/${seed} ${view}@${width}`);
          // every fold open (a fold opened may show folds of its own): all of them drawn, still apart
          const open = new Set<string>();
          for (let round = 0; round < 10; round++) {
            const closed = layoutTree(agents, { view, width, open }).items.filter((i) => i.kind === "fold" && !i.open);
            if (!closed.length) break;
            for (const f of closed) open.add(f.key);
          }
          const l = check(agents, { view, width, open }, `${n}/${seed} ${view}@${width} open`);
          assert.equal(l.items.filter((i) => i.kind === "agent").length, n);
        }
  });

  it("puts advisors above (left of) the chief, workers below (right of) it, a list when narrow", () => {
    const agents: TreeAgentIn[] = [
      { id: "adv", role: "advisor", parent: null, state: "done", startedAt: at(0) },
      { id: "w1", role: "worker", parent: null, state: "running", startedAt: at(1) },
      { id: "w1a", role: "worker", parent: "w1", state: "running", startedAt: at(2) },
      { id: "w1a1", role: "advisor", parent: "w1a", state: "done", startedAt: at(3) },
    ];
    const get = (l: TreeLayout, k: string) => l.items.find((i) => i.key === k)!;
    const down = layoutTree(agents, { view: "down", width: 1200 });
    assert.equal(down.mode, "down");
    assert.ok(get(down, "adv").y < down.chief.y && get(down, "w1").y > down.chief.y);
    assert.ok(get(down, "w1a").y > get(down, "w1").y && get(down, "w1a1").y > get(down, "w1a").y);
    // (an advisor started by a worker hangs under it, on the workers' side)
    assert.equal(get(down, "w1a1").side, "workers");
    assert.deepEqual(down.items.map((i) => i.depth), [1, 1, 2, 3]);
    const right = layoutTree(agents, { view: "right", width: 1200 });
    assert.ok(get(right, "adv").x < right.chief.x && get(right, "w1").x > right.chief.x && get(right, "w1a").x > get(right, "w1").x);
    // (left to right, a parent is level with its first helper: the line runs straight)
    assert.equal(get(right, "w1a").y, get(right, "w1").y);
    const list = layoutTree(agents, { view: "right", width: LIST_BELOW - 1 });
    assert.equal(list.mode, "list");
    assert.deepEqual(list.items.map((i) => i.key), ["adv", "w1", "w1a", "w1a1"]);
  });

  it("puts the live ones first and folds a big team's finished ones per parent, never the one picked", () => {
    const agents: TreeAgentIn[] = Array.from({ length: 12 }, (_, i) => ({
      id: `w${i}`,
      role: "worker" as const,
      parent: null,
      state: i === 7 ? "running" : i === 9 ? "quiet" : "done",
      startedAt: at(i),
    }));
    agents.push({ id: "h1", role: "worker", parent: "w3", state: "running", startedAt: at(20) });
    assert.ok(agents.length > FOLD_FROM);
    const l = check(agents, { view: "down", width: 1440 }, "fold");
    const order = l.items.filter((i) => i.parent === CHIEF).map((i) => i.key);
    // running and quiet first, then the finished one holding a running helper, then the fold of the other 9
    assert.deepEqual(order, ["w7", "w9", "w3", "fold::chief:workers"]);
    const fold = l.items.find((i) => i.kind === "fold")!;
    assert.equal(fold.count, 9);
    assert.equal(fold.open, false);
    // picked: it stays out of the fold
    const kept = layoutTree(agents, { view: "down", width: 1440, keep: "w5" });
    assert.ok(kept.items.some((i) => i.key === "w5"));
    assert.equal(kept.items.find((i) => i.kind === "fold")?.count, 8);
    // opened: all shown, the fold after them, to close them again
    const open = layoutTree(agents, { view: "down", width: 1440, open: new Set([fold.key]) });
    const keys = open.items.filter((i) => i.parent === CHIEF).map((i) => i.key);
    assert.equal(keys.length, 13);
    assert.equal(keys.at(-1), fold.key);
    // a small team doesn't fold
    assert.ok(!layoutTree(agents.slice(0, 7), { view: "down", width: 1440 }).items.some((i) => i.kind === "fold"));
  });

  it("wraps a wide row on a narrow stage instead of shrinking it, and scrolls a long column", () => {
    const agents = Array.from({ length: 30 }, (_, i) => ({ id: `w${i}`, role: "worker" as const, parent: null, state: "running", startedAt: at(i) }));
    const phone = check(agents, { view: "down", width: 390 }, "phone");
    assert.ok(phone.w <= 390, `${phone.w}`);
    assert.equal(phone.node, 48);
    const wide = check(agents, { view: "down", width: 1440 }, "wide");
    assert.ok(wide.w <= 1440 && wide.h < phone.h);
    const right = check(agents, { view: "right", width: 1440 }, "right");
    assert.ok(right.h > 1440, "a column longer than the stage: it scrolls");
  });

  it("is safe with any depth, loops and missing parents: nobody given a parent the data didn't name", () => {
    const chain = Array.from({ length: 40 }, (_, i) => ({ id: `c${i}`, role: "worker" as const, parent: i ? `c${i - 1}` : null, state: "running", startedAt: at(i) }));
    for (const [view, width] of VIEWS) {
      const l = check(chain, { view, width }, `chain ${view}@${width}`);
      assert.equal(Math.max(...l.items.map((i) => i.depth)), 40);
    }
    const odd: TreeAgentIn[] = [
      { id: "x", role: "worker", parent: "y", state: "running", startedAt: at(0) },
      { id: "y", role: "worker", parent: "x", state: "done", startedAt: at(1) },
      { id: "z", role: "worker", parent: "z", state: "done", startedAt: at(2) },
      { id: "m", role: "advisor", parent: "gone", state: "running", startedAt: at(3) },
      { id: "k", role: "worker", parent: "x", state: "failed", startedAt: at(4) },
      { id: "k", role: "worker", parent: null, state: "done", startedAt: at(5) },
    ];
    for (const [view, width] of VIEWS) {
      const l = check(odd, { view, width }, `odd ${view}@${width}`);
      const parent = new Map(l.items.map((i) => [i.key, i.parent]));
      assert.equal(parent.get("x"), CHIEF);
      assert.equal(parent.get("y"), CHIEF);
      assert.equal(parent.get("z"), CHIEF);
      assert.equal(parent.get("m"), CHIEF);
      assert.equal(l.items.find((i) => i.key === "m")?.side, "advisors");
    }
  });

  it("draws a rounded line from the parent's end", () => {
    const d = roundedPath([{ x: 0, y: 0 }, { x: 0, y: 50 }, { x: 80, y: 50 }, { x: 80, y: 60 }], 8);
    assert.match(d, /^M 0\.0 0\.0 L 0\.0 42\.0 Q 0\.0 50\.0 8\.0 50\.0 L 75\.0 50\.0 Q 80\.0 50\.0 80\.0 55\.0 L 80\.0 60\.0$/);
    assert.equal(roundedPath([]), "");
  });
});
