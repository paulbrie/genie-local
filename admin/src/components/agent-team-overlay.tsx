"use client";

import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { Check, Crown, Hammer, Hourglass, Lightbulb, Loader2, Orbit, Pause, Play, Square, X } from "lucide-react";
import { type CSSProperties, useCallback, useMemo, useState } from "react";
import { useSubject } from "subjecto/react";

import { usePolled } from "@/components/desktop/widget-parts";
import type { Team, TeamSessionRow } from "@/lib/agent-team";
import type { AgentDetail, AgentState, AgentSummary, ModelFamily } from "@/lib/agent-team-core";
import { formatDuration, formatTokens, layoutTeam, type TeamLayout, type TeamPlace } from "@/lib/agent-team-layout";
import { formatBytes, formatDateTime, formatRelativeTime } from "@/lib/format";
import { Z_AGENT_TEAM } from "@/lib/z-layers";
import { agentTeam } from "@/store/ui";

/**
 * The Agents overlay: a Claude session's team as a constellation. The session (the chief of staff) at the centre, its
 * advisors close around it (hexagons), its workers further out (circles), each coloured by its model; a running agent
 * spins and pulses, its line to the centre flowing, a finished one settles with a check. A click opens its brief, its
 * steps, its numbers and its report. Polls GET /api/claude/team (lib/agent-team.ts); every text from a transcript is
 * shown as text. Mounted once (app/layout.tsx); opened with `openAgentTeam` (a terminal window's header, ⌘K).
 */

type TeamAnswer = {
  sessions: TeamSessionRow[];
  team: Team | null;
  terminal?: { name: string; session: string | null; hasAgents: boolean };
};

const FAMILY: Record<ModelFamily, { label: string; from: string; to: string; glow: string }> = {
  fable: { label: "Fable", from: "#e9d5ff", to: "#7c3aed", glow: "#c084fc" },
  opus: { label: "Opus", from: "#fed7aa", to: "#ea580c", glow: "#fb923c" },
  sonnet: { label: "Sonnet", from: "#bae6fd", to: "#0284c7", glow: "#38bdf8" },
  haiku: { label: "Haiku", from: "#bbf7d0", to: "#16a34a", glow: "#4ade80" },
  other: { label: "Other model", from: "#e2e8f0", to: "#475569", glow: "#94a3b8" },
};

const STATE_LABEL: Record<AgentState, string> = {
  running: "Running",
  quiet: "Quiet",
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
};

const STATE_TONE: Record<AgentState, string> = {
  running: "bg-sky-400/15 text-sky-200 ring-sky-400/30",
  quiet: "bg-amber-400/15 text-amber-200 ring-amber-400/30",
  done: "bg-emerald-400/15 text-emerald-200 ring-emerald-400/30",
  failed: "bg-red-500/15 text-red-200 ring-red-400/40",
  stopped: "bg-zinc-400/15 text-zinc-300 ring-zinc-400/30",
};

const HEX = "polygon(25% 4%, 75% 4%, 100% 50%, 75% 96%, 25% 96%, 0% 50%)";
const MOTION_KEY = "agent-team-motion";
const isLive = (s: AgentState) => s === "running" || s === "quiet";

/** Opens the overlay: on a terminal's session, a session by id, or the latest session that started agents. */
export function openAgentTeam(opts: { terminal?: string; session?: string } = {}) {
  agentTeam.next({ open: true, terminal: opts.terminal, session: opts.session, seq: agentTeam.getValue().seq + 1 });
}

export function AgentTeamOverlay() {
  const [state] = useSubject(agentTeam);
  const close = () => agentTeam.next({ ...agentTeam.getValue(), open: false });
  return (
    <DialogPrimitive.Root open={state.open} onOpenChange={(open) => !open && close()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop
          className="fixed inset-0 bg-black/55 duration-150 supports-backdrop-filter:backdrop-blur-sm data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0"
          style={{ zIndex: Z_AGENT_TEAM }}
        />
        <DialogPrimitive.Popup
          className="team-space fixed inset-0 flex flex-col overflow-hidden text-zinc-100 shadow-2xl outline-none duration-150 sm:inset-4 sm:rounded-2xl sm:ring-1 sm:ring-white/10 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0"
          style={{ zIndex: Z_AGENT_TEAM }}
        >
          {state.open && <TeamView key={state.seq} terminal={state.terminal} session={state.session} />}
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function sessionLabel(s: TeamSessionRow): string {
  const who = s.terminal ?? s.name ?? `${s.project.replace(/^-+/, "")} · ${s.id.slice(0, 8)}`;
  return `${who} · ${s.agents} agent${s.agents === 1 ? "" : "s"} · ${formatRelativeTime(new Date(s.lastMs))}`;
}

function TeamView({ terminal, session }: { terminal?: string; session?: string }) {
  // The session shown: the one asked for, else pinned to whichever the first answer picked (so it never jumps to
  // another that became the latest meanwhile), until another is chosen.
  const [sid, setSid] = useState<string | null>(session ?? null);
  const [picked, setPicked] = useState<string | null>(null);
  const [motion, setMotion] = useState(() => {
    try {
      return localStorage.getItem(MOTION_KEY) !== "off";
    } catch {
      return true;
    }
  });
  const path = sid
    ? `/api/claude/team?session=${encodeURIComponent(sid)}`
    : `/api/claude/team${terminal ? `?terminal=${encodeURIComponent(terminal)}` : ""}`;
  const { data, failed } = usePolled<TeamAnswer>(path, 2500, (d) =>
    d.team?.agents.some((a) => isLive(a.state)) ? 2500 : 6000,
  );
  const team = data?.team && (!sid || data.team.session.id === sid) ? data.team : null;
  if (!sid && data?.team) setSid(data.team.session.id);
  const sessions = data?.sessions ?? [];
  const selected = team?.agents.find((a) => a.id === picked) ?? null;
  const fellBack = !!terminal && !!data?.terminal && !data.terminal.hasAgents && sid === data.team?.session.id;

  const toggleMotion = () => {
    setMotion((m) => {
      try {
        localStorage.setItem(MOTION_KEY, m ? "off" : "on");
      } catch {
        /* private mode */
      }
      return !m;
    });
  };

  const counts = useMemo(() => {
    const c: Partial<Record<AgentState, number>> = {};
    for (const a of team?.agents ?? []) c[a.state] = (c[a.state] ?? 0) + 1;
    return c;
  }, [team]);
  const families = useMemo(() => [...new Set((team?.agents ?? []).map((a) => a.family))], [team]);

  return (
    <>
      <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-white/10 bg-black/25 px-3 py-2 sm:px-4">
        <DialogPrimitive.Title className="flex items-center gap-2 text-sm font-semibold tracking-tight">
          <Orbit className="size-4 text-fuchsia-300" />
          Agents
        </DialogPrimitive.Title>
        {sessions.length > 0 && (
          <select
            value={sid ?? ""}
            onChange={(e) => {
              setSid(e.target.value);
              setPicked(null);
            }}
            aria-label="Claude session"
            className="h-7 min-w-0 flex-1 basis-40 truncate rounded-md border border-white/15 bg-white/5 px-2 text-xs text-zinc-100 outline-none focus-visible:ring-2 focus-visible:ring-fuchsia-300/60 sm:max-w-96 sm:flex-none"
          >
            {sid && !sessions.some((s) => s.id === sid) && <option value={sid}>{sid.slice(0, 8)}</option>}
            {sessions.map((s) => (
              <option key={s.id} value={s.id} className="bg-zinc-900">
                {sessionLabel(s)}
              </option>
            ))}
          </select>
        )}
        <div className="order-last flex basis-full flex-wrap items-center gap-1.5 text-[11px] sm:order-none sm:basis-auto">
          {(["running", "quiet", "done", "failed", "stopped"] as AgentState[]).map((s) =>
            counts[s] ? (
              <span key={s} className={`rounded-full px-2 py-0.5 ring-1 ${STATE_TONE[s]}`}>
                {counts[s]} {STATE_LABEL[s].toLowerCase()}
              </span>
            ) : null,
          )}
        </div>
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={toggleMotion}
            aria-label={motion ? "Pause the motion" : "Play the motion"}
            title={motion ? "Pause the motion" : "Play the motion"}
            className="rounded-md p-1.5 text-zinc-300 hover:bg-white/10 hover:text-white"
          >
            {motion ? <Pause className="size-4" /> : <Play className="size-4" />}
          </button>
          <DialogPrimitive.Close
            aria-label="Close"
            className="rounded-md p-1.5 text-zinc-300 hover:bg-white/10 hover:text-white"
          >
            <X className="size-4" />
          </DialogPrimitive.Close>
        </div>
      </header>

      {fellBack && (
        <p className="shrink-0 border-b border-white/10 bg-amber-400/10 px-4 py-1.5 text-[11px] text-amber-100">
          {data?.terminal?.session
            ? `${terminal}'s Claude session hasn't started any agents: showing the latest session that has.`
            : `No running Claude session found in ${terminal}: showing the latest session that started agents.`}
        </p>
      )}

      <div className="relative flex min-h-0 flex-1">
        <Constellation team={team} motion={motion} selected={picked} onPick={setPicked} loading={!data && !failed} />
        {team && selected && (
          <AgentPanel key={selected.id} sessionId={team.session.id} agent={selected} onClose={() => setPicked(null)} />
        )}
      </div>

      <footer className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t border-white/10 bg-black/25 px-3 py-1.5 text-[10px] text-zinc-400 sm:px-4">
        <span className="flex items-center gap-1.5">
          <span className="inline-block size-3 bg-zinc-300" style={{ clipPath: HEX }} /> advisor
        </span>
        <span className="flex items-center gap-1.5">
          <span className="inline-block size-3 rounded-full bg-zinc-300" /> worker
        </span>
        {families.map((f) => (
          <span key={f} className="flex items-center gap-1.5">
            <span className="inline-block size-2.5 rounded-full" style={{ background: FAMILY[f].glow }} />
            {FAMILY[f].label}
          </span>
        ))}
        <span className="hidden md:inline">An advisor is a Fable agent, or one its brief calls an advisor.</span>
        <span className="ml-auto">
          {failed ? "Couldn't refresh" : team ? `Updated ${new Date(team.generatedAt).toLocaleTimeString()}` : ""}
        </span>
      </footer>
    </>
  );
}

/* ------------------------------ the constellation ------------------------------ */

function Constellation({
  team,
  motion,
  selected,
  onPick,
  loading,
}: {
  team: Team | null;
  motion: boolean;
  selected: string | null;
  onPick: (id: string | null) => void;
  loading: boolean;
}) {
  const [size, setSize] = useState({ w: 0, h: 0 });
  const observe = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);
  const agents = useMemo(() => team?.agents ?? [], [team]);
  const roles = agents.map((a) => `${a.id}:${a.role}`).join(",");
  const layout = useMemo(
    () => (size.w && size.h ? layoutTeam(size.w, size.h, agents.map((a) => ({ id: a.id, role: a.role }))) : null),
    // (the places move only when the stage or the team's members do, not at every poll)
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [size.w, size.h, roles],
  );
  const anyRunning = agents.some((a) => a.state === "running");

  return (
    <div
      ref={observe}
      data-motion={motion ? "on" : "off"}
      className="team-stage relative min-h-0 min-w-0 flex-1 overflow-hidden"
      onClick={(e) => e.target === e.currentTarget && onPick(null)}
    >
      {!team ? (
        <div className="grid h-full place-items-center p-6 text-center text-sm text-zinc-400">
          {loading ? (
            <Loader2 className="size-6 animate-spin text-zinc-500" />
          ) : (
            <p className="max-w-md">
              No Claude session has started agents yet. When one uses its Agent tool, its team shows here: the agents,
              their briefs, models and reports.
            </p>
          )}
        </div>
      ) : layout ? (
        <>
          <Links layout={layout} agents={agents} />
          <Chief layout={layout} team={team} running={anyRunning} />
          {agents.map((a) => {
            const place = layout.places.get(a.id);
            return place ? (
              <AgentNode
                key={a.id}
                a={a}
                place={place}
                size={layout.node}
                stageH={layout.h}
                selected={a.id === selected}
                onPick={() => onPick(a.id === selected ? null : a.id)}
              />
            ) : null;
          })}
          {agents.length === 0 && (
            <p className="absolute inset-x-0 bottom-6 text-center text-xs text-zinc-400">This session has no agents.</p>
          )}
        </>
      ) : null}
    </div>
  );
}

function linkPath(l: TeamLayout, p: TeamPlace): string {
  const mx = (l.cx + p.x) / 2, my = (l.cy + p.y) / 2;
  const dx = p.x - l.cx, dy = p.y - l.cy;
  // (a gentle bow, all one way round)
  const q = 0.1;
  return `M ${l.cx.toFixed(1)} ${l.cy.toFixed(1)} Q ${(mx - dy * q).toFixed(1)} ${(my + dx * q).toFixed(1)} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
}

function Links({ layout, agents }: { layout: TeamLayout; agents: AgentSummary[] }) {
  return (
    <>
      <svg className="pointer-events-none absolute inset-0 size-full" aria-hidden>
        {layout.outer && (
          <ellipse cx={layout.cx} cy={layout.cy} rx={layout.outer.rx} ry={layout.outer.ry} fill="none" stroke="rgb(255 255 255 / 0.07)" strokeDasharray="2 6" />
        )}
        {layout.inner && (
          <ellipse cx={layout.cx} cy={layout.cy} rx={layout.inner.rx} ry={layout.inner.ry} fill="none" stroke="rgb(216 180 254 / 0.12)" strokeDasharray="2 6" />
        )}
        {agents.map((a) => {
          const p = layout.places.get(a.id);
          if (!p) return null;
          const glow = FAMILY[a.family].glow;
          const d = linkPath(layout, p);
          switch (a.state) {
            case "running":
              return (
                <g key={a.id}>
                  <path d={d} fill="none" stroke={glow} strokeOpacity={0.18} strokeWidth={4} />
                  <path className="team-flow" d={d} fill="none" stroke={glow} strokeOpacity={0.9} strokeWidth={1.6} strokeDasharray="6 8" strokeLinecap="round" />
                </g>
              );
            case "quiet":
              return <path key={a.id} d={d} fill="none" stroke={glow} strokeOpacity={0.45} strokeWidth={1.2} strokeDasharray="3 7" />;
            case "failed":
              return <path key={a.id} d={d} fill="none" stroke="#f87171" strokeOpacity={0.7} strokeWidth={1.4} strokeDasharray="5 5" />;
            case "stopped":
              return <path key={a.id} d={d} fill="none" stroke="#a1a1aa" strokeOpacity={0.4} strokeWidth={1.2} strokeDasharray="1 5" strokeLinecap="round" />;
            default:
              return <path key={a.id} d={d} fill="none" stroke={glow} strokeOpacity={0.35} strokeWidth={1.4} />;
          }
        })}
      </svg>
      {agents.map((a) => {
        const p = layout.places.get(a.id);
        if (!p || a.state !== "running") return null;
        const glow = FAMILY[a.family].glow;
        // (a spark running out along the line, the work going out; shown only with motion)
        return (
          <span
            key={`spark-${a.id}`}
            aria-hidden
            className="team-spark pointer-events-none absolute top-0 left-0 size-2 rounded-full"
            style={{
              offsetPath: `path("${linkPath(layout, p)}")`,
              offsetRotate: "0deg",
              background: glow,
              boxShadow: `0 0 10px 3px ${glow}`,
              animationDelay: `${(a.id.charCodeAt(1) % 10) * 0.13}s`,
            }}
          />
        );
      })}
    </>
  );
}

function Chief({ layout, team, running }: { layout: TeamLayout; team: Team; running: boolean }) {
  const s = team.session;
  const name = s.terminal ?? s.name ?? `Session ${s.id.slice(0, 8)}`;
  const w = 168;
  return (
    <div
      className="pointer-events-none absolute flex flex-col items-center"
      style={{ left: layout.cx - w / 2, top: layout.cy - layout.chief / 2, width: w }}
    >
      <span className="relative block" style={{ width: layout.chief, height: layout.chief }}>
        {running && <span className="team-halo-slow absolute inset-0 rounded-full bg-fuchsia-400/30" />}
        <span
          className={`${running ? "team-spin-slow " : ""}absolute -inset-2 rounded-full border border-dashed border-white/25`}
        />
        <span
          className="absolute inset-0 grid place-items-center rounded-full shadow-[0_0_44px_-6px] shadow-fuchsia-500/70 ring-1 ring-white/30"
          style={{ background: "radial-gradient(circle at 32% 26%, #e0e7ff, #6366f1 46%, #a21caf 100%)" }}
        >
          <Crown className="size-[44%] text-white drop-shadow" strokeWidth={2.2} />
        </span>
      </span>
      <span className="mt-2 flex max-w-full flex-col items-center rounded-md bg-[#0b0b14]/75 px-1.5 py-0.5">
        <span className="text-xs font-semibold text-white">Chief of staff</span>
        <span className="max-w-full truncate text-[10px] text-zinc-300">{name}</span>
        <span className="text-[10px] text-zinc-500">{s.live ? "session running" : "session ended"}</span>
      </span>
    </div>
  );
}

function StateBadge({ state }: { state: AgentState }) {
  const base = "absolute -right-1 -bottom-1 grid size-5 place-items-center rounded-full ring-2 ring-[#0b0b14]";
  switch (state) {
    case "done":
      return (
        <span className={`${base} bg-emerald-500`}>
          <Check className="size-3 text-white" strokeWidth={3} />
        </span>
      );
    case "failed":
      return (
        <span className={`${base} bg-red-500`}>
          <X className="size-3 text-white" strokeWidth={3} />
        </span>
      );
    case "stopped":
      return (
        <span className={`${base} bg-zinc-500`}>
          <Square className="size-2.5 fill-white text-white" />
        </span>
      );
    case "quiet":
      return (
        <span className={`${base} bg-amber-500`}>
          <Hourglass className="size-3 text-white" strokeWidth={2.5} />
        </span>
      );
    default:
      return null;
  }
}

function AgentNode({
  a,
  place,
  size,
  stageH,
  selected,
  onPick,
}: {
  a: AgentSummary;
  place: TeamPlace;
  size: number;
  stageH: number;
  selected: boolean;
  onPick: () => void;
}) {
  const f = FAMILY[a.family];
  const advisor = a.role === "advisor";
  const Icon = advisor ? Lightbulb : Hammer;
  const shape: CSSProperties = {
    background: `radial-gradient(circle at 32% 26%, ${f.from}, ${f.to} 80%)`,
    clipPath: advisor ? HEX : undefined,
    borderRadius: advisor ? undefined : "9999px",
  };
  const settled = a.state === "done" || a.state === "stopped" || a.state === "failed";
  return (
    <button
      type="button"
      onClick={onPick}
      aria-pressed={selected}
      aria-label={`${a.title}. ${advisor ? "Advisor" : "Worker"}, ${f.label}, ${STATE_LABEL[a.state].toLowerCase()}.`}
      title={a.title}
      className={`group absolute flex items-center rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-white/70 ${
        place.above ? "flex-col-reverse" : "flex-col"
      }`}
      // (above the centre its label is over it, held by the node's bottom edge; below, under it)
      style={
        place.above
          ? { left: place.x - place.labelW / 2, bottom: stageH - (place.y + size / 2), width: place.labelW }
          : { left: place.x - place.labelW / 2, top: place.y - size / 2, width: place.labelW }
      }
    >
      <span className="relative block" style={{ width: size, height: size }}>
        {a.state === "running" && (
          <span className="team-halo absolute inset-0 rounded-full" style={{ background: f.glow, opacity: 0.4 }} />
        )}
        {isLive(a.state) && (
          <span
            className={`${a.state === "running" ? "team-spin" : "team-spin-slow"} absolute -inset-[6px] rounded-full border-2 border-transparent`}
            style={{ borderTopColor: f.glow, borderRightColor: `${f.glow}66` }}
          />
        )}
        {selected && <span className="absolute -inset-[10px] rounded-full ring-2 ring-white/85" />}
        <span
          className={`absolute inset-0 grid place-items-center shadow-lg transition-transform duration-150 group-hover:scale-110 ${
            a.state === "stopped" ? "grayscale" : ""
          } ${settled ? "opacity-85" : ""}`}
          style={shape}
        >
          <Icon className="size-[44%] text-white drop-shadow" strokeWidth={2.2} />
        </span>
        {a.state === "failed" && <span className="absolute -inset-[3px] rounded-full ring-2 ring-red-400/80" />}
        <StateBadge state={a.state} />
      </span>
      {/* (on a backdrop: a line to the centre may run under it) */}
      <span
        className={`${place.above ? "mb-1.5" : "mt-1.5"} flex max-w-full flex-col items-center rounded-md bg-[#0b0b14]/75 px-1.5 py-0.5`}
      >
        <span className="line-clamp-2 text-center text-[11px] leading-tight font-medium break-words text-zinc-100">
          {a.title}
        </span>
        <span className="mt-0.5 max-w-full truncate text-[10px] text-zinc-400">
          <span className="font-semibold" style={{ color: f.glow }}>
            {f.label}
          </span>
          {` · ${formatDuration(a.durationMs)} · ${a.toolCalls} tool${a.toolCalls === 1 ? "" : "s"}`}
        </span>
        {a.doing && (
          <span className={`max-w-full truncate text-[10px] ${isLive(a.state) ? "text-zinc-300 italic" : "text-zinc-500"}`}>
            {a.doing}
          </span>
        )}
      </span>
    </button>
  );
}

/* ------------------------------ one agent ------------------------------ */

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="min-w-0 rounded-lg bg-white/5 px-2.5 py-1.5 ring-1 ring-white/10" title={hint}>
      <div className="text-[10px] text-zinc-400">{label}</div>
      <div className="truncate text-sm font-medium text-zinc-100 tabular-nums">{value}</div>
    </div>
  );
}

function TextBlock({ text, truncated, empty }: { text: string | null; truncated?: boolean; empty: string }) {
  if (!text) return <p className="text-zinc-500 italic">{empty}</p>;
  return (
    <div className="max-h-[42vh] overflow-y-auto rounded-lg bg-black/30 p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-zinc-200 ring-1 ring-white/10 [overflow-wrap:anywhere]">
      {text}
      {truncated && <span className="mt-2 block text-zinc-500 italic">… (cut here: it goes on)</span>}
    </div>
  );
}

function AgentPanel({ sessionId, agent, onClose }: { sessionId: string; agent: AgentSummary; onClose: () => void }) {
  const live = isLive(agent.state);
  const { data, failed } = usePolled<{ agent: AgentDetail }>(
    `/api/claude/team?session=${encodeURIComponent(sessionId)}&agent=${encodeURIComponent(agent.id)}`,
    live ? 3000 : 20_000,
  );
  const d = data?.agent?.id === agent.id ? data.agent : null;
  const f = FAMILY[agent.family];
  const advisor = agent.role === "advisor";
  const wordsTitle = agent.state === "done" ? "Report" : agent.state === "failed" ? "Its last words (the error)" : "Its latest words";
  return (
    <aside
      aria-label={`Agent: ${agent.title}`}
      className="absolute inset-0 z-10 flex min-w-0 flex-col border-l border-white/10 bg-[#0d0d18]/95 backdrop-blur-md sm:static sm:w-[27rem] sm:shrink-0"
    >
      <div className="flex shrink-0 items-start gap-3 border-b border-white/10 px-4 py-3">
        <span
          className="mt-0.5 grid size-9 shrink-0 place-items-center"
          style={{
            background: `radial-gradient(circle at 32% 26%, ${f.from}, ${f.to} 80%)`,
            clipPath: advisor ? HEX : undefined,
            borderRadius: advisor ? undefined : "9999px",
          }}
        >
          {advisor ? <Lightbulb className="size-4 text-white" /> : <Hammer className="size-4 text-white" />}
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="line-clamp-3 text-sm leading-snug font-semibold break-words text-white">{agent.title}</h2>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="rounded-full bg-white/10 px-2 py-0.5 text-zinc-200">{advisor ? "Advisor" : "Worker"}</span>
            <span className="rounded-full px-2 py-0.5 font-medium text-zinc-950" style={{ background: f.glow }}>
              {agent.model ?? f.label}
            </span>
            <span className={`rounded-full px-2 py-0.5 ring-1 ${STATE_TONE[agent.state]}`}>{STATE_LABEL[agent.state]}</span>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close the agent"
          className="shrink-0 rounded-md p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
        >
          <X className="size-4" />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3 text-xs">
        <div className="grid grid-cols-2 gap-2">
          <Stat label="Started" value={agent.startedAt ? new Date(agent.startedAt).toLocaleTimeString() : "—"} hint={formatDateTime(agent.startedAt)} />
          <Stat label={live ? "Running for" : "Took"} value={formatDuration(agent.durationMs)} />
          <Stat label="Tool calls" value={`${agent.toolCalls}${agent.toolErrors ? ` · ${agent.toolErrors} failed` : ""}`} />
          <Stat
            label="Last wrote"
            value={formatDuration(agent.quietMs) + " ago"}
            hint={agent.lastAt ? formatDateTime(agent.lastAt) : undefined}
          />
          <Stat
            label="Context now"
            value={`${formatTokens(agent.tokens.context)} tokens`}
            hint="Its latest turn's input: what it holds in mind"
          />
          <Stat
            label="Written"
            value={`${formatTokens(agent.tokens.output)} tokens`}
            hint="Output tokens over all its turns"
          />
          <Stat
            label="Read from cache"
            value={formatTokens(agent.tokens.cacheRead)}
            hint="Input tokens read from the prompt cache, over all its turns"
          />
          <Stat
            label="Fresh input"
            value={formatTokens(agent.tokens.input + agent.tokens.cacheWrite)}
            hint={`Uncached input ${formatTokens(agent.tokens.input)}, written to the cache ${formatTokens(agent.tokens.cacheWrite)}`}
          />
        </div>

        {live && agent.doing && (
          <section>
            <h3 className="mb-1 text-[11px] font-semibold tracking-wide text-zinc-400 uppercase">Now</h3>
            <p className="rounded-lg bg-sky-400/10 px-3 py-2 text-sky-100 ring-1 ring-sky-400/20 [overflow-wrap:anywhere]">{agent.doing}</p>
          </section>
        )}

        {!d ? (
          <div className="grid place-items-center py-8 text-zinc-500">
            {failed ? "Couldn't read this agent." : <Loader2 className="size-5 animate-spin" />}
          </div>
        ) : (
          <>
            {d.steps.length > 0 && (
              <section>
                <h3 className="mb-1 text-[11px] font-semibold tracking-wide text-zinc-400 uppercase">Latest steps</h3>
                <ol className="space-y-1">
                  {[...d.steps].reverse().map((s, i) => (
                    <li key={`${s.at}-${i}`} className="flex min-w-0 gap-2">
                      <span className="w-16 shrink-0 text-zinc-500 tabular-nums">
                        {s.at ? new Date(s.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }) : ""}
                      </span>
                      <span className="min-w-0 truncate font-mono text-[11px] text-zinc-200" title={s.text}>
                        {s.text}
                      </span>
                    </li>
                  ))}
                </ol>
              </section>
            )}
            <section>
              <h3 className="mb-1 text-[11px] font-semibold tracking-wide text-zinc-400 uppercase">Brief</h3>
              <TextBlock text={d.brief} truncated={d.briefTruncated} empty="Its brief isn't in its transcript." />
            </section>
            <section>
              <h3 className="mb-1 text-[11px] font-semibold tracking-wide text-zinc-400 uppercase">{wordsTitle}</h3>
              <TextBlock
                text={agent.state === "failed" ? (d.error ?? d.words) : d.words}
                truncated={agent.state !== "failed" && d.wordsTruncated}
                empty={live ? "Nothing said yet." : "No report."}
              />
            </section>
            <p className="pb-2 text-[10px] break-all text-zinc-500">
              {agent.id} · {formatBytes(d.size)}
              {d.cwd ? ` · ${d.cwd}` : ""}
              {d.partial ? " · too big to read whole: counted from its last 8 MB" : ""}
            </p>
          </>
        )}
      </div>
    </aside>
  );
}
