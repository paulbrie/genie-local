"use client";

import { Check, ChevronsDown, Clock, Maximize2, Minimize2, Orbit, Square, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";

import { openAgentTeam } from "@/components/agent-team-overlay";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { TermStep } from "@/lib/agent-term-core";
import { agentTarget } from "@/lib/chief/stands-core";
import { entryWords, mergeTerm, noTermWords, pickOf, steadyOrder, TERM_IDLE_MS, TERM_KEPT, termPollMs, termShown, type StaffEntry, type StaffTermData } from "@/lib/chief/staff-term-core";
import type { MemberState, TeamView } from "@/lib/chief/team-core";

import { call, errorOf } from "./chat-client";
import { WorkingSpin } from "./chat-parts";
import "./chief-chat.css";

/**
 * The project panel's staff terminal (the owner, 2026-12-20: "in the right column a terminal view showing the current
 * output/terminal data from the staff working on this thread"): first in the panel, under its header, while one of the
 * thread's staff is at work (the page's own team read); absent otherwise. What the staffer picked did lately, as its
 * transcript has it (GET /api/chief/staff-terminal: its commands and their output's tail, the files it edits, its calls,
 * its own words, masked on the server; agent-term-core.ts), on a dark ground as the admin's terminals, newest at the
 * bottom, following the end unless the reader scrolled up ("Jump to latest" then). Several staff: tabs by name with
 * their state marks, the most recently active first, steady after. A staffer with no agent of the chief's says so in a
 * line. Its height a share of the column (40%, the sections under it scrolling); "expand" gives it the whole column,
 * kept per person in this browser. Asked only while it is shown and the tab is visible, after the page's first load:
 * every 2.5 s while a staffer with an agent runs, every 15 s otherwise, each time only what changed (a cursor).
 */

export const termFullKey = (who: string) => `admin.chief.panel.term.${who}`;

type AgentTerm = { cursor: string | null; steps: TermStep[]; partial: boolean; missing: boolean };
type TermState = { data: StaffTermData | null; terms: Record<string, AgentTerm>; error: string | null; picked: string | null; order: string[] };

/**
 * GET /api/chief/staff-terminal for the thread while the terminal is shown: after the window's load, then at the pace
 * termPollMs says while the tab is visible, at once when it comes back or another staffer is picked. Each staffer's
 * steps are kept with their cursor, so going back to one asks only what changed.
 */
function useStaffTerm(threadId: number) {
  const [s, setS] = useState<TermState>({ data: null, terms: {}, error: null, picked: null, order: [] });
  const live = useRef<{ picked: string | null; terms: Record<string, AgentTerm>; order: string[] }>({ picked: null, terms: {}, order: [] });
  const kick = useRef<() => void>(() => {});
  useEffect(() => {
    let active = true;
    let busy = false;
    let again = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      if (busy) {
        again = true;
        return;
      }
      clearTimeout(timer);
      if (document.visibilityState !== "visible") return;
      busy = true;
      again = false;
      const key = live.current.picked;
      const cursor = key ? live.current.terms[key]?.cursor : null;
      const r = await call(`/api/chief/staff-terminal?thread=${threadId}${key ? `&staff=${encodeURIComponent(key)}` : ""}${cursor ? `&since=${encodeURIComponent(cursor)}` : ""}`, "GET");
      busy = false;
      if (!active) return;
      if (r.ok) {
        const d = r.json as unknown as StaffTermData;
        const L = live.current;
        let terms = L.terms;
        if (d.term) {
          const had = terms[d.term.key];
          const next: AgentTerm =
            d.term.state === "ok"
              ? { cursor: d.term.delta.cursor, steps: mergeTerm(had?.steps, d.term.delta), partial: d.term.partial, missing: false }
              : { cursor: null, steps: had?.steps ?? [], partial: false, missing: true };
          terms = { ...terms, [d.term.key]: next };
        }
        // (the staffer shown holds still: the one picked while it is listed, else the server's first)
        const picked = L.picked && d.staff.some((e) => e.key === L.picked) ? L.picked : d.picked;
        const order = steadyOrder(L.order, d.staff).map((e) => e.key);
        live.current = { picked, terms, order };
        setS({ data: d, terms, error: null, picked, order });
        timer = setTimeout(run, again || picked !== d.picked ? 0 : termPollMs(d.staff));
      } else {
        const error = errorOf(r);
        setS((x) => ({ ...x, error }));
        timer = setTimeout(run, TERM_IDLE_MS);
      }
    };
    kick.current = () => void run();
    // (never in the page's first load: once the window has loaded)
    const start = () => {
      timer = setTimeout(run, 150);
    };
    if (document.readyState === "complete") start();
    else window.addEventListener("load", start, { once: true });
    const back = () => {
      if (document.visibilityState === "visible") void run();
    };
    document.addEventListener("visibilitychange", back);
    return () => {
      active = false;
      clearTimeout(timer);
      kick.current = () => {};
      window.removeEventListener("load", start);
      document.removeEventListener("visibilitychange", back);
    };
  }, [threadId]);
  const pick = useCallback((key: string) => {
    live.current = { ...live.current, picked: key };
    setS((x) => ({ ...x, picked: key }));
    kick.current();
  }, []);
  return { ...s, pick };
}

export type StaffTerminalProps = {
  threadId: number;
  /** the page's own read of the chief's team: whether one of the thread's staff is at work */
  team: TeamView | null | undefined;
  chiefName: string | null;
  who: string;
  /** before the Agents overlay opens (a sheet closes: the overlay is under it) */
  onAgent?: () => void;
};

/** The terminal while one of the thread's staff is at work; nothing otherwise. */
export function StaffTerminal(p: StaffTerminalProps) {
  if (!termShown(p.team?.members, p.threadId)) return null;
  return <Terminal key={p.threadId} {...p} />;
}

const STATE_TONE: Record<MemberState, string> = { running: "work", quiet: "work", waiting: "idle", finished: "done", failed: "need", stopped: "idle" };

/** A staffer's state as a small round mark in its tab (the tab's name says it in words). */
function StateMark({ state }: { state: MemberState }) {
  return (
    <span className="chf-pill chf-pill-icon chf-st-mark" data-tone={STATE_TONE[state]} data-state={state} aria-hidden>
      {state === "running" ? <WorkingSpin /> : state === "finished" ? <Check strokeWidth={3} /> : state === "failed" ? <X strokeWidth={3} /> : state === "quiet" ? <Clock /> : state === "stopped" ? <Square /> : null}
    </span>
  );
}

function Terminal({ threadId, chiefName, who, onAgent }: StaffTerminalProps) {
  const { data, terms, error, picked, order, pick } = useStaffTerm(threadId);
  // (the page draws the chat only in the browser, once its data came: no server render to match)
  const [full, setFull] = useState(() => typeof window !== "undefined" && localStorage.getItem(termFullKey(who)) === "full");
  const toggleFull = () =>
    setFull((v) => {
      localStorage.setItem(termFullKey(who), v ? "part" : "full");
      return !v;
    });
  const staff = data ? order.map((k) => data.staff.find((e) => e.key === k)).filter((e): e is StaffEntry => !!e) : [];
  const shown = pickOf(staff, picked);
  const term = shown ? terms[shown.key] : undefined;
  const steps = term?.steps ?? null;
  const atWork = staff.filter((e) => e.active).length;
  // (none of them with an agent: its line alone, no share of the column to fill, nothing to expand)
  const short = !!data && staff.length > 0 && !staff.some((e) => e.agentId);
  // (the cursor blinks on its latest call not answered yet, while it is at it; an older one, never answered, is still)
  const working = shown?.state === "running" || shown?.state === "quiet";
  const pending = working ? steps?.findLast((x) => x.state === "run")?.n : undefined;

  // the end followed unless the reader scrolled up
  const box = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const [away, setAway] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [steps, shown?.key, full]);
  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    const end = el.scrollHeight - el.scrollTop - el.clientHeight <= 16;
    follow.current = end;
    setAway(!end);
  };
  const jump = () => {
    const el = box.current;
    follow.current = true;
    setAway(false);
    if (el) el.scrollTop = el.scrollHeight;
  };
  const choose = (key: string) => {
    if (key === shown?.key) return;
    follow.current = true;
    setAway(false);
    pick(key);
  };
  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!shown || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const i = staff.findIndex((x) => x.key === shown.key);
    const j = e.key === "Home" ? 0 : e.key === "End" ? staff.length - 1 : (i + (e.key === "ArrowRight" ? 1 : -1) + staff.length) % staff.length;
    choose(staff[j].key);
    document.getElementById(`chf-st-tab-${threadId}-${j}`)?.focus();
  };

  const target = shown ? agentTarget(chiefName, shown.agentId, null) : null;
  const now = data ? new Date(data.now) : new Date();
  const panelId = `chf-st-panel-${threadId}`;
  const tabIndex = shown ? staff.findIndex((x) => x.key === shown.key) : -1;

  return (
    <section className="chf-st" data-full={full && !short ? "" : undefined} data-short={short ? "" : undefined} aria-labelledby={`chf-st-h-${threadId}`}>
      <div className="chf-pp-sh">
        <h3 className="chf-h" id={`chf-st-h-${threadId}`}>
          Staff terminal
        </h3>
        {data && <span className="chf-pp-count">{atWork ? `${atWork} at work` : "none at work"}</span>}
        {!short && (
          <Tooltip>
            <TooltipTrigger
              render={
                <button type="button" className="chf-st-full" aria-pressed={full} onClick={toggleFull} aria-label={full ? "Give the other sections their place back" : "Give the terminal the whole column"} />
              }
            >
              {full ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
            </TooltipTrigger>
            <TooltipContent side="left">{full ? "Back to its place (kept in this browser)" : "The whole column (kept in this browser)"}</TooltipContent>
          </Tooltip>
        )}
      </div>

      {staff.length > 1 && (
        <div className="chf-st-tabs" role="tablist" aria-label="This thread's staff" onKeyDown={onTabKey}>
          {staff.map((e, i) => (
            <button
              key={e.key}
              type="button"
              role="tab"
              id={`chf-st-tab-${threadId}-${i}`}
              className="chf-st-tab"
              aria-selected={e.key === shown?.key}
              aria-controls={panelId}
              tabIndex={e.key === shown?.key ? 0 : -1}
              aria-label={`${e.name}, ${e.state}${e.agentId ? "" : ", no agent"}`}
              onClick={() => choose(e.key)}
            >
              <StateMark state={e.state} />
              <span className="chf-st-tabname">{e.name}</span>
            </button>
          ))}
        </div>
      )}

      <div className="chf-st-panel" id={panelId} role={staff.length > 1 ? "tabpanel" : undefined} aria-labelledby={staff.length > 1 && tabIndex >= 0 ? `chf-st-tab-${threadId}-${tabIndex}` : undefined}>
        {shown ? (
          <p className="chf-st-head">
            {staff.length === 1 && <StateMark state={shown.state} />}
            <span className="chf-st-name">{shown.name}</span>
            {entryWords(shown, now).map((w) => (
              <span key={w} className="chf-st-word">
                {w}
              </span>
            ))}
            {target && (
              <button
                type="button"
                className="chf-link chf-member-agent chf-st-agent"
                onClick={() => {
                  onAgent?.();
                  openAgentTeam(target);
                }}
                aria-label={`${shown.name}: open its agent in the Agents overlay`}
              >
                <Orbit aria-hidden /> agent
              </button>
            )}
          </p>
        ) : (
          <p className="chf-st-head chf-st-placeholder" aria-hidden>
            <span className="chf-pp-sk-row" />
          </p>
        )}
        <div className="chf-st-box">
          {shown && !shown.agentId ? (
            <p className="chf-st-none">{noTermWords(shown, { known: data?.known ?? true, why: data?.why ?? null })}</p>
          ) : (
            <>
              <div ref={box} className="chf-st-term" role="log" aria-label={shown ? `${shown.name}'s latest steps` : "The latest steps"} tabIndex={0} onScroll={onScroll} aria-busy={!steps}>
                {term?.missing ? (
                  <p className="chf-st-quiet">Its transcript isn&apos;t there any more: nothing to show.</p>
                ) : !steps ? (
                  <p className="chf-st-quiet">{error ?? "Reading…"}</p>
                ) : (
                  <>
                    <p className="chf-st-quiet">{term?.partial || steps.length >= TERM_KEPT ? "… its latest steps" : "Its steps so far"}</p>
                    {steps.map((st) => (
                      <TermLine key={st.n} s={st} running={st.n === pending} />
                    ))}
                    {!steps.length && <p className="chf-st-quiet">Nothing done yet.</p>}
                  </>
                )}
              </div>
              {away && (
                <button type="button" className="chf-st-jump" onClick={jump}>
                  <ChevronsDown aria-hidden /> Jump to latest
                </button>
              )}
            </>
          )}
        </div>
        {error && steps && <p className="chf-pp-note chf-pp-error">{error}</p>}
      </div>
    </section>
  );
}

/** One step as a terminal line or two: text only, never HTML. */
function TermLine({ s, running }: { s: TermStep; running: boolean }) {
  const status = running ? <span className="chf-st-cursor" role="img" aria-label="running" /> : s.state === "fail" ? <span className="chf-st-failed">failed</span> : null;
  switch (s.kind) {
    case "cmd":
      return (
        <div className="chf-st-step" data-kind="cmd" data-state={s.state}>
          {s.desc && <div className="chf-st-desc"># {s.desc}</div>}
          <div className="chf-st-line">
            <span className="chf-st-prompt" aria-hidden>
              $
            </span>
            <span className="chf-st-cmd">{s.text}</span>
            {s.bg && <span className="chf-st-tag">in the background</span>}
            {status}
          </div>
          {!!s.cut && s.out && (
            <div className="chf-st-cut">
              … {s.cut} line{s.cut === 1 ? "" : "s"} above
            </div>
          )}
          {s.out && <div className="chf-st-out">{s.out}</div>}
        </div>
      );
    case "say":
      return (
        <div className="chf-st-step chf-st-say" data-kind="say">
          {s.text}
        </div>
      );
    case "mark":
      return (
        <div className="chf-st-step chf-st-mark-line" data-kind="mark" data-state={s.state}>
          — {s.text}
        </div>
      );
    default:
      return (
        <div className="chf-st-step" data-kind={s.kind} data-state={s.state}>
          <div className="chf-st-line">
            <span className="chf-st-sym" aria-hidden>
              {s.kind === "edit" ? "✎" : s.kind === "agent" ? "↳" : "·"}
            </span>
            <span className="chf-st-call">{s.text}</span>
            {(s.plus || s.minus) && (
              <span className="chf-st-diff">
                <span data-sign="plus">+{s.plus ?? 0}</span> <span data-sign="minus">−{s.minus ?? 0}</span>
              </span>
            )}
            {status}
          </div>
          {s.out && <div className="chf-st-out" data-state="fail">{s.out}</div>}
        </div>
      );
  }
}
