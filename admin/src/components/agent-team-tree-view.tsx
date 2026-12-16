"use client";

import { ChevronUp, Network, Orbit } from "lucide-react";
import { Fragment, type PointerEvent as ReactPointerEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { TeamAgent } from "@/lib/agent-team";
import type { AgentSummary } from "@/lib/agent-team-core";
import { distinctLabels, type TeamLayout, type TeamPlace } from "@/lib/agent-team-layout";
import { layoutTree, roundedPath, type TreeItem, type TreeLayout, type TreeView } from "@/lib/agent-team-tree";

import "./agent-team-tree.css";

/**
 * The Agents overlay's tree view (agent-team-overlay.tsx shows it instead of the star when chosen): the chief of staff
 * with its advisors above (or left), its workers below (or right), each agent's helpers past it, laid out by
 * lib/agent-team-tree.ts and drawn on a canvas that scrolls (and pans with a mouse drag) when it is bigger than the
 * stage. The nodes and the chief are the overlay's own (`agentNode`, `chiefNode`), as in the star; the lines are in its
 * style: the shared ones quiet, each agent's own by its state, a running one's flowing from its parent with a spark.
 * A finished group folds into "N finished" in a big team (the layout says when); the agent picked never folds.
 */

export type TeamViewChoice = "star" | TreeView;

const VIEW_KEY = "agent-team-view";

/** The view this browser chose last: the star unless a tree was. */
export function loadTeamView(): TeamViewChoice {
  try {
    const v = localStorage.getItem(VIEW_KEY);
    return v === "down" || v === "right" ? v : "star";
  } catch {
    return "star";
  }
}

export function saveTeamView(v: TeamViewChoice): void {
  try {
    localStorage.setItem(VIEW_KEY, v);
  } catch {
    /* private mode */
  }
}

const VIEWS: { v: TeamViewChoice; label: string; turn?: boolean }[] = [
  { v: "star", label: "Star: the chief of staff in the middle" },
  { v: "down", label: "Tree, top down: advisors above, workers below" },
  { v: "right", label: "Tree, left to right: advisors left, workers right", turn: true },
];

/** Star, tree top down, tree left to right: three toggle buttons, one pressed, each reachable by Tab. */
export function TeamViewSwitch({ value, onChange }: { value: TeamViewChoice; onChange: (v: TeamViewChoice) => void }) {
  return (
    <div role="group" aria-label="Layout" className="team-views">
      {VIEWS.map(({ v, label, turn }) => {
        const Icon = v === "star" ? Orbit : Network;
        return (
          <button
            key={v}
            type="button"
            aria-pressed={value === v}
            aria-label={label}
            title={label}
            onClick={() => onChange(v)}
            className="team-view-btn"
          >
            <Icon className="size-4" style={turn ? { rotate: "-90deg" } : undefined} aria-hidden />
          </button>
        );
      })}
    </div>
  );
}

const isLive = (s: string) => s === "running" || s === "quiet";

export function TeamTree({
  agents,
  view,
  motion,
  selected,
  onPick,
  now,
  glow,
  chiefNode,
  agentNode,
}: {
  agents: TeamAgent[];
  view: TreeView;
  motion: boolean;
  selected: string | null;
  onPick: (id: string | null) => void;
  /** the open panel's Now, for its node */
  now: { id: string; text: string } | null;
  /** an agent's colour (its model's) */
  glow: (a: AgentSummary) => string;
  /** the chief of staff, centred on the layout's (cx, cy) */
  chiefNode: (layout: TeamLayout) => ReactNode;
  /** an agent's node as the star draws it, at its place */
  agentNode: (a: AgentSummary, label: string, place: TeamPlace, size: number) => ReactNode;
}) {
  const scroller = useRef<HTMLDivElement | null>(null);
  const canvas = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  const observe = useCallback((el: HTMLDivElement | null) => {
    scroller.current = el;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (key: string) =>
    setOpen((o) => {
      const n = new Set(o);
      if (!n.delete(key)) n.add(key);
      return n;
    });

  // (the places move when the stage, the members, their parents or their states do: live ones come first)
  const shape = agents.map((a) => `${a.id}:${a.role}:${a.parent ?? ""}:${a.state}:${a.startedAt ?? ""}`).join(",");
  const layout = useMemo<TreeLayout | null>(
    () =>
      width
        ? layoutTree(
            agents.map((a) => ({ id: a.id, role: a.role, parent: a.parent, state: a.state, startedAt: a.startedAt })),
            { view, width, open, keep: selected },
          )
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [width, view, open, selected, shape],
  );
  const byId = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const labels = useMemo(() => {
    const l = distinctLabels(agents);
    return new Map(agents.map((a, i) => [a.id, l[i]]));
  }, [agents]);

  // On a new view (or the first layout), the agent picked, else the chief, in sight; and the agent picked again once
  // the stage's width moves it (its panel opening narrows the stage, and the rows wrap again).
  const shownFor = useRef<string | null>(null);
  useEffect(() => {
    const el = scroller.current, c = canvas.current;
    if (!layout || !el || !c) return;
    const key = `${layout.mode}|${selected ?? ""}|${selected ? width : ""}`;
    if (shownFor.current === key) return;
    const fresh = !shownFor.current?.startsWith(`${layout.mode}|`);
    shownFor.current = key;
    if (!fresh && !selected) return;
    const it = selected ? layout.items.find((i) => i.key === selected) : null;
    const x = (it?.x ?? layout.chief.x) + c.offsetLeft, y = (it?.y ?? layout.chief.y) + c.offsetTop;
    const m = 90;
    const seen = x - m >= el.scrollLeft && x + m <= el.scrollLeft + el.clientWidth && y - m >= el.scrollTop && y + m <= el.scrollTop + el.clientHeight;
    if (!seen) el.scrollTo({ left: x - el.clientWidth / 2, top: y - el.clientHeight / 3 });
  }, [layout, selected, width]);

  // A mouse drag on the background pans (a finger scrolls by itself); a click there, not a drag, puts the panel away.
  const pan = useRef<{ x: number; y: number; left: number; top: number; moved: boolean } | null>(null);
  const [panning, setPanning] = useState(false);
  const isBackground = (t: EventTarget) => t instanceof HTMLElement && t.dataset.bg !== undefined;
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = scroller.current;
    if (!el || e.pointerType !== "mouse" || e.button !== 0 || !isBackground(e.target)) return;
    pan.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop, moved: false };
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = pan.current, el = scroller.current;
    if (!p || !el) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    if (!p.moved && Math.hypot(dx, dy) < 4) return;
    if (!p.moved) {
      p.moved = true;
      setPanning(true);
      el.setPointerCapture(e.pointerId);
    }
    el.scrollLeft = p.left - dx;
    el.scrollTop = p.top - dy;
  };
  const endPan = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (scroller.current?.hasPointerCapture(e.pointerId)) scroller.current.releasePointerCapture(e.pointerId);
    setPanning(false);
    // (the click that ends a drag comes after this: it reads `moved`, then it's cleared)
    setTimeout(() => (pan.current = null), 0);
  };

  const list = layout?.mode === "list";
  return (
    <div
      ref={observe}
      data-motion={motion ? "on" : "off"}
      data-mode={layout?.mode}
      data-panning={panning || undefined}
      data-bg
      className="team-stage team-tree"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endPan}
      onPointerCancel={endPan}
      onClick={(e) => {
        if (isBackground(e.target) && !pan.current?.moved) onPick(null);
      }}
    >
      {layout && (
        <div className="team-tree-frame" data-bg>
          <div ref={canvas} className="team-tree-canvas" data-bg style={{ width: layout.w, height: layout.h }}>
            <Lines layout={layout} byId={byId} glow={glow} />
            {chiefNode({
              cx: layout.chief.x,
              cy: layout.chief.y,
              h: layout.h,
              node: layout.node,
              chief: layout.chiefSize,
              inner: null,
              outer: null,
              places: new Map(),
            })}
            {layout.items.map((it) => {
              if (it.kind === "fold") return <FoldNode key={it.key} it={it} layout={layout} list={list} onToggle={() => toggle(it.key)} />;
              const a = byId.get(it.key);
              if (!a) return null;
              const left = it.x - layout.node / 2;
              const place: TeamPlace = list
                ? { x: left + (it.rowW ?? layout.labelW) / 2, y: it.y, ring: "outer", labelW: it.rowW ?? layout.labelW, above: false }
                : { x: it.x, y: it.y, ring: "outer", labelW: layout.labelW, above: false };
              const shown = now?.id === a.id && isLive(a.state) ? { ...a, doing: now.text } : a;
              return <Fragment key={a.id}>{agentNode(shown, labels.get(a.id) ?? a.title, place, layout.node)}</Fragment>;
            })}
            {agents.length === 0 && (
              <p className="team-dim absolute inset-x-0 text-center text-xs" style={{ top: layout.chief.y + layout.chiefSize / 2 + 72 }}>
                This session has no agents.
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/* ------------------------------ the lines ------------------------------ */

function Lines({ layout, byId, glow }: { layout: TreeLayout; byId: Map<string, TeamAgent>; glow: (a: AgentSummary) => string }) {
  const settled: ReactNode[] = [];
  const live: ReactNode[] = [];
  const sparks: ReactNode[] = [];
  for (const e of layout.edges) {
    const a = byId.get(e.to);
    const drop = roundedPath(e.drop, 6);
    if (!a) {
      settled.push(<path key={e.to} d={drop} fill="none" stroke="#a1a1aa" strokeOpacity={0.45} strokeWidth={1.2} strokeDasharray="2 5" />);
      continue;
    }
    const g = glow(a);
    switch (a.state) {
      case "running": {
        const full = roundedPath(e.path, 10);
        live.push(
          <g key={e.to}>
            <path d={full} fill="none" stroke={g} strokeOpacity={0.18} strokeWidth={4} />
            <path className="team-flow" d={full} fill="none" stroke={g} strokeOpacity={0.9} strokeWidth={1.6} strokeDasharray="6 8" strokeLinecap="round" />
          </g>,
        );
        // (a spark running out along the line, the work going out; shown only with motion)
        sparks.push(
          <span
            key={`spark-${e.to}`}
            aria-hidden
            className="team-spark pointer-events-none absolute top-0 left-0 size-2 rounded-full"
            style={{
              offsetPath: `path("${full}")`,
              offsetRotate: "0deg",
              background: g,
              boxShadow: `0 0 10px 3px ${g}`,
              animationDelay: `${(a.id.charCodeAt(1) % 10) * 0.13}s`,
            }}
          />,
        );
        break;
      }
      case "quiet":
        live.push(<path key={e.to} d={roundedPath(e.path, 10)} fill="none" stroke={g} strokeOpacity={0.45} strokeWidth={1.2} strokeDasharray="3 7" />);
        break;
      case "failed":
        settled.push(<path key={e.to} d={drop} fill="none" stroke="#f87171" strokeOpacity={0.7} strokeWidth={1.4} strokeDasharray="5 5" />);
        break;
      case "stopped":
        settled.push(<path key={e.to} d={drop} fill="none" stroke="#a1a1aa" strokeOpacity={0.4} strokeWidth={1.2} strokeDasharray="1 5" strokeLinecap="round" />);
        break;
      default:
        settled.push(<path key={e.to} d={drop} fill="none" stroke={g} strokeOpacity={0.35} strokeWidth={1.4} />);
    }
  }
  return (
    <>
      <svg className="pointer-events-none absolute inset-0" width={layout.w} height={layout.h} aria-hidden>
        {layout.bones.map((b, i) => (
          <path key={i} d={roundedPath(b, 0)} fill="none" stroke="rgb(255 255 255 / 0.16)" strokeWidth={1.4} />
        ))}
        {settled}
        {live}
      </svg>
      {sparks}
    </>
  );
}

/* ------------------------------ a fold ------------------------------ */

function FoldNode({ it, layout, list, onToggle }: { it: TreeItem; layout: TreeLayout; list: boolean; onToggle: () => void }) {
  const size = Math.round(layout.node * 0.8);
  const n = it.count ?? 0;
  const w = list ? (it.rowW ?? layout.labelW) : layout.labelW;
  const left = list ? it.x - size / 2 : it.x - w / 2;
  const what = `${n} finished agent${n === 1 ? "" : "s"}`;
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={!!it.open}
      aria-label={it.open ? `Fold the ${what} again` : `Show the ${what}`}
      title={it.open ? `Fold the ${what} again` : `Show the ${what}`}
      className="team-fold group"
      style={{ left, top: it.y - size / 2, width: w }}
    >
      <span className="team-fold-dot" style={{ width: size, height: size }}>
        {it.open ? <ChevronUp className="size-4" strokeWidth={2.4} /> : `+${n}`}
      </span>
      <span className="team-label">
        <span className="team-label-title">{it.open ? "Fold them again" : `${n} finished`}</span>
        <span className="team-label-meta">{it.open ? `${n} finished, shown` : "done, stopped or failed"}</span>
      </span>
    </button>
  );
}
