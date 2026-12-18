"use client";

import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { Check, Crown, Hammer, Hourglass, Lightbulb, Loader2, Orbit, Pause, Play, Square, X } from "lucide-react";
import { type CSSProperties, useCallback, useEffect, useMemo, useState } from "react";
import { useSubject } from "subjecto/react";

import { loadTeamView, saveTeamView, TeamTree, type TeamViewChoice, TeamViewSwitch } from "@/components/agent-team-tree-view";
import { usePolled } from "@/components/desktop/widget-parts";
import type { StoryView } from "@/lib/agent-story-core";
import type { Team, TeamSessionRow } from "@/lib/agent-team";
import type { AgentDetail, AgentState, AgentSummary, ModelFamily } from "@/lib/agent-team-core";
import { distinctLabels, formatDuration, formatTokens, layoutTeam, type TeamLayout, type TeamPlace } from "@/lib/agent-team-layout";
import { formatBytes, formatDateTime, formatRelativeTime } from "@/lib/format";
import { Z_AGENT_TEAM } from "@/lib/z-layers";
import { agentTeam } from "@/store/ui";

import "./agent-team-overlay.css";

/**
 * The Agents overlay: a Claude session's team as a constellation. The session (the chief of staff) at the centre, its
 * advisors close around it (hexagons), its workers further out (circles), each coloured by its model; a running agent
 * spins and pulses, its line to the centre flowing, a finished one settles with a check. A click opens its brief, its
 * steps, its numbers and its report. Polls GET /api/claude/team (lib/agent-team.ts); every text from a transcript is
 * shown as text. Mounted once (app/layout.tsx); opened with `openAgentTeam` (a terminal window's header, ⌘K).
 * Its look is its own stylesheet's (agent-team-overlay.css, the `team-…` classes; why there, it says), and the surface
 * is set inline too: whatever happens to a stylesheet, the overlay is an opaque layer over everything, terminals too.
 */

type TeamAnswer = {
  sessions: TeamSessionRow[];
  team: Team | null;
  terminal?: { name: string; session: string | null; hasAgents: boolean };
};

/** The model families' colours; the Chief of Staff page's roll call takes them too (`to` on light, `glow` on dark). */
export const FAMILY: Record<ModelFamily, { label: string; from: string; to: string; glow: string }> = {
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
  running: "team-tone-running",
  quiet: "team-tone-quiet",
  done: "team-tone-done",
  failed: "team-tone-failed",
  stopped: "team-tone-stopped",
};

const HEX = "polygon(25% 4%, 75% 4%, 100% 50%, 75% 96%, 25% 96%, 0% 50%)";
const MOTION_KEY = "agent-team-motion";
const isLive = (s: AgentState) => s === "running" || s === "quiet";

/**
 * Opens the overlay: on a terminal's session, a session by id, or the latest session that started agents; with
 * `agent`, on that agent's panel (the sidebar's Chief of Staff group, chief-of-staff-row.tsx).
 */
export function openAgentTeam(opts: { terminal?: string; session?: string; agent?: string } = {}) {
  agentTeam.next({ open: true, terminal: opts.terminal, session: opts.session, agent: opts.agent, seq: agentTeam.getValue().seq + 1 });
}

export function AgentTeamOverlay() {
  const [state] = useSubject(agentTeam);
  const close = () => agentTeam.next({ ...agentTeam.getValue(), open: false });
  return (
    <DialogPrimitive.Root open={state.open} onOpenChange={(open) => !open && close()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop
          className="team-backdrop"
          style={{ position: "fixed", inset: 0, zIndex: Z_AGENT_TEAM, backgroundColor: "rgb(0 0 0 / 0.7)" }}
        />
        <DialogPrimitive.Popup
          className="team-popup team-space"
          style={{ position: "fixed", zIndex: Z_AGENT_TEAM, backgroundColor: "#0b0b14", color: "#f4f4f5" }}
        >
          {state.open && <TeamView key={state.seq} terminal={state.terminal} session={state.session} agent={state.agent} />}
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function sessionLabel(s: TeamSessionRow): string {
  const who = s.terminal ?? s.name ?? `${s.project.replace(/^-+/, "")} · ${s.id.slice(0, 8)}`;
  return `${who} · ${s.agents} agent${s.agents === 1 ? "" : "s"} · ${formatRelativeTime(new Date(s.lastMs))}`;
}

function TeamView({ terminal, session, agent }: { terminal?: string; session?: string; agent?: string }) {
  // The session shown: the one asked for, else pinned to whichever the first answer picked (so it never jumps to
  // another that became the latest meanwhile), until another is chosen.
  const [sid, setSid] = useState<string | null>(session ?? null);
  const [picked, setPicked] = useState<string | null>(agent ?? null);
  const [motion, setMotion] = useState(() => {
    try {
      return localStorage.getItem(MOTION_KEY) !== "off";
    } catch {
      return true;
    }
  });
  // (star, tree top down, tree left to right: this browser's choice; the agent picked stays picked across them)
  const [view, setView] = useState<TeamViewChoice>(loadTeamView);
  const chooseView = (v: TeamViewChoice) => {
    setView(v);
    saveTeamView(v);
  };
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
  // (the open panel's Now, from its story: the line under its node while it runs)
  const [storyNow, setStoryNow] = useState<{ id: string; text: string } | null>(null);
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
      <header className="team-bar border-b">
        <DialogPrimitive.Title className="flex items-center gap-2 text-sm font-semibold tracking-tight">
          <Orbit className="size-4" style={{ color: "#f0abfc" }} />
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
            className="team-select"
          >
            {sid && !sessions.some((s) => s.id === sid) && <option value={sid}>{sid.slice(0, 8)}</option>}
            {sessions.map((s) => (
              <option key={s.id} value={s.id} className="bg-zinc-900">
                {sessionLabel(s)}
              </option>
            ))}
          </select>
        )}
        <div className="team-chips">
          {(["running", "quiet", "done", "failed", "stopped"] as AgentState[]).map((s) =>
            counts[s] ? (
              <span key={s} className={`team-pill ring-1 ${STATE_TONE[s]}`}>
                {counts[s]} {STATE_LABEL[s].toLowerCase()}
              </span>
            ) : null,
          )}
        </div>
        <div className="ml-auto flex items-center gap-1">
          <TeamViewSwitch value={view} onChange={chooseView} />
          <button
            type="button"
            onClick={toggleMotion}
            aria-label={motion ? "Pause the motion" : "Play the motion"}
            title={motion ? "Pause the motion" : "Play the motion"}
            className="team-icon-btn"
          >
            {motion ? <Pause className="size-4" /> : <Play className="size-4" />}
          </button>
          <DialogPrimitive.Close aria-label="Close" className="team-icon-btn">
            <X className="size-4" />
          </DialogPrimitive.Close>
        </div>
      </header>

      {fellBack && (
        <p className="team-note">
          {data?.terminal?.session
            ? `${terminal}'s Claude session hasn't started any agents: showing the latest session that has.`
            : `No running Claude session found in ${terminal}: showing the latest session that started agents.`}
        </p>
      )}

      <div className="relative flex min-h-0 flex-1">
        {team && view !== "star" ? (
          <TeamTree
            key={team.session.id}
            agents={team.agents}
            view={view}
            motion={motion}
            selected={picked}
            onPick={setPicked}
            now={storyNow?.id === picked ? storyNow : null}
            glow={(a) => FAMILY[a.family].glow}
            chiefNode={(l) => <Chief layout={l} team={team} running={team.agents.some((a) => a.state === "running")} />}
            agentNode={(a, label, place, size) => (
              <AgentNode
                a={a}
                label={label}
                place={place}
                size={size}
                stageH={0}
                selected={a.id === picked}
                onPick={() => setPicked(a.id === picked ? null : a.id)}
              />
            )}
          />
        ) : (
          <Constellation
            team={team}
            motion={motion}
            selected={picked}
            onPick={setPicked}
            loading={!data && !failed}
            now={storyNow?.id === picked ? storyNow : null}
          />
        )}
        {team && selected && (
          <AgentPanel
            key={selected.id}
            sessionId={team.session.id}
            agent={selected}
            onClose={() => setPicked(null)}
            onNow={setStoryNow}
          />
        )}
      </div>

      <footer className="team-bar team-foot">
        <span className="flex items-center gap-1.5">
          <span className="inline-block size-3" style={{ clipPath: HEX, background: "#d4d4d8" }} /> advisor
        </span>
        <span className="flex items-center gap-1.5">
          <span className="inline-block size-3 rounded-full" style={{ background: "#d4d4d8" }} /> worker
        </span>
        {families.map((f) => (
          <span key={f} className="flex items-center gap-1.5">
            <span className="inline-block size-2.5 rounded-full" style={{ background: FAMILY[f].glow }} />
            {FAMILY[f].label}
          </span>
        ))}
        <span className="team-wide-only">An advisor is a Fable agent, or one whose brief opens by calling it an advisor.</span>
        {view !== "star" && (
          <span className="team-wide-only">A line is who started whom, from the agents&apos; own calls; one whose starter isn&apos;t known hangs under the session.</span>
        )}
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
  now,
}: {
  team: Team | null;
  motion: boolean;
  selected: string | null;
  onPick: (id: string | null) => void;
  loading: boolean;
  /** the open panel's Now, for its node */
  now: { id: string; text: string } | null;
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
  const labels = useMemo(() => {
    const l = distinctLabels(agents);
    return new Map(agents.map((a, i) => [a.id, l[i]]));
  }, [agents]);

  return (
    <div
      ref={observe}
      data-motion={motion ? "on" : "off"}
      className="team-stage relative min-h-0 min-w-0 flex-1 overflow-hidden"
      onClick={(e) => e.target === e.currentTarget && onPick(null)}
    >
      {!team ? (
        <div className="team-dim grid h-full place-items-center p-6 text-center text-sm">
          {loading ? (
            <Loader2 className="team-faint size-6 animate-spin" />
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
                a={now?.id === a.id && isLive(a.state) ? { ...a, doing: now.text } : a}
                label={labels.get(a.id) ?? a.title}
                place={place}
                size={layout.node}
                stageH={layout.h}
                selected={a.id === selected}
                onPick={() => onPick(a.id === selected ? null : a.id)}
              />
            ) : null;
          })}
          {agents.length === 0 && (
            <p className="team-dim absolute inset-x-0 text-center text-xs" style={{ bottom: 32 }}>
              This session has no agents.
            </p>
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
        {running && (
          <span className="team-halo-slow absolute inset-0 rounded-full" style={{ background: "rgb(232 121 249 / 0.3)" }} />
        )}
        <span className={`${running ? "team-spin-slow " : ""}team-chief-orbit`} />
        <span
          className="team-chief-core"
          style={{ background: "radial-gradient(circle at 32% 26%, #e0e7ff, #6366f1 46%, #a21caf 100%)" }}
        >
          <Crown className="team-glyph" strokeWidth={2.2} />
        </span>
      </span>
      <span className="team-label mt-2">
        <span className="text-xs font-semibold text-white">Chief of staff</span>
        <span className="team-label-meta">{name}</span>
        <span className="team-label-doing">{s.live ? "session running" : "session ended"}</span>
      </span>
    </div>
  );
}

function StateBadge({ state }: { state: AgentState }) {
  switch (state) {
    case "done":
      return (
        <span className="team-badge" style={{ background: "#10b981" }}>
          <Check className="size-3" strokeWidth={3} />
        </span>
      );
    case "failed":
      return (
        <span className="team-badge" style={{ background: "#ef4444" }}>
          <X className="size-3" strokeWidth={3} />
        </span>
      );
    case "stopped":
      return (
        <span className="team-badge" style={{ background: "#71717a" }}>
          <Square className="size-2.5" fill="currentColor" />
        </span>
      );
    case "quiet":
      return (
        <span className="team-badge" style={{ background: "#f59e0b" }}>
          <Hourglass className="size-3" strokeWidth={2.5} />
        </span>
      );
    default:
      return null;
  }
}

function AgentNode({
  a,
  label,
  place,
  size,
  stageH,
  selected,
  onPick,
}: {
  a: AgentSummary;
  /** its title, or told apart from a look-alike's (distinctLabels) */
  label: string;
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
      data-above={place.above || undefined}
      className="team-node group"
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
            className={`${a.state === "running" ? "team-spin" : "team-spin-slow"} team-ring`}
            style={{ borderTopColor: f.glow, borderRightColor: `${f.glow}66` }}
          />
        )}
        {selected && <span className="team-picked" />}
        <span
          className="team-shape"
          data-settled={settled || undefined}
          data-stopped={a.state === "stopped" || undefined}
          style={shape}
        >
          <Icon className="team-glyph" strokeWidth={2.2} />
        </span>
        {a.state === "failed" && <span className="team-failed-ring" />}
        <StateBadge state={a.state} />
      </span>
      {/* (on a backdrop: a line to the centre may run under it) */}
      <span className="team-label">
        <span className="team-label-title">{label}</span>
        <span className="team-label-meta">
          <span className="font-semibold" style={{ color: f.glow }}>
            {f.label}
          </span>
          {` · ${formatDuration(a.durationMs)} · ${a.toolCalls} tool${a.toolCalls === 1 ? "" : "s"}`}
        </span>
        {a.doing && (
          <span className="team-label-doing" data-live={isLive(a.state) || undefined}>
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
    <div className="team-stat" title={hint}>
      <div className="team-stat-label">{label}</div>
      <div className="team-stat-value">{value}</div>
    </div>
  );
}

function TextBlock({ text, truncated, empty }: { text: string | null; truncated?: boolean; empty: string }) {
  if (!text) return <p className="team-faint italic">{empty}</p>;
  return (
    <div className="team-text">
      {text}
      {truncated && <span className="team-faint mt-2 block italic">… (cut here: it goes on)</span>}
    </div>
  );
}

/** "claude-haiku-4-5" → "Haiku" */
function modelName(id: string): string {
  const m = id.match(/(haiku|sonnet|opus|fable)/i);
  return m ? m[1][0].toUpperCase() + m[1].slice(1).toLowerCase() : id;
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** The story of its work: a few plain lines, oldest first, and what it's doing now; all text, never HTML. */
function Story({ story, live }: { story: StoryView; live: boolean }) {
  const m = story.model;
  return (
    <section className="team-story" aria-label="The story of its work">
      <div className="team-story-head">
        <h3 className="team-h3">{live ? "What it's doing" : "What it did"}</h3>
        <span
          className="team-story-layer"
          data-layer={story.layer}
          title={
            m
              ? `Written by ${m.name} from its transcript at ${clock(m.at)}: ${formatTokens(m.tokensIn)} tokens in, ${m.tokensOut} out, ${(m.ms / 1000).toFixed(1)} s`
              : "Its own words between commands, and its commands' descriptions"
          }
        >
          {m ? `Summary by ${modelName(m.name)}` : "From its own notes"}
        </span>
        {story.pending && <Loader2 className="team-faint size-3 animate-spin" aria-label="Summarising" />}
      </div>
      {story.earlier > 0 && <p className="team-faint mb-1">… {story.earlier} earlier</p>}
      {story.lines.length > 0 ? (
        <ol className="team-story-lines" data-layer={story.layer}>
          {story.lines.map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ol>
      ) : (
        <p className="team-faint">Nothing yet.</p>
      )}
      {story.now && (
        <p className="team-story-now">
          <span className="team-story-now-tag">Now</span>
          {story.now}
        </p>
      )}
      {story.note ? (
        <p className="team-story-note" data-failed={story.note.startsWith("The summary failed") || undefined}>
          {story.note}
        </p>
      ) : (
        m && (
          <p className="team-story-note">
            {modelName(m.name)} at {clock(m.at)}
            {m.behind > 0 ? (live ? ", a few steps behind: it catches up at most once a minute" : ", before its last steps") : ""}. It
            can miss detail: the report and the commands below are the record.
          </p>
        )
      )}
    </section>
  );
}

function AgentPanel({
  sessionId,
  agent,
  onClose,
  onNow,
}: {
  sessionId: string;
  agent: AgentSummary;
  onClose: () => void;
  onNow: (now: { id: string; text: string } | null) => void;
}) {
  const live = isLive(agent.state);
  // (story=1: its story is told while its panel is open, and only then; asked again soon while one is being written)
  const { data, failed } = usePolled<{ agent: AgentDetail & { story?: StoryView } }>(
    `/api/claude/team?session=${encodeURIComponent(sessionId)}&agent=${encodeURIComponent(agent.id)}&story=1`,
    live ? 3000 : 20_000,
    (json) => (json.agent?.story?.pending ? 2000 : null),
  );
  const d = data?.agent?.id === agent.id ? data.agent : null;
  const story = d?.story ?? null;
  const nowText = live ? (story?.now ?? null) : null;
  useEffect(() => {
    onNow(nowText ? { id: agent.id, text: nowText } : null);
  }, [agent.id, nowText, onNow]);
  useEffect(() => () => onNow(null), [onNow]);
  const f = FAMILY[agent.family];
  const advisor = agent.role === "advisor";
  const wordsTitle = agent.state === "done" ? "Report" : agent.state === "failed" ? "Its last words (the error)" : "Its latest words";
  return (
    <aside
      aria-label={`Agent: ${agent.title}`}
      className="team-panel"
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
            <span className="team-pill bg-white/10 text-zinc-200">{advisor ? "Advisor" : "Worker"}</span>
            <span className="team-pill font-medium" style={{ background: f.glow, color: "#09090b" }}>
              {agent.model ?? f.label}
            </span>
            <span className={`team-pill ring-1 ${STATE_TONE[agent.state]}`}>{STATE_LABEL[agent.state]}</span>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close the agent"
          className="team-icon-btn shrink-0"
        >
          <X className="size-4" />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3 text-xs">
        {story ? (
          <Story story={story} live={live} />
        ) : (
          live &&
          agent.doing && (
            <section>
              <h3 className="team-h3">Now</h3>
              <p className="team-now">{agent.doing}</p>
            </section>
          )
        )}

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

        {!d ? (
          <div className="team-faint grid place-items-center py-8">
            {failed ? "Couldn't read this agent." : <Loader2 className="size-5 animate-spin" />}
          </div>
        ) : (
          <>
            {d.steps.length > 0 && (
              <details className="team-steps">
                <summary className="team-h3">Its latest commands ({d.steps.length})</summary>
                <ol className="space-y-1">
                  {[...d.steps].reverse().map((s, i) => (
                    <li key={`${s.at}-${i}`} className="flex min-w-0 gap-2">
                      <span className="team-faint w-16 shrink-0 tabular-nums">
                        {s.at ? new Date(s.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }) : ""}
                      </span>
                      <span className="min-w-0 truncate font-mono text-[11px] text-zinc-200" title={s.text}>
                        {s.text}
                      </span>
                    </li>
                  ))}
                </ol>
              </details>
            )}
            <section>
              <h3 className="team-h3">Brief</h3>
              <TextBlock text={d.brief} truncated={d.briefTruncated} empty="Its brief isn't in its transcript." />
            </section>
            <section>
              <h3 className="team-h3">{wordsTitle}</h3>
              <TextBlock
                text={agent.state === "failed" ? (d.error ?? d.words) : d.words}
                truncated={agent.state !== "failed" && d.wordsTruncated}
                empty={live ? "Nothing said yet." : "No report."}
              />
            </section>
            <p className="team-faint pb-2 text-[10px] break-all">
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
