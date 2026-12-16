"use client";

import { ChevronDown, Crown, MemoryStick } from "lucide-react";
import { useSyncExternalStore } from "react";

import { openAgentTeam } from "@/components/agent-team-overlay";
import { usePolled } from "@/components/desktop/widget-parts";
import { fmtTokens, shortBytes, termLabel, TermDot } from "@/components/nav-status";
import { TerminalContextMenu } from "@/components/terminal-context-menu";
import type { Team } from "@/lib/agent-team";
import { distinctLabels, formatDuration } from "@/lib/agent-team-layout";
import { CHIEF_TITLE, chiefState, chiefTeam, familyLabel, footerAgents } from "@/lib/chief-of-staff";
import type { LiveTerminal } from "@/store/terminals";

import "./chief-of-staff.css";

/** "folded" while this browser folded its group of agents away; unfolded by default. */
const FOLD_KEY = "admin.sidebar.chiefTeam";

// (this browser's choice, read where it's drawn: the server draws it unfolded)
const foldListeners = new Set<() => void>();
function subscribeFold(fn: () => void) {
  foldListeners.add(fn);
  window.addEventListener("storage", fn);
  return () => {
    foldListeners.delete(fn);
    window.removeEventListener("storage", fn);
  };
}
function readFold(): boolean {
  try {
    return localStorage.getItem(FOLD_KEY) === "folded";
  } catch {
    return false;
  }
}
function writeFold(folded: boolean) {
  try {
    localStorage.setItem(FOLD_KEY, folded ? "folded" : "open");
  } catch {
    /* ignore */
  }
  for (const fn of foldListeners) fn();
}

// (whether this tab is shown: a hidden one asks for nothing)
function subscribeShown(fn: () => void) {
  document.addEventListener("visibilitychange", fn);
  return () => document.removeEventListener("visibilitychange", fn);
}
const readShown = () => document.visibilityState === "visible";

// Its agents, while the group is on screen: GET /api/claude/team for its terminal alone (strict: nobody else's
// session in its place), never with story=1 (that asks a model). Slow: the transcripts are read only for what was
// appended since, and a change in the footer's count of agents asks again at once.
const TEAM_POLL_MS = 15_000;
const TEAM_IDLE_MS = 45_000;

type TeamAnswer = { team: Team | null; terminal?: { name: string; session: string | null; hasAgents: boolean } };

const STATE_WORD: Record<string, string> = { running: "running", quiet: "quiet, nothing written for 5 minutes" };

/**
 * The Chief of Staff's row, first under the sidebar's Terminals whatever it's doing, a fine line under it: a little
 * larger than the others, a crown (the Agents overlay's) where their dot is, its name, tokens and memory as theirs,
 * and under its name what it's doing and what it has running in the background (the pane's footer: the same poll as
 * the rest). A click opens it, a right-click is the terminals' menu, as on the other rows. Under it, joined by a thin
 * line, its agents at work (its subagents, the Agents overlay's: no terminal is recorded as its worker), each opening
 * the overlay on it; the group folds (remembered here). `listed`: the list is on screen (not the phone's closed
 * drawer): only then are its agents asked for.
 */
export function ChiefRow({
  t,
  padLeft,
  listed,
  onOpen,
  onNavigate,
}: {
  t: LiveTerminal;
  /** the other rows' left padding (side.sub), so the columns line up */
  padLeft?: number | string;
  listed: boolean;
  onOpen: () => void;
  onNavigate: () => void;
}) {
  const tokens = t.tokens && t.tokens.total > 0 ? t.tokens.total : 0;
  const state = chiefState(t.status, t.background);
  const pad = typeof padLeft === "number" ? padLeft : 28;
  const folded = useSyncExternalStore(subscribeFold, readFold, () => false);
  const shown = useSyncExternalStore(subscribeShown, readShown, () => false);
  const atWork = footerAgents(t.background);
  const claude = t.status.startsWith("claude");
  const { data } = usePolled<TeamAnswer>(
    listed && shown && !folded && claude ? `/api/claude/team?terminal=${encodeURIComponent(t.name)}&strict=1&n=${atWork}` : null,
    TEAM_POLL_MS,
    // (its footer counting agents with none read yet, as just after a rename: soon again too)
    (d) => (atWork > 0 || d.team?.agents.some((a) => a.state === "running" || a.state === "quiet") ? TEAM_POLL_MS : TEAM_IDLE_MS),
  );
  // (its own session's, asked for under its name now: not the last chief's, nor another session's)
  const team =
    data?.team && data.terminal?.name === t.name && data.terminal.hasAgents && data.team.session.id === data.terminal.session
      ? data.team
      : null;
  const group = team && claude ? chiefTeam(team.agents) : null;
  const showGroup = !folded && !!group && group.live > 0;
  const showToggle = folded || showGroup;
  const labels = group ? distinctLabels(group.shown) : [];
  const rest = group
    ? [group.more ? `${group.more} more at work` : null, group.finished ? `${group.finished} finished` : null].filter(Boolean).join(" · ")
    : "";

  return (
    <div className="cos-slot">
      <div className="cos-head">
        <TerminalContextMenu name={t.name} claude={claude} chief onNavigate={onNavigate}>
          <button
            type="button"
            onClick={onOpen}
            title={
              `Open ${t.name}, the ${CHIEF_TITLE} — ${termLabel(t.status)}${t.background ? ` (${t.background})` : ""}` +
              (t.tokens ? ` · ↑ ${t.tokens.input.toLocaleString()} / ↓ ${t.tokens.output.toLocaleString()} tokens this session` : "") +
              (t.memBytes ? ` · ${shortBytes(t.memBytes)} in memory` : "")
            }
            style={{ paddingLeft: padLeft }}
            className="cos-row"
            data-toggle={showToggle ? "" : undefined}
            data-testid="chief-of-staff-row"
          >
            <span className="cos-line">
              <span className="cos-icon-box">
                <Crown className="cos-icon" aria-label={CHIEF_TITLE} />
              </span>
              <span className="cos-name">{t.name}</span>
              {tokens > 0 && <span className="cos-num">{fmtTokens(tokens)}</span>}
              {/* what it and everything it started have in memory (PSS) */}
              {!!t.memBytes && (
                <span className="cos-num" data-testid={`terminal-mem-${t.name}`}>
                  <MemoryStick />
                  {shortBytes(t.memBytes)}
                </span>
              )}
            </span>
            <span className="cos-line cos-state" data-status={t.status}>
              <TermDot status={t.status} />
              <span className="truncate">{state}</span>
            </span>
          </button>
        </TerminalContextMenu>
        {/* (beside the row, not in it: a click here folds, it doesn't open the terminal) */}
        {showToggle && (
          <button
            type="button"
            onClick={() => writeFold(!folded)}
            aria-expanded={!folded}
            aria-label={folded ? `Show the ${CHIEF_TITLE}'s agents${atWork ? ` (${atWork} at work)` : ""}` : `Fold the ${CHIEF_TITLE}'s agents away`}
            title={folded ? `Show its agents${atWork ? ` (${atWork} at work)` : ""}` : "Fold its agents away"}
            className="cos-fold"
            data-testid="chief-team-toggle"
          >
            {folded && atWork > 0 && <span className="tabular-nums">{atWork}</span>}
            <ChevronDown className="cos-fold-chevron" aria-hidden />
          </button>
        )}
      </div>
      {showGroup && team && group && (
        <div
          className="cos-team"
          style={{ marginLeft: pad + 4 }}
          role="group"
          aria-label={`The ${CHIEF_TITLE}'s agents at work`}
          data-testid="chief-team"
        >
          {group.shown.map((a, i) => {
            const kind = a.role === "advisor" ? "Advisor" : "Worker";
            const model = familyLabel(a.family);
            const meta = a.state === "quiet" ? "quiet" : a.role === "advisor" ? "advisor" : (model ?? "");
            return (
              <button
                key={a.id}
                type="button"
                onClick={() => openAgentTeam({ session: team.session.id, agent: a.id })}
                title={`${a.title}\n${kind}${model ? ` · ${model}` : ""} · ${STATE_WORD[a.state] ?? a.state} · ${formatDuration(a.durationMs)}. Opens it in the Agents overlay.`}
                aria-label={`${kind} ${labels[i]}${model ? `, ${model}` : ""}, ${a.state}`}
                className="cos-agent"
                data-role={a.role}
                data-state={a.state}
              >
                <span className="cos-agent-glyph" aria-hidden />
                <span className="cos-agent-title">{labels[i]}</span>
                {meta && <span className="cos-agent-meta">{meta}</span>}
              </button>
            );
          })}
          {rest && (
            <button
              type="button"
              onClick={() => openAgentTeam({ session: team.session.id })}
              title="All its agents, in the Agents overlay"
              className="cos-agent cos-agent-rest"
            >
              {rest}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
