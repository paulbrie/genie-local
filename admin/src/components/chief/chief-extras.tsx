"use client";

import { useWorkerPicker } from "./worker-picker";
import { DelegatedWork } from "./delegated-work";

import { ArrowRight, ChevronDown, ChevronRight, Crown, Orbit, Paperclip, Send, Star, TriangleAlert, Users } from "lucide-react";
import Link from "next/link";
import { Fragment, useEffect, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from "react";
import { toast } from "sonner";

import { FAMILY, openAgentTeam } from "@/components/agent-team-overlay";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { attachmentsLine } from "@/lib/chief/attach-core";
import type { ChatData, MessageView, TeamData, TicketsData } from "@/lib/chief/chat-api";
import { elapsed, GENERAL, requestTitle, type ProjectChoice } from "@/lib/chief/chat-core";
import type { ComposerTarget } from "@/lib/chief/layout-core";
import { plainLine } from "@/lib/chief/light-text";
import { agentTarget } from "@/lib/chief/stands-core";
import { JOIN_START_MS, markTip, teamLabel, teamLine, teamMarks, type MarkGroup, type TeamMark, type TeamMember, type TeamView } from "@/lib/chief/team-core";
import { compactAge, countsLine, countsOf, emptyProjects, nothingOpen, ticketTotals, ticketWords, type TicketView } from "@/lib/chief/tickets-core";
import { CHIEF_TITLE } from "@/lib/chief-of-staff";
import { formatDateTime } from "@/lib/format";
import { DICTATE_KEYS } from "@/lib/speech-input-core";

import { useAttachDraft } from "./attachments";
import { deliveryWords, StaffState } from "./chat-parts";
import { minimizeTerminal } from "@/store/terminals";
import { call, clientKey, openRequest, sendMessage } from "./chat-client";
import { DictateButton, DictationLine, InterimGhost, useChatDictation } from "./chat-dictation";
import { useCallOn } from "./voice-call";
import { agoText } from "./decision-card";
import "./chief.css";
import "./chief-chat.css";

type Ready = Extract<ChatData, { ready: true }>;

/** Read a route every `ms` while the tab is visible (and `on`), at once when it comes back. */
function usePolled<T>(path: string, ms: number, on = true): { data: T | null; error: string | null } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!on) return;
    let active = true;
    const run = async () => {
      if (document.visibilityState !== "visible") return;
      const r = await call(path, "GET");
      if (!active) return;
      if (r.ok) {
        setData(r.json as T);
        setError(null);
      } else setError(typeof r.json.error === "string" ? r.json.error : `Not read (${r.status}).`);
    };
    void run();
    const id = setInterval(run, ms);
    document.addEventListener("visibilitychange", run);
    return () => {
      active = false;
      clearInterval(id);
      document.removeEventListener("visibilitychange", run);
    };
  }, [path, ms, on]);
  return { data, error };
}

// ─── The team at a glance ───────────────────────────────────────────────────

/** The chief's team, read every 15 s while the page is on screen (/api/chief/team). */
export function useTeam() {
  return usePolled<TeamData>("/api/chief/team", 15_000).data;
}

/**
 * The team at a glance in the header, as a roll call (the owner's pick): one mark per member at work, staff circles and
 * advisor hexagons in the model's colour (the Agents overlay's), the counts beside them ("3 staff · 0 advisors"), the
 * ones failed in the last 30 min after a divider. Its name is the sentence (teamLabel); the marks are decorative, each
 * with the shared tooltip. On a phone (`compact`) the numbers stay and the words go. "team unknown" when the chief's
 * agents can't be read, never 0. Opens the panel.
 */
export function TeamButton({ team, now, compact = false, open, onToggle }: { team: TeamView | null; now: string; compact?: boolean; open: boolean; onToggle: () => void }) {
  if (!team) {
    return (
      <button type="button" className="chf-team-btn" onClick={onToggle} aria-expanded={open}>
        <Users aria-hidden />
        <span>team…</span>
      </button>
    );
  }
  const marks = teamMarks(team, compact);
  // (the team's own answer says when it was read: its "now")
  const t = Date.parse(now);
  return (
    <button type="button" className="chf-team-btn" onClick={onToggle} aria-expanded={open} aria-label={teamLabel(team)} data-unknown={marks.known ? undefined : ""} data-compact={compact ? "" : undefined}>
      {!marks.known ? (
        <>
          <svg className="chf-tm-empty" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1" strokeDasharray="1.6 1.6" aria-hidden>
            <circle cx="6" cy="6" r="5" />
            <text x="6" y="6.4" textAnchor="middle" dominantBaseline="central" fontSize="7" fontWeight="700" fill="currentColor" stroke="none">
              ?
            </text>
          </svg>
          <span>team unknown</span>
        </>
      ) : (
        <>
          <Roll group={marks.staff} kind="worker" word="staff" compact={compact} now={t} />
          <span className="chf-tm-dot" aria-hidden>
            ·
          </span>
          <Roll group={marks.advisors} kind="advisor" word={marks.advisors.count === 1 ? "advisor" : "advisors"} compact={compact} now={t} />
          {marks.failed.count > 0 && (
            <>
              {!compact && <span className="chf-tm-sep" aria-hidden />}
              <Roll group={marks.failed} kind="worker" word="failed" compact={compact} now={t} failed />
            </>
          )}
        </>
      )}
    </button>
  );
}

// a hexagon's corners in the marks' 12 × 12 box (the overlay's advisor shape): full, as a ring, as the empty outline
const HEX_FULL = "3.05,0.69 8.95,0.69 11.9,6 8.95,11.31 3.05,11.31 0.1,6";
const HEX_RING = "3.45,1.41 8.55,1.41 11.1,6 8.55,10.59 3.45,10.59 0.9,6";
const HEX_EMPTY = "3.35,1.23 8.65,1.23 11.3,6 8.65,10.77 3.35,10.77 0.7,6";

/**
 * One group of the roll call: its marks (or the empty outline), "+N" past what fits, its number and word. On a phone
 * the last column fades instead of "+N" (the prototype's phone form: the number beside it says how many), so the
 * header keeps its two lines.
 */
function Roll({ group, kind, word, compact, now, failed = false }: { group: MarkGroup; kind: "advisor" | "worker"; word: string; compact: boolean; now: number; failed?: boolean }) {
  return (
    <span className="chf-tm-grp">
      {group.count ? (
        <span className="chf-tm-grid" data-small={group.small ? "" : undefined} data-fade={compact && group.more ? "" : undefined} style={{ "--cols": group.cols } as CSSProperties} aria-hidden>
          {group.marks.map((m, i) => (
            <Mark key={m.key} m={m} i={i} now={now} />
          ))}
        </span>
      ) : (
        <svg className="chf-tm-empty" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1" strokeLinejoin="round" aria-hidden>
          {kind === "advisor" ? <polygon points={HEX_EMPTY} /> : <circle cx="6" cy="6" r="4.8" />}
        </svg>
      )}
      {group.more > 0 && !compact && (
        <span className="chf-tm-more" aria-hidden>
          +{group.more}
        </span>
      )}
      <span className="chf-tm-n" data-failed={failed ? "" : undefined}>
        <b>{group.count}</b>
        {!compact && <>&nbsp;{word}</>}
      </span>
    </span>
  );
}

/** One member's mark, with the shared tooltip: its name, role, model when known, state and since when. */
function Mark({ m, i, now }: { m: TeamMark; i: number; now: number }) {
  const f = FAMILY[m.family];
  const hex = m.kind === "advisor";
  const tip = markTip(m.member, now);
  const full = (cls: string) => (hex ? <polygon className={cls} points={HEX_FULL} /> : <circle className={cls} cx="6" cy="6" r="5.2" />);
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="chf-mark" data-state={m.state} style={{ "--i": i, "--mk-l": f.to, "--mk-d": f.glow } as CSSProperties} />}>
        <svg viewBox="0 0 12 12" aria-hidden>
          <g className="chf-mark-body">
            {m.state === "waiting" ? (
              hex ? (
                <polygon className="chf-mark-ring" points={HEX_RING} />
              ) : (
                <circle className="chf-mark-ring" cx="6" cy="6" r="4.45" />
              )
            ) : m.state === "failed" ? (
              <>
                {full("chf-mark-fail")}
                <path className="chf-mark-cross" d="M4.1 4.1l3.8 3.8M7.9 4.1l-3.8 3.8" />
              </>
            ) : (
              <>
                {full("chf-mark-fill")}
                <circle className="chf-mark-shine" cx="4.3" cy="4" r="1.45" />
              </>
            )}
          </g>
          {m.state === "quiet" && (
            <>
              <circle className="chf-mark-clock" cx="10.3" cy="10.3" r="3.5" />
              <path className="chf-mark-hands" d="M10.3 8.7v1.75l1.15.7" />
            </>
          )}
        </svg>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        <span className="chf-tm-tip">
          <b>{plainLine(tip.name, 100)}</b>
          <span>{tip.line}</span>
        </span>
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * A member's name; for a staffer the chief reported with its agent (source "both"), the shared tooltip says which agent
 * it is (its brief's first line) and how they were found to be one.
 */
function MemberName({ m }: { m: TeamMember }) {
  const name = <span className="chf-member-name">{m.name}</span>;
  if (m.source !== "both") return name;
  const how =
    m.joined === "start"
      ? `Reported in T-${m.thread?.id} without its agent's id: taken as this agent, the only one of the chief's started within ${JOIN_START_MS / 60_000} min of it.`
      : `Reported in T-${m.thread?.id} with its agent's id.`;
  return (
    <Tooltip>
      <TooltipTrigger render={name} />
      <TooltipContent side="top">
        <span className="chf-tm-tip">
          {m.brief && <b>{plainLine(m.brief, 140)}</b>}
          <span>{how}</span>
        </span>
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Who they are: each active one with what it's doing and since when, then the ones that ended in the last 30 min. A
 * row is one staffer (a report and its agent together): its name and the chief's note, the agent's own line, then its
 * model (or "model not reported"), how long, its thread; at its right the state, running and finished as icons.
 */
export function TeamPanel({ team, now, chiefName, onOpenThread, onClose }: { team: TeamView | null; now: string; chiefName: string | null; onOpenThread: (id: number) => void; onClose: () => void }) {
  const active = team?.members.filter((m) => m.active) ?? [];
  const ended = team?.members.filter((m) => !m.active) ?? [];
  const row = (m: TeamMember) => (
    <li key={m.key} className="chf-member" data-source={m.source}>
      <span className="chf-pill" data-tone={m.kind === "advisor" ? "chief" : "idle"}>
        {m.kind === "advisor" ? "advisor" : "staff"}
      </span>
      <span className="chf-member-main">
        <MemberName m={m} />
        {m.note && <span className="chf-member-doing">{plainLine(m.note, 200)}</span>}
        {m.doing && <span className="chf-member-doing">{plainLine(m.doing, 200)}</span>}
        <span className="chf-member-meta">
          {m.model ? <span className="chf-member-model">{plainLine(m.model, 40)}</span> : <span className="chf-member-nomodel">{m.source === "thread" ? "model not reported" : "model not known yet"}</span>}
          {m.since && <span title={formatDateTime(m.since)}>{m.active ? `for ${elapsed(m.since, new Date(now))}` : m.endedAt ? `ended ${agoText(m.endedAt)}` : ""}</span>}
          {m.thread && (
            <button type="button" className="chf-link chf-member-thread" onClick={() => onOpenThread(m.thread!.id)}>
              T-{m.thread.id} {m.thread.title}
            </button>
          )}
          {m.source === "thread" && <span>reported in its thread</span>}
          {agentTarget(chiefName, null, m) && (
            <button type="button" className="chf-link chf-member-agent" onClick={() => openAgentTeam(agentTarget(chiefName, null, m)!)} aria-label={`${m.name}: open its agent in the Agents overlay`}>
              <Orbit aria-hidden /> agent
            </button>
          )}
        </span>
      </span>
      <StaffState state={m.state} />
    </li>
  );
  return (
    <section className="chf-team" aria-label="The chief's team">
      <div className="chf-team-head">
        <h2 className="chf-h">The chief&apos;s team{team ? ` · ${teamLine(team)}` : ""}</h2>
        <span className="chf-team-actions">
          {chiefName && (
            <Button size="xs" variant="ghost" onClick={() => openAgentTeam({ terminal: chiefName })}>
              Agents overlay
            </Button>
          )}
          <Button size="xs" variant="ghost" onClick={onClose}>
            Close
          </Button>
        </span>
      </div>
      {!team ? (
        <p className="chf-muted">Reading…</p>
      ) : (
        <>
          {!team.known && <p className="chf-muted">Its agents can&apos;t be read now: {team.why} The counts are unknown, not zero.</p>}
          {team.known && <DelegatedWork title="Chief of Staff · Active and recently ended" now={now} workers={team.members.filter(m => m.kind === "worker")} />}
          {active.length ? <ul className="chf-members">{active.map(row)}</ul> : team.known ? <p className="chf-muted">Nobody at work for the chief right now.</p> : null}
          {ended.length > 0 && (
            <>
              <h3 className="chf-h chf-team-sub">Ended in the last 30 min</h3>
              <ul className="chf-members">{ended.map(row)}</ul>
            </>
          )}
          <p className="chf-team-note">
            From the chief&apos;s own agents (as the Agents overlay reads them, never its screen) and the staff it reports in its threads. An advisor is a Fable agent or one briefed as an
            advisor, staff the agents it delegates work to; another vendor&apos;s CLI run from a shell isn&apos;t seen unless the chief reports it in a thread.
          </p>
        </>
      )}
    </section>
  );
}

// ─── Tickets of starred projects ────────────────────────────────────────────

const OPEN_KEY = "admin.chief.tickets";

/** A tooltip of the block (the shared one, never the browser's `title`): its trigger is `children`'s own element. */
function Tip({ text, children }: { text: ReactNode; children: ReactElement }) {
  return (
    <Tooltip>
      <TooltipTrigger render={children} />
      <TooltipContent side="top">{text}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The tickets not done of the projects this person starred (design A, the owner's pick): a head that never wraps
 * (Tickets, the star, "N in progress" and "N stale" pills, compact below 256 px), then per project its name and counts
 * and its tickets on a thin line, a dot each (filled: in progress, hollow: to do, red: stale), one line per title with
 * the whole of it in the tooltip, and a second line only when there's something to say (the holder, "no live claim",
 * the threads and decisions naming it). Projects with nothing open are one sentence at the end. Folded or not as this
 * browser left it. With the rail's project filter on (`project`), that project's alone.
 */
export function TicketsBlock({
  project = null,
  projectName = null,
  onOpenThread,
  onFullCard,
}: {
  project?: string | null;
  projectName?: string | null;
  onOpenThread: (id: number) => void;
  onFullCard: (n: number) => void;
}) {
  // (the page draws this only in the browser, once its data came: no server render to match)
  const [open, setOpen] = useState(() => typeof window === "undefined" || localStorage.getItem(OPEN_KEY) !== "0");
  const { data, error } = usePolled<TicketsData>("/api/chief/tickets", 30_000, open);
  const toggle = () =>
    setOpen((v) => {
      localStorage.setItem(OPEN_KEY, v ? "0" : "1");
      return !v;
    });
  const projects = (data?.projects ?? []).filter((p) => !project || p.slug === project);
  const totals = ticketTotals(projects);
  const busy = projects.filter((p) => !nothingOpen(p));
  const empty = emptyProjects(projects);
  const now = data?.now ?? "";
  const headTip = `Tickets of ${project ? (projectName ?? project) : "the projects you starred"}${totals.inProgress ? `: ${totals.inProgress} in progress` : ""}${totals.stale ? `, ${totals.stale} stale (in progress, nothing done for ${data?.staleDays ?? 7} days or more, nobody holding it)` : ""}`;
  return (
    <section className="chf-tickets" aria-label="Tickets of starred projects">
      <Tip text={headTip}>
        <button type="button" className="chf-tickets-head" onClick={toggle} aria-expanded={open}>
          {open ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
          <span className="chf-h chf-tk-label">
            Tickets<span className="sr-only"> of starred projects</span>
          </span>
          <Star aria-hidden className="chf-tk-star" />
          <span className="chf-tk-counts">
            {totals.inProgress > 0 && (
              <span className="chf-pill" data-tone="work">
                <span className="chf-tk-cmark chf-tk-cdot" aria-hidden />
                {totals.inProgress}
                <span className="chf-tk-long"> in progress</span>
              </span>
            )}
            {totals.stale > 0 && (
              <span className="chf-pill" data-tone="need">
                <TriangleAlert aria-hidden className="chf-tk-cmark" />
                {totals.stale}
                <span className="chf-tk-long"> stale</span>
              </span>
            )}
          </span>
        </button>
      </Tip>
      {open && (
        <div className="chf-tickets-body">
          {error && <p className="chf-muted chf-tk-note">{error}</p>}
          {!data && !error && <p className="chf-muted chf-tk-note">Reading…</p>}
          {data && !data.starred && <p className="chf-muted chf-tk-note">Star a project to see its tickets here: the star by its name in the sidebar (on hover), or in the project&apos;s header.</p>}
          {data && !!data.starred && project && !projects.length && <p className="chf-muted chf-tk-note">Not one of your starred projects: its tickets show here once you star it.</p>}
          {busy.map((p) => {
            const board = `/projects/${encodeURIComponent(p.slug)}/tasks`;
            return (
              <div key={p.slug} className="chf-tk-proj">
                <div className="chf-tk-phead">
                  <Tip text={p.name !== p.slug ? `${p.name} · ${p.slug}` : p.name}>
                    <Link className="chf-tk-pname" href={board}>
                      {p.name}
                    </Link>
                  </Tip>
                  <span className="chf-tk-pcount">{countsLine(countsOf(p))}</span>
                </div>
                <ul className="chf-tk-list" aria-label={p.name}>
                  {[...p.inProgress, ...p.open].map((t) => (
                    <TicketLine key={t.id} slug={p.slug} t={t} now={now} onOpenThread={onOpenThread} onFullCard={onFullCard} />
                  ))}
                  {p.moreOpen > 0 && (
                    <li className="chf-tk-more-li">
                      <Link className="chf-tk-more" href={board}>
                        +{p.moreOpen} more to do <ArrowRight aria-hidden />
                      </Link>
                    </li>
                  )}
                </ul>
              </div>
            );
          })}
          {empty.length > 0 && (
            <p className="chf-tk-empty">
              Nothing open in{" "}
              {empty.map((p, i) => (
                <Fragment key={p.slug}>
                  <span className="chf-tk-ename">
                    <Link href={`/projects/${encodeURIComponent(p.slug)}/tasks`}>{p.name}</Link>
                    {i < empty.length - 1 ? "," : "."}
                  </span>
                  {i < empty.length - 1 && " "}
                </Fragment>
              ))}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * One ticket: its dot on the line, #number and title (one line), age; under them the holder and the T-/D- chips. Also
 * the project panel's (project-panel.tsx), where `mine` marks the thread's own ticket and `thread` is the thread open
 * (its own chip left out: it's the one beside).
 */
export function TicketLine({ slug, t, now, onOpenThread, onFullCard, mine = false, thread = null }: { slug: string; t: TicketView; now: string; onOpenThread: (id: number) => void; onFullCard: (n: number) => void; mine?: boolean; thread?: number | null }) {
  const ip = t.status === "in_progress";
  // (an older server's view has no claim: nothing said about it)
  const warn = ip && t.holder && t.claim === "lapsed" ? "no live claim" : ip && !t.holder ? "nobody on it" : null;
  const words = `${ticketWords(t, now, CHIEF_TITLE)}${mine ? ", this thread's ticket" : ""}`;
  const who = t.holder || warn;
  const links = thread ? t.links.filter((l) => !(l.kind === "thread" && l.id === thread)) : t.links;
  return (
    <li className="chf-tk-row" data-st={ip ? "ip" : "todo"} data-stale={t.stale ? "" : undefined} data-mine={mine ? "" : undefined}>
      <span className="chf-tk-mark" aria-hidden />
      <Tip
        text={
          <span className="chf-tk-tip">
            <span>
              #{t.id} {t.title}
            </span>
            <span className="chf-tk-tip-meta">{words.slice(2, 3).toUpperCase() + words.slice(3)}</span>
          </span>
        }
      >
        <Link className="chf-tk-link" href={`/projects/${encodeURIComponent(slug)}/tasks?task=${t.id}`}>
          <span className="chf-tk-title">
            <span className="chf-tk-num">#{t.id}</span> {t.title}
          </span>
          <span className="sr-only">{words}</span>
        </Link>
      </Tip>
      <span className="chf-tk-age" aria-hidden data-stale={t.stale ? "" : undefined}>
        {thread !== null && <span className="mr-1">{ip ? "In progress" : "To do"}</span>}
        {t.stale && <TriangleAlert />}
        {now ? compactAge(t.since, now) : ""}
      </span>
      {(who || links.length > 0 || mine) && (
        <span className="chf-tk-sub">
          {who && (
            <span className="chf-tk-who" aria-hidden>
              {t.holder &&
                (t.chief ? (
                  <span className="chf-tk-chief">
                    <Crown />
                    {CHIEF_TITLE}
                  </span>
                ) : (
                  <span className="chf-tk-holder">{t.holder}</span>
                ))}
              {warn && (
                <span className="chf-tk-warn" data-stale={t.stale ? "" : undefined}>
                  {warn}
                </span>
              )}
            </span>
          )}
          {(links.length > 0 || mine) && (
            <span className="chf-tk-chips">
              {mine && (
                <span className="chf-tk-chip chf-tk-mine" aria-hidden>
                  this thread
                </span>
              )}
              {links.map((l) =>
                l.kind === "thread" ? (
                  <Tip key={`t${l.id}`} text={`T-${l.id} ${l.title}`}>
                    <button type="button" className="chf-tk-chip" onClick={() => onOpenThread(l.id)} aria-label={`Open thread T-${l.id}: ${l.title}`}>
                      T-{l.id}
                    </button>
                  </Tip>
                ) : (
                  <Tip key={`d${l.id}`} text={`D-${l.id}, ${l.open ? "waiting for an answer" : "answered, with the chief"}: ${l.title}`}>
                    <button
                      type="button"
                      className="chf-tk-chip"
                      data-open={l.open ? "" : undefined}
                      onClick={() => onFullCard(l.id)}
                      aria-label={`Open decision D-${l.id}, ${l.open ? "waiting for an answer" : "answered"}: ${l.title}`}
                    >
                      D-{l.id}
                      {l.open ? " open" : ""}
                    </button>
                  </Tip>
                ),
              )}
            </span>
          )}
        </span>
      )}
    </li>
  );
}

// ─── The chat bar ───────────────────────────────────────────────────────────

type BarProps = {
  chat: Ready | null;
  /** where it writes: what the view shows (General, or the thread open; layout-core.ts composerTarget), null: nowhere yet */
  target: ComposerTarget | null;
  chief: { tone: string; text: string } | null;
  problem: string | null;
  /** whether the view is on screen now: the strip shows the last exchange there when it isn't */
  onScreen: boolean;
  reload: () => void;
  /** show the view (the Chat tab) */
  onOpen: () => void;
  /** more in the bar's foot, beside dictation's line (the voice-follow toggle) */
  extra?: ReactNode;
};

/**
 * The bar at the foot of every view of the page (Decide, Chat, Threads, a thread): writes to what the view shows,
 * General or the thread open (the owner, 2026-12-20: no "to:" select; its box says where), Enter sends, Shift+Enter a
 * new line. Each view keeps its own draft, words and files (`target.key`): another opened, the box shows that one's,
 * and coming back finds the first as it was left. When the view isn't on screen, a strip above it shows the last
 * exchange there (your last message, where it is with the chief, and the chief's answer after it), so an answer is
 * seen without changing view. Beside it, the chief's state: whether to expect an answer.
 * Files pasted, picked (the paperclip) or dropped on it go with the message as attachments (attachments.tsx): pictures
 * and videos shown, any other file a chip to download.
 * The microphone dictates into the box (chat-dictation.tsx): words at the caret, never sent by themselves; sending
 * while it listens keeps the words heard so far and stops it. The two don't touch: an attachment added or removed
 * leaves dictation on and its words where they were. In the row: the paperclip, the box, the microphone, Send.
 */
export function ChatBar({ chat, target, chief, problem, onScreen, reload, onOpen, extra }: BarProps) {
  const key = target?.key ?? "";
  // each view's words, by its key
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const text = drafts[key] ?? "";
  const setText = (v: string, k = key) => setDrafts((d) => ({ ...d, [k]: v }));
  const [busy, setBusy] = useState(false);
  const worker = useWorkerPicker(key, busy || !target || !chat);
  const [sent, setSent] = useState<{ id: number; key: string } | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const draft = useAttachDraft(box, key);
  // (a voice call on: dictation waits, the two never listen at once)
  const callOn = useCallOn();
  const dict = useChatDictation(box, !!chat && !!target && !callOn);
  const { speech } = dict;
  // its height, for what sticks above it on a phone (a decision's buttons: chief.css' .chf-answer)
  useEffect(() => {
    const el = bar.current;
    const page = el?.parentElement;
    if (!el || !page) return;
    const ro = new ResizeObserver(() => page.style.setProperty("--chf-bar-h", `${el.offsetHeight}px`));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const where = target?.thread ?? null;
  const thread = where !== null && chat?.thread?.id === where ? chat.thread : null;
  const stream: MessageView[] = !target ? [] : where === null ? (chat?.main.messages ?? []) : (thread?.messages ?? []);

  const send = async () => {
    // an attachment still being sent holds the message (and dictation goes on: nothing is done yet)
    if (draft.busy || busy || !chat || !target) return;
    // dictating: the words heard so far go in first, and the microphone stops (a message is done)
    if (speech.phase !== "idle" || speech.listening) speech.flush();
    const body = (box.current?.value ?? text).trim();
    if (!body && !draft.ids.length) return;
    // (where it was written: the view may change while it is being sent)
    const k = target.key;
    setBusy(true);
    try {
      const id = await sendMessage(target.thread, worker.message(body), draft.ids);
      if (id) {
        if (chat.chief.name) minimizeTerminal(chat.chief.name);
        setText("", k);
        worker.reset();
        draft.clear(k);
        setSent({ id, key: k });
        reload();
      }
    } finally {
      setBusy(false);
    }
  };

  const paste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => draft.onPaste(e);

  // the last exchange in that stream: your last message and the chief's after it
  const mineAt = stream.map((m) => m.mine).lastIndexOf(true);
  const mine = mineAt >= 0 ? stream[mineAt] : null;
  const reply = mine ? [...stream.slice(mineAt + 1)].reverse().find((m) => m.author === "chief") : null;
  const strip = !onScreen && mine;
  const just = sent && sent.key === key ? stream.find((m) => m.id === sent.id) : null;
  const w = mine?.delivery ? deliveryWords(mine.delivery, problem) : null;

  return (
    <div ref={bar} className="chf-bar" role="region" aria-label="Message the chief" {...draft.dropProps}>
      {strip && (
        <div className="chf-bar-strip" aria-live="polite">
          <p className="chf-bar-line">
            <span className="chf-bar-who">You</span> {plainLine(mine.body, 90)} {attachmentsLine(mine.attachments)}
            {w && (
              <span className="chf-pill chf-pill-sm" data-tone={w.tone}>
                {w.text}
              </span>
            )}
          </p>
          {reply ? (
            <p className="chf-bar-line">
              <span className="chf-bar-who">Chief</span> {plainLine(reply.body || (reply.refThread ? `opened T-${reply.refThread.id} ${reply.refThread.title}` : ""), 160)} {attachmentsLine(reply.attachments)}
            </p>
          ) : null}
          <button type="button" className="chf-link chf-muted" onClick={onOpen}>
            Open {where === null ? GENERAL.name : `T-${where}`}
          </button>
        </div>
      )}
      {draft.tray}
      <div className="chf-bar-row">
        {draft.pick}
        <div className="chf-bar-field" data-interim={speech.interim ? "" : undefined}>
          <textarea
            ref={box}
            className="chf-bar-input"
            rows={Math.min(5, Math.max(1, text.split("\n").length))}
            value={text}
            maxLength={worker.limit}
            placeholder={speech.listening ? "Listening… speak, then Enter sends" : (target?.placeholder ?? "Open General or a thread to write there")}
            aria-label={target?.label ?? "Message the chief: open General or a thread first"}
            disabled={!chat || !target}
            onChange={(e) => {
              setText(e.target.value);
              dict.track(e.target);
            }}
            onSelect={(e) => dict.track(e.currentTarget)}
            onPaste={(e) => void paste(e)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
              if (e.key === "Escape") {
                // listening: Esc stops it and the box keeps the focus; else it leaves the box
                if (speech.listening) speech.stop();
                else (e.target as HTMLTextAreaElement).blur();
              }
            }}
          />
          {speech.interim && <InterimGhost box={box} text={text} sel={dict.sel} interim={speech.interim} />}
        </div>
        <DictateButton speech={speech} disabled={!chat || !target || callOn} why={callOn ? "Dictation waits while a voice call is on: end the call to dictate." : null} onPress={dict.press} />
        <Button className="chf-bar-send" disabled={busy || draft.busy || !(text.trim() || speech.interim || draft.ids.length) || !chat || !target} onClick={() => void send()} aria-label="Send">
          <Send /> <span className="chf-hide-phone">{busy ? "Sending…" : "Send"}</span>
        </Button>
      </div>
      <p className="chf-bar-meta">
        <DictationLine speech={speech} />
        {worker.picker}
        {extra}
        {chief && (
          <span className="chf-pill chf-pill-sm" data-tone={chief.tone} title="The chief now">
            chief: {chief.text}
          </span>
        )}
        {just?.delivery && (
          <span className="chf-pill chf-pill-sm" data-tone={deliveryWords(just.delivery, problem).tone}>
            your message: {deliveryWords(just.delivery, problem).text}
          </span>
        )}
        <span className="chf-bar-hint">
          <Paperclip aria-hidden /> Enter sends, Shift+Enter a new line; paste, drop or attach files{speech.supported && !speech.unsupported ? `; ${DICTATE_KEYS} dictates` : ""}. {problem ? "Kept until the chief can be told." : "The chief is told a message waits, never its words."}
        </span>
      </p>
    </div>
  );
}

// ─── A new request (the rail's top) ─────────────────────────────────────────

/**
 * The rail's New request box (the owner's D-73, "General thread + request box"; it took New thread's place, the same
 * act): what is typed there and sent ALWAYS opens a new thread whose first message it is, titled from it (its first
 * sentence, as the server makes it: chat-core.ts requestTitle, shown before it goes), in the project of the rail's filter
 * when one is picked (or another chosen in its select), else none; the thread opens and the chief is told by the
 * line, as for any person's thread. Enter sends, Shift+Enter a new line, as the chat bar; files pasted, picked or
 * dropped go with it and the microphone dictates into it (its keys pressed in it, the chat bar's elsewhere). Words but
 * no files are needed: the title is made of them. Its line (the title, the project) shows once there are words, so
 * nothing in the rail moves when the focus comes or goes (a fold on blur moved the rows under a click).
 */
export function RequestBox({ projects, filter, onOpened, disabled = false }: { projects: ProjectChoice[]; filter: string | null; onOpened: (id: number) => void; disabled?: boolean }) {
  const [text, setText] = useState("");
  // the project: the rail's filter unless another was chosen for this request
  const [chosen, setChosen] = useState<string | null | undefined>(undefined);
  const project = chosen === undefined ? filter : chosen;
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const area = useRef<HTMLFormElement>(null);
  // (one key per request: a retry after a failure is the same thread)
  const key = useRef<string | null>(null);
  const worker = useWorkerPicker("request", busy || disabled);
  const draft = useAttachDraft(box, "request");
  const callOn = useCallOn();
  const dict = useChatDictation(box, !disabled && !callOn, area);
  const { speech } = dict;
  const words = text.trim() || speech.interim.trim();

  const send = async () => {
    if (draft.busy || busy || disabled) return;
    if (speech.phase !== "idle" || speech.listening) speech.flush();
    const body = (box.current?.value ?? text).trim();
    if (!body) return;
    key.current ??= clientKey();
    setBusy(true);
    try {
      const t = await openRequest(worker.message(body), project, draft.ids, key.current);
      if (t) {
        key.current = null;
        setText("");
        worker.reset();
        setChosen(undefined);
        draft.clear();
        toast.success(`T-${t.id} opened; the chief is told.`);
        onOpened(t.id);
      }
    } finally {
      setBusy(false);
    }
  };

  const named = (slug: string) => projects.find((p) => p.slug === slug);
  return (
    <form
      ref={area}
      className="chf-req"
      data-own-dictation=""
      {...draft.dropProps}
      aria-label="New request"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      {draft.tray}
      <div className="chf-bar-field" data-interim={speech.interim ? "" : undefined}>
        <textarea
          ref={box}
          className="chf-bar-input chf-req-input"
          rows={Math.min(6, Math.max(1, text.split("\n").length))}
          value={text}
          maxLength={worker.limit}
          placeholder={speech.listening ? "Listening…" : "New request…"}
          aria-label="New request: it opens a thread of its own"
          aria-describedby="chf-req-what"
          disabled={disabled}
          onChange={(e) => {
            setText(e.target.value);
            dict.track(e.target);
          }}
          onSelect={(e) => dict.track(e.currentTarget)}
          onPaste={(e) => void draft.onPaste(e)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
            if (e.key === "Escape") {
              if (speech.listening) speech.stop();
              else (e.target as HTMLTextAreaElement).blur();
            }
          }}
        />
        {speech.interim && <InterimGhost box={box} text={text} sel={dict.sel} interim={speech.interim} />}
      </div>
      {words ? (
        <p className="chf-req-what" id="chf-req-what">
          <span className="chf-req-title">
            New thread: <b>{requestTitle(words)}</b>
          </span>
          <select className="chf-req-project" value={project ?? ""} onChange={(e) => setChosen(e.target.value || null)} aria-label="Its project">
            <option value="">No project</option>
            {project && !named(project) && <option value={project}>{plainLine(project, 60)}</option>}
            {projects.map((p) => (
              <option key={p.slug} value={p.slug}>
                {p.name || p.slug}
              </option>
            ))}
          </select>
        </p>
      ) : (
        <p className="sr-only" id="chf-req-what">
          Opens a thread of its own; quick questions go in General.
        </p>
      )}
      {(speech.listening || speech.error || speech.notice) && (
        <p className="chf-bar-meta">
          <DictationLine speech={speech} />
        </p>
      )}
      {worker.picker}
      <div className="chf-req-row">
        {draft.pick}
        <DictateButton speech={speech} disabled={disabled || callOn} why={callOn ? "Dictation waits while a voice call is on: end the call to dictate." : null} onPress={dict.press} />
        <Button type="submit" className="chf-req-send" disabled={disabled || busy || draft.busy || !(text.trim() || speech.interim)} aria-label="Send the request: it opens a new thread">
          <Send /> {busy ? "Opening…" : "Send"}
        </Button>
      </div>
    </form>
  );
}
