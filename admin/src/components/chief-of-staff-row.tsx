"use client";

import { ChevronDown, Crown, MemoryStick } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";

import { usePolled } from "@/components/desktop/widget-parts";
import { fmtTokens, shortBytes, termLabel, TermDot } from "@/components/nav-status";
import { TerminalContextMenu } from "@/components/terminal-context-menu";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import type { Team } from "@/lib/agent-team";
import { distinctLabels, formatDuration } from "@/lib/agent-team-format";
import { STAFF_OPEN_EVENT, leavePendingStaff, staffHref, staffOfAgent } from "@/lib/chief/staff-detail-core";
import type { TeamData } from "@/lib/chief/chat-api";
import { BASE_PATH } from "@/lib/config";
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

// Its tooltips (the shared one, not the browser's): at the right of the sidebar, so the rows under it stay in sight;
// after a short rest, at once from one row to the next (the provider's), on keyboard focus too, never on a touch.
const TIP_DELAY_MS = 400;

/** How long an agent has been at it: counted on while its tooltip is open (mounted only then), if it's still at work. */
function Elapsed({ startedAt, durationMs, live }: { startedAt: string | null; durationMs: number | null; live: boolean }) {
  const start = startedAt ? Date.parse(startedAt) : NaN;
  const ticking = live && Number.isFinite(start);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [ticking]);
  return <>{formatDuration(ticking ? Math.max(durationMs ?? 0, now - start) : durationMs)}</>;
}

/** A tooltip of the group: its trigger is `children`'s element (render prop: no button in a button), told by it. */
function Tip({ text, children, describe = true }: { text: React.ReactNode; children: React.ReactElement; describe?: boolean }) {
  const id = useId();
  return (
    <Tooltip>
      <TooltipTrigger render={children} aria-describedby={describe ? id : undefined} />
      <TooltipContent id={id} role="tooltip" side="right" sideOffset={10} className="cos-tip">
        {text}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The Chief of Staff's row, first under the sidebar's Terminals whatever it's doing, a fine line under it: a little
 * larger than the others, a crown where their dot is, its name, tokens and memory as theirs,
 * and under its name what it's doing and what it has running in the background (the pane's footer: the same poll as
 * the rest). A click opens it, a right-click is the terminals' menu, as on the other rows. Under it, joined by a thin
 * line, its agents at work (its subagents: no terminal is recorded as its worker), each opening
 * its staffer's details on the Chief of Staff page; the group folds (remembered here). `listed`: the list is on screen (not the phone's closed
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
  const router = useRouter();
  const onChiefPage = usePathname() === "/chief";
  // An agent opens its staffer's details on the Chief of Staff page: in the thread that recorded it (`--agent`, or joined
  // to it by the start rule), else the page alone, with a word on why.
  const openAgent = async (id: string) => {
    onNavigate();
    let found: { thread: number; name: string } | null = null;
    try {
      const r = await fetch(`${BASE_PATH}/api/chief/team`, { cache: "no-store" });
      if (r.ok) found = staffOfAgent(((await r.json()) as TeamData).team.members, id);
    } catch {
      /* the page opens without it */
    }
    if (!found) {
      toast.message("That agent isn't recorded in any thread, so there are no details to open: here is the Chief of Staff page.");
      if (!onChiefPage) router.push("/chief");
    } else if (onChiefPage) window.dispatchEvent(new CustomEvent(STAFF_OPEN_EVENT, { detail: found }));
    else {
      // (the page's first render in a client navigation still sees this page's address: it is told here as well)
      leavePendingStaff(found);
      router.push(staffHref(found.thread, found.name));
    }
  };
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
    <TooltipProvider delay={TIP_DELAY_MS} closeDelay={0}>
      <div className="cos-slot">
        <div className="cos-head">
          <TerminalContextMenu name={t.name} claude={claude} chief onNavigate={onNavigate}>
            <Tip
              text={
                <>
                  <span>{t.name === CHIEF_TITLE ? `Open the ${CHIEF_TITLE}` : `Open ${t.name}, the ${CHIEF_TITLE}`}</span>
                  <span className="cos-tip-meta">
                    {[
                      `${termLabel(t.status)}${t.background ? ` (${t.background})` : ""}`,
                      t.tokens ? `↑ ${t.tokens.input.toLocaleString()} / ↓ ${t.tokens.output.toLocaleString()} tokens this session` : null,
                      t.memBytes ? `${shortBytes(t.memBytes)} in memory` : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </>
              }
            >
              <button
                type="button"
                onClick={onOpen}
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
            </Tip>
          </TerminalContextMenu>
          {/* (beside the row, not in it: a click here folds, it doesn't open the terminal; its label says what the tip says) */}
          {showToggle && (
            <Tip text={folded ? `Show its agents${atWork ? ` (${atWork} at work)` : ""}` : "Fold its agents away"} describe={false}>
              <button
                type="button"
                onClick={() => writeFold(!folded)}
                aria-expanded={!folded}
                aria-label={folded ? `Show the ${CHIEF_TITLE}'s agents${atWork ? ` (${atWork} at work)` : ""}` : `Fold the ${CHIEF_TITLE}'s agents away`}
                className="cos-fold"
                data-testid="chief-team-toggle"
              >
                {folded && atWork > 0 && <span className="tabular-nums">{atWork}</span>}
                <ChevronDown className="cos-fold-chevron" aria-hidden />
              </button>
            </Tip>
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
                // (its task as text, wrapped and cut at four lines; then the quieter facts, the time counted on while it shows)
                <Tip
                  key={a.id}
                  text={
                    <>
                      <span className="cos-tip-task">{a.title}</span>
                      <span className="cos-tip-meta">
                        {kind}
                        {model ? ` · ${model}` : ""} · {STATE_WORD[a.state] ?? a.state} ·{" "}
                        <Elapsed startedAt={a.startedAt} durationMs={a.durationMs} live={a.state === "running" || a.state === "quiet"} />
                      </span>
                      <span className="cos-tip-meta">Opens its details on the Chief of Staff page</span>
                    </>
                  }
                >
                  <button
                    type="button"
                    onClick={() => void openAgent(a.id)}
                    aria-label={`${kind} ${labels[i]}${model ? `, ${model}` : ""}, ${a.state}`}
                    className="cos-agent"
                    data-role={a.role}
                    data-state={a.state}
                  >
                    <span className="cos-agent-glyph" aria-hidden />
                    <span className="cos-agent-title">{labels[i]}</span>
                    {meta && <span className="cos-agent-meta">{meta}</span>}
                  </button>
                </Tip>
              );
            })}
            {rest && (
              <Tip text="All its staff, on the Chief of Staff page">
                <button
                  type="button"
                  onClick={() => {
                    onNavigate();
                    router.push("/chief");
                  }}
                  className="cos-agent cos-agent-rest"
                >
                  {rest}
                </button>
              </Tip>
            )}
          </div>
        )}
      </div>
    </TooltipProvider>
  );
}
