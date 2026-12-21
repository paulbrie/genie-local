"use client";

import { ArrowRight, ChevronDown, ChevronRight, FolderKanban, GitBranch, PanelRightClose, PanelRightOpen, Plus, Tag } from "lucide-react";
import Link from "next/link";
import { Fragment, useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { StatusDot } from "@/components/ui/status-dot";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { DecisionView } from "@/lib/chief/api";
import type { ChatData, ThreadDetail, ThreadSummary } from "@/lib/chief/chat-api";
import { elapsed, railLabel } from "@/lib/chief/chat-core";
import type { PanelFor } from "@/lib/chief/layout-core";
import { plainLine } from "@/lib/chief/light-text";
import { changesWords, ownFacts, panelDecisions, panelThreads, shortSubject, syncWords, threadIdsOf, ticketsWords, withChiefWords, type PanelData, type PanelGit } from "@/lib/chief/panel-core";
import { memberOf } from "@/lib/chief/stands-core";
import type { TeamView } from "@/lib/chief/team-core";
import { compactAge } from "@/lib/chief/tickets-core";
import { formatDateTime } from "@/lib/format";

import { call, errorOf } from "./chat-client";
import { QuickDecision, StaffState, ThreadPill, useQuickAnswer } from "./chat-parts";
import { TicketLine } from "./chief-extras";
import { clock } from "./decision-card";
import { DelegatedWork, reportedWork } from "./delegated-work";
import { AllTickets, NewTicket } from "./panel-tickets";
import { PanelPush } from "./panel-push";
import { StaffTerminal } from "./staff-terminal";
import "./chief.css";
import "./chief-chat.css";

type Ready = Extract<ChatData, { ready: true }>;

/** How often the panel reads its project again while the page is on screen (its git is kept 30 s on the server). */
const PANEL_POLL_MS = 30_000;

export type ProjectPanelProps = {
  panel: PanelFor;
  chat: Ready;
  /** the thread open (null while it is being read) */
  thread: ThreadDetail | null;
  threadId: number;
  decisions: DecisionView[] | null;
  admin: boolean;
  reload: () => void;
  onThread: (id: number | null) => void;
  onFullCard: (n: number) => void;
  /** the header's control: the column's collapse button (a sheet has its own Close) */
  control?: ReactNode;
  /** the chief's team (the page's own read) and its terminal, for the staff terminal; null or absent: none shown */
  team?: TeamView | null;
  chiefName?: string | null;
  /** the sheet's: it closes before the Agents overlay opens (the overlay is under it) */
  onAgent?: () => void;
};

/** A tooltip of the panel (the shared one, never the browser's `title`): its trigger is `children`'s own element. */
function Tip({ text, children, side = "top" }: { text: ReactNode; children: ReactElement; side?: "top" | "left" }) {
  return (
    <Tooltip>
      <TooltipTrigger render={children} />
      <TooltipContent side={side}>{text}</TooltipContent>
    </Tooltip>
  );
}

/**
 * GET /api/chief/project for the project open beside the thread: at once, every 30 s while the tab is visible, at once
 * when it comes back, and every 2 s for a while when its git isn't read yet (the server never waits on git).
 */
function usePanelData(slug: string | null, ticket: number | null, revision: number) {
  const key = slug ? `${slug}#${ticket ?? ""}` : "";
  const [got, setGot] = useState<{ key: string; data: PanelData | null; error: string | null } | null>(null);
  useEffect(() => {
    if (!slug) return;
    let active = true;
    let busy = false;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      if (busy) return;
      clearTimeout(timer);
      if (document.visibilityState !== "visible") return;
      busy = true;
      const r = await call(`/api/chief/project?slug=${encodeURIComponent(slug)}${ticket ? `&ticket=${ticket}` : ""}`, "GET");
      busy = false;
      if (!active) return;
      if (r.ok) {
        const data = r.json as unknown as PanelData;
        setGot({ key, data, error: null });
        const reading = data.known && data.git.state === "reading";
        tries = reading ? tries + 1 : 0;
        timer = setTimeout(run, reading && tries < 10 ? 2_000 : PANEL_POLL_MS);
      } else {
        setGot((g) => ({ key, data: g?.key === key ? g.data : null, error: errorOf(r) }));
        timer = setTimeout(run, PANEL_POLL_MS);
      }
    };
    void run();
    const back = () => {
      if (document.visibilityState === "visible") void run();
    };
    document.addEventListener("visibilitychange", back);
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", back);
    };
  }, [slug, ticket, key, revision]);
  return got?.key === key ? got : null;
}

function PanelWork({ thread, team, chat }: ProjectPanelProps) {
  if (!thread?.workers.length) return null;
  return (
    <DelegatedWork inline
      key={thread.id}
      title={`T-${thread.id} · ${thread.title}`}
      now={chat.now}
      workers={thread.workers.map(w => reportedWork(w, memberOf(team?.members, thread.id, w.name)))}
    />
  );
}

/**
 * The project panel's content (step 2 of D-73; panel-core.ts decides what's in it): beside a thread of a project of this
 * server, the project (its state, ports and production, its pages), its tickets in progress and to do, its git, its
 * decisions waiting and with the chief, its other threads; beside one whose project is only a tag, or none, the
 * thread's own staff, decisions and what happened, and Set project for an admin. Every section says when it has
 * nothing; the tickets and git hold their place while they are read.
 */
export function ProjectPanel(p: ProjectPanelProps) {
  return p.panel.kind === "project" ? <KnownProject {...p} panel={p.panel} /> : <NoProject {...p} panel={p.panel} />;
}

// ─── A project of this server ───────────────────────────────────────────────

function KnownProject(p: ProjectPanelProps & { panel: Extract<PanelFor, { kind: "project" }> }) {
  const { panel, chat, threadId } = p;
  const [revision, refresh] = useState(0);
  const got = usePanelData(panel.slug, panel.ticket, revision);
  const data = got?.data ?? null;
  const known = data?.known ? data : null;
  const name = known?.project.name ?? panel.label;
  const base = `/projects/${encodeURIComponent(panel.slug)}`;
  const threads = panelThreads(chat.threads, { slug: panel.slug, current: threadId });
  const decisions = panelDecisions(p.decisions, { slug: panel.slug, threads: threadIdsOf(chat.threads, panel.slug, threadId) });
  const running = known?.project.running ?? null;
  const prod = known?.project.production ?? null;

  return (
    <div className="chf-pp" data-kind="project">
      <header className="chf-pp-head">
        <div className="chf-pp-name">
          {running === null ? (
            <span className="chf-pp-dot-sk" aria-hidden />
          ) : (
            <StatusDot color={running ? "bg-emerald-500" : "bg-muted-foreground/30"} pulse={running} size="md" label={running ? "Running" : "Not running"} />
          )}
          <Tip text={name !== panel.slug ? `${name} · ${panel.slug}: open its page` : `${name}: open its page`}>
            <Link className="chf-pp-title" href={base}>
              {name}
            </Link>
          </Tip>
          {!!known?.project.ports.length && (
            <span className="chf-pp-ports" aria-label={`running on port${known.project.ports.length === 1 ? "" : "s"} ${known.project.ports.join(", ")}`}>
              :{known.project.ports.join(" :")}
            </span>
          )}
          {known?.project.archived && <span className="chf-pill chf-pill-sm" data-tone="idle">archived</span>}
          {p.control}
        </div>
        <div className="chf-pp-line">
          <nav className="chf-pp-links" aria-label={`${name}'s pages`}>
            {(
              [
                ["Board", "tasks"],
                ["Files", "files"],
                ["Git", "git"],
                ["Scripts", "scripts"],
              ] as const
            ).map(([label, tab], i) => (
              <Fragment key={tab}>
                {i > 0 && <span aria-hidden> · </span>}
                <Link href={`${base}/${tab}`}>{label}</Link>
              </Fragment>
            ))}
          </nav>
          {prod && (
            <Tip text={`Production: ${prod}`}>
              <a className="chf-pp-prod" href={prod} target="_blank" rel="noreferrer">
                {prod.replace(/^https?:\/\//, "").replace(/\/$/, "")} ↗
              </a>
            </Tip>
          )}
        </div>
      </header>
      <StaffTerminal threadId={threadId} team={p.team} chiefName={p.chiefName ?? null} who={chat.me.name} onAgent={p.onAgent} />
      <div className="chf-pp-body">
        <PanelWork {...p} />
        {got?.error && !data && <p className="chf-pp-none chf-pp-error">{got.error}</p>}
        {data && !data.known && <p className="chf-pp-none">No project of the folder name {panel.slug} on this server any more: its tickets and git can&apos;t be shown.</p>}
        <Tickets key={panel.slug} data={known} slug={panel.slug} threadId={threadId} refresh={() => refresh(n => n + 1)} onOpenThread={(id) => p.onThread(id)} onFullCard={p.onFullCard} />
        <Git slug={panel.slug} admin={p.admin} refresh={() => refresh(n => n + 1)} git={known ? known.git : null} now={known?.now ?? chat.now} href={`${base}/git`} />
        {/* (the page's own data has these at once; held until the panel's first answer, so they don't move down as the
            tickets and git above them come: the panel fills once) */}
        {got ? (
          <>
            <Decisions {...decisions} name={name} admin={p.admin} threadId={threadId} now={chat.now} reload={p.reload} onFullCard={p.onFullCard} onOpenThread={(id) => p.onThread(id)} />
            <Threads {...threads} name={name} who={chat.me.name} onThread={(id) => p.onThread(id)} />
          </>
        ) : (
          <>
            <PendingSection id="chf-pp-dec" title="Decisions" rows={3} />
            <PendingSection id="chf-pp-th" title="Threads" rows={2} />
          </>
        )}
      </div>
    </div>
  );
}

/** A section's head: its heading, a quiet count, and a link or a control at its right. */
function SectionHead({ id, title, count, children }: { id: string; title: string; count?: string; children?: ReactNode }) {
  return (
    <div className="chf-pp-sh">
      <h3 className="chf-h" id={id}>
        {title}
      </h3>
      {count && <span className="chf-pp-count">{count}</span>}
      {children}
    </div>
  );
}

/**
 * Rows held in place while a section is read, as many as it usually has; git's are its two lines and five commits' rows
 * at their very height, so the sections under it don't move when it comes.
 */
function Skeleton({ rows, line = false }: { rows: number; line?: boolean }) {
  return (
    <div className="chf-pp-sk" data-line={line ? "" : undefined} aria-hidden>
      {line && (
        <>
          <span className="chf-pp-sk-line" />
          <span className="chf-pp-sk-line" />
        </>
      )}
      {Array.from({ length: rows }, (_, i) => (
        <span key={i} className="chf-pp-sk-row" style={{ width: `${88 - ((i * 17) % 34)}%` }} />
      ))}
    </div>
  );
}

/** A section of the page's own data, its heading and rows, while the panel's first answer is awaited. */
function PendingSection({ id, title, rows }: { id: string; title: string; rows: number }) {
  return (
    <section className="chf-pp-sec" aria-labelledby={id} aria-busy>
      <SectionHead id={id} title={title} />
      <Skeleton rows={rows} />
    </section>
  );
}

function Tickets({ data, slug, threadId, refresh, onOpenThread, onFullCard }: { data: Extract<PanelData, { known: true }> | null; slug: string; threadId: number; refresh: () => void; onOpenThread: (id: number) => void; onFullCard: (n: number) => void }) {
  const tk = data?.tickets;
  const [adding, setAdding] = useState(false);
  const [all, setAll] = useState(false);
  const [created, setCreated] = useState<number | null>(null);
  return (
    <section className="chf-pp-sec" aria-labelledby="chf-pp-tk" aria-busy={!data}>
      <SectionHead id="chf-pp-tk" title="Tickets" count={tk ? ticketsWords(tk.counts) : undefined}>
        {data && (
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <Button size="xs" variant="ghost" onClick={() => setAll(!all)}>{all ? "Overview" : "All tickets"}</Button>
            {!adding && <Button size="xs" variant="outline" onClick={() => setAdding(true)}><Plus />New ticket</Button>}
          </div>
        )}
      </SectionHead>
      {adding && <NewTicket slug={slug} cancel={() => setAdding(false)} created={id => {
        setCreated(id);
        setAdding(false);
        setAll(true);
        refresh();
      }} />}
      {!tk ? (
        <Skeleton rows={3} />
      ) : all ? (
        <AllTickets key={created} slug={slug} updated={data!.now} created={created} />
      ) : (
        <>
          {tk.shown.length > 0 ? (
            <div className="chf-pp-tk">
              <ul className="chf-tk-list" aria-label="Tickets in progress, then to do">
                {tk.shown.map((t) => (
                  <TicketLine key={t.id} slug={slug} t={t} now={data!.now} onOpenThread={onOpenThread} onFullCard={onFullCard} mine={t.id === tk.mine} thread={threadId} />
                ))}
                {tk.more > 0 && (
                  <li className="chf-tk-more-li">
                    <button className="chf-tk-more" onClick={() => setAll(true)}>Show {tk.more} more <ArrowRight aria-hidden /></button>
                  </li>
                )}
              </ul>
            </div>
          ) : (
            <p className="chf-pp-none">Nothing open: no ticket in progress or to do.</p>
          )}
          {tk.mineElse && (
            <p className="chf-pp-note">
              This thread&apos;s ticket, #{tk.mineElse.id} &ldquo;{plainLine(tk.mineElse.title, 80)}&rdquo;,{" "}
              {tk.mineElse.status === "done" ? "is done." : tk.mineElse.status === "elsewhere" ? "is another project's." : `is ${tk.mineElse.status}.`}
            </p>
          )}
        </>
      )}
    </section>
  );
}

function Git({ slug, admin, refresh, git, now, href }: { slug: string; admin: boolean; refresh: () => void; git: PanelGit | null; now: string; href: string }) {
  const g = git;
  return (
    <section className="chf-pp-sec" aria-labelledby="chf-pp-git" aria-busy={!g || g.state === "reading"}>
      <SectionHead id="chf-pp-git" title="Git">
        {admin && g?.state === "ok" && <PanelPush key={slug} slug={slug} git={g} refresh={refresh} />}
        <Link className="chf-pp-more" href={href}>
          history <ArrowRight aria-hidden />
        </Link>
      </SectionHead>
      {!g || g.state === "reading" ? (
        <Skeleton rows={5} line />
      ) : g.state === "none" ? (
        <p className="chf-pp-none">No repository of its own: its Git page offers to import one or start one.</p>
      ) : g.state === "failed" ? (
        <p className="chf-pp-none chf-pp-error">Git couldn&apos;t be read: {g.why}</p>
      ) : (
        <>
          <p className="chf-pp-gitline">
            <GitBranch aria-hidden />
            <span className="chf-mono chf-pp-branch">{g.branch ?? "detached HEAD"}</span>
            {g.branch && <span className="chf-pp-sync">{syncWords(g.sync)}</span>}
            <span className="chf-pp-changes" data-dirty={g.changes ? "" : undefined}>
              {changesWords(g.changes)}
            </span>
          </p>
          {g.own && (
            <p className="chf-pp-note">
              In <span className="chf-mono">{g.dir}</span>, this server&apos;s own repository: the project&apos;s folder{g.cloneDir ? <> (<span className="chf-mono">{g.cloneDir}</span>)</> : null} is another clone of it, and its Git page shows that one.
            </p>
          )}
          {g.commits.length ? (
            <ol className="chf-pp-commits" aria-label="The last commits">
              {g.commits.map((c) => (
                <li key={c.sha} className="chf-pp-commit">
                  <span className="chf-mono chf-pp-sha">{c.sha}</span>
                  <Tip text={c.subject}>
                    <span className="chf-pp-subj" tabIndex={0}>
                      {shortSubject(c.subject, 160)}
                    </span>
                  </Tip>
                  <Tip text={formatDateTime(c.at)} side="left">
                    <time className="chf-pp-age" dateTime={c.at}>
                      {compactAge(c.at, now)}
                    </time>
                  </Tip>
                </li>
              ))}
            </ol>
          ) : (
            <p className="chf-pp-none">No commit yet.</p>
          )}
          {g.others.length > 0 && (
            <p className="chf-pp-note">
              {g.app ? `That is ${g.app}'s; ` : ""}
              {g.others.length} more repositor{g.others.length === 1 ? "y" : "ies"} ({g.others.join(", ")}) on the Git page.
            </p>
          )}
        </>
      )}
    </section>
  );
}

function Decisions({
  waiting,
  withChief,
  moreWithChief,
  name,
  admin,
  threadId,
  now,
  reload,
  onFullCard,
  onOpenThread,
}: ReturnType<typeof panelDecisions> & { name: string; admin: boolean; threadId: number; now: string; reload: () => void; onFullCard: (n: number) => void; onOpenThread: (id: number) => void }) {
  const { busy, answer } = useQuickAnswer(reload);
  const open = waiting.filter((d) => d.state === "open").length;
  return (
    <section className="chf-pp-sec" aria-labelledby="chf-pp-dec">
      <SectionHead id="chf-pp-dec" title="Decisions" count={waiting.length ? `${open} waiting${waiting.length > open ? ` · ${waiting.length - open} put off` : ""}` : undefined} />
      {waiting.length > 0 ? (
        <ul className="chf-pp-decs">
          {waiting.map((d) => (
            <QuickDecision
              key={d.number}
              d={d}
              admin={admin}
              busy={busy}
              onAnswer={(x, o) => void answer(x, o)}
              onFullCard={onFullCard}
              onOpenThread={onOpenThread}
              thread={d.threadId !== threadId ? d.threadId : null}
              note={d.state === "snoozed" && d.snoozedUntil ? `put off until ${clock(d.snoozedUntil)}` : null}
            />
          ))}
        </ul>
      ) : (
        <p className="chf-pp-none">No decision about {name} is waiting.</p>
      )}
      {waiting.length > 0 && !admin && <p className="chf-pp-note">Only this server&apos;s admins answer decisions.</p>}
      {withChief.length > 0 && (
        <>
          <h4 className="chf-pp-subh">With the chief · {withChief.length + moreWithChief}</h4>
          <ul className="chf-pp-brief">
            {withChief.map((d) => (
              <li key={d.number}>
                <button type="button" className="chf-pp-brief-btn" onClick={() => onFullCard(d.number)}>
                  <span className="chf-mono">D-{d.number}</span> <span className="chf-pp-brief-title">{d.title}</span>
                </button>
                <span className="chf-pp-meta">
                  {withChiefWords(d)}
                  {d.answer ? ` · ${compactAge(d.answer.at, now)}` : ""}
                </span>
              </li>
            ))}
          </ul>
          {moreWithChief > 0 && <p className="chf-pp-note">+{moreWithChief} more on the Decisions tab.</p>}
        </>
      )}
    </section>
  );
}

function ThreadRow({ t, onThread }: { t: ThreadSummary; onThread: (id: number) => void }) {
  return (
    <li>
      <button type="button" className="chf-pp-thread" onClick={() => onThread(t.id)} aria-label={`Open ${railLabel({ id: t.id, title: t.title, view: t.view, badge: t.badge, line: t.line, unread: t.unread })}`}>
        <span className="chf-rail-id">T-{t.id}</span>
        <span className="chf-pp-ttitle">{t.title}</span>
        <ThreadPill view={t.view} liveWorkers={t.liveWorkers} />
      </button>
    </li>
  );
}

/** Its other threads: needs you and working first; done and closed lately folded with their count, kept per person. */
function Threads({ live, done, name, who, onThread, tag = false }: ReturnType<typeof panelThreads> & { name: string; who: string; onThread: (id: number) => void; tag?: boolean }) {
  const key = `admin.chief.panel.done.${who}`;
  // (the page draws the chat only in the browser, once its data came: no server render to match)
  const [showDone, setShowDone] = useState(() => typeof window !== "undefined" && localStorage.getItem(key) === "1");
  const toggle = () =>
    setShowDone((v) => {
      localStorage.setItem(key, v ? "0" : "1");
      return !v;
    });
  return (
    <section className="chf-pp-sec" aria-labelledby="chf-pp-th">
      <SectionHead id="chf-pp-th" title={tag ? "Threads with this tag" : "Threads"} count={live.length ? `${live.length} open` : undefined} />
      {live.length > 0 ? (
        <ul className="chf-pp-threads">
          {live.map((t) => (
            <ThreadRow key={t.id} t={t} onThread={onThread} />
          ))}
        </ul>
      ) : (
        <p className="chf-pp-none">{done.length ? `No other thread on ${name} is open.` : `No other thread on ${name}.`}</p>
      )}
      {done.length > 0 && (
        <>
          <button type="button" className="chf-pp-fold" aria-expanded={showDone} aria-controls="chf-pp-done" onClick={toggle}>
            {showDone ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
            Done or closed lately · {done.length}
          </button>
          {showDone && (
            <ul className="chf-pp-threads" id="chf-pp-done">
              {done.map((t) => (
                <ThreadRow key={t.id} t={t} onThread={onThread} />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

// ─── A tag only, or no project ──────────────────────────────────────────────

function NoProject(p: ProjectPanelProps & { panel: Extract<PanelFor, { kind: "tag" | "unset" }> }) {
  const { panel, thread, chat, threadId } = p;
  const own = thread ? ownFacts(thread) : null;
  const threads = panel.kind === "tag" ? panelThreads(chat.threads, { slug: panel.slug, current: threadId }) : null;
  const { busy, answer } = useQuickAnswer(p.reload);
  return (
    <div className="chf-pp" data-kind={panel.kind}>
      <header className="chf-pp-head">
        <div className="chf-pp-name">
          <Tag className="chf-pp-icon" aria-hidden />
          <span className="chf-pp-title" data-none={panel.kind === "unset" ? "" : undefined}>
            {panel.kind === "tag" ? panel.label : "No project"}
          </span>
          {p.control}
        </div>
        <p className="chf-pp-note">
          {panel.kind === "tag"
            ? `A tag only: no project of the folder name ${panel.slug} on this server, so no tickets or git here.`
            : "This thread belongs to no project, so no tickets or git here."}
        </p>
        {p.admin && <SetProject threadId={threadId} projects={chat.projects} current={panel.kind === "tag" ? panel.slug : null} reload={p.reload} />}
      </header>
      <StaffTerminal threadId={threadId} team={p.team} chiefName={p.chiefName ?? null} who={chat.me.name} onAgent={p.onAgent} />
      <div className="chf-pp-body">
        <PanelWork {...p} />
        <section className="chf-pp-sec" aria-labelledby="chf-pp-staff" aria-busy={!own}>
          <SectionHead id="chf-pp-staff" title="Staff" count={own ? `${own.staff.length + own.moreStaff}` : undefined} />
          {!own ? (
            <Skeleton rows={2} />
          ) : own.staff.length ? (
            <ul className="chf-pp-staff">
              {own.staff.map((w) => (
                <li key={w.name} className="chf-pp-staffer">
                  <StaffState state={w.state} />
                  <span className="chf-pp-sname">{w.name}</span>
                  <span className="chf-pp-meta">{w.state === "running" || w.state === "waiting" ? `for ${elapsed(w.startedAt, new Date(chat.now))}` : `took ${elapsed(w.startedAt, new Date(w.updatedAt))}`}</span>
                </li>
              ))}
              {own.moreStaff > 0 && <li className="chf-pp-note">+{own.moreStaff} more in the thread</li>}
            </ul>
          ) : (
            <p className="chf-pp-none">No staff reported in it.</p>
          )}
        </section>
        <section className="chf-pp-sec" aria-labelledby="chf-pp-dec">
          <SectionHead id="chf-pp-dec" title="Decisions" count={own ? `${own.decisions.length + own.moreDecisions}` : undefined} />
          {!own ? (
            <Skeleton rows={2} />
          ) : own.decisions.length ? (
            <ul className="chf-pp-decs">
              {own.decisions.map((d) =>
                d.state === "open" || d.state === "snoozed" ? (
                  <QuickDecision key={d.number} d={d} admin={p.admin} busy={busy} onAnswer={(x, o) => void answer(x, o)} onFullCard={p.onFullCard} onOpenThread={(id) => p.onThread(id)} thread={null} note={d.state === "snoozed" && d.snoozedUntil ? `put off until ${clock(d.snoozedUntil)}` : null} />
                ) : (
                  <li key={d.number} className="chf-pp-brief-li">
                    <button type="button" className="chf-pp-brief-btn" onClick={() => p.onFullCard(d.number)}>
                      <span className="chf-mono">D-{d.number}</span> <span className="chf-pp-brief-title">{d.title}</span>
                    </button>
                    <span className="chf-pp-meta">{d.state === "answered" ? `${withChiefWords(d)} · with the chief` : d.state}</span>
                  </li>
                ),
              )}
              {own.moreDecisions > 0 && <li className="chf-pp-note">+{own.moreDecisions} more in the thread</li>}
            </ul>
          ) : (
            <p className="chf-pp-none">No decision asked in it.</p>
          )}
        </section>
        <section className="chf-pp-sec" aria-labelledby="chf-pp-tl">
          <SectionHead id="chf-pp-tl" title="What happened" count={own && own.timeline.length ? `latest ${own.timeline.length}${own.earlier ? ` of ${own.timeline.length + own.earlier}` : ""}` : undefined} />
          {!own ? (
            <Skeleton rows={3} />
          ) : own.timeline.length ? (
            <ol className="chf-pp-tl">
              {own.timeline.map((it) => (
                <li key={it.key} className="chf-pp-tlrow">
                  <span className="chf-tl-mark" data-tone={it.tone} aria-hidden />
                  <span className="chf-pp-tltext">{it.text}</span>
                  <Tip text={formatDateTime(it.at)} side="left">
                    <time className="chf-pp-age" dateTime={it.at}>
                      {compactAge(it.at, chat.now)}
                    </time>
                  </Tip>
                </li>
              ))}
            </ol>
          ) : (
            <p className="chf-pp-none">Nothing recorded yet.</p>
          )}
        </section>
        {threads && panel.kind === "tag" && <Threads {...threads} name={panel.label} who={chat.me.name} onThread={(id) => p.onThread(id)} tag />}
      </div>
    </div>
  );
}

/**
 * Set project (an admin's; PATCH /api/chief/threads/[id] {action: "project"}, what the CLI's `thread project` does): the
 * server's projects, and "none" to clear a tag. Nothing else changes; the chief sees the thread's project at its next
 * read.
 */
function SetProject({ threadId, projects, current, reload }: { threadId: number; projects: Ready["projects"]; current: string | null; reload: () => void }) {
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLSelectElement>(null);
  const set = async (v: string) => {
    if (!v) return;
    setBusy(true);
    const project = v === "\u0000none" ? null : v;
    const r = await call(`/api/chief/threads/${threadId}`, "PATCH", { action: "project", project });
    setBusy(false);
    if (ref.current) ref.current.value = "";
    if (!r.ok) toast.error(errorOf(r));
    else toast.success(project ? `T-${threadId} is on ${projects.find((x) => x.slug === project)?.name || project} now.` : `T-${threadId} has no project now.`);
    reload();
  };
  return (
    <label className="chf-pp-set">
      <span>Set project</span>
      <select ref={ref} defaultValue="" disabled={busy} onChange={(e) => void set(e.target.value)} aria-label={`Set T-${threadId}'s project`}>
        <option value="" disabled>
          {projects.length ? "Choose one…" : "No project on this server"}
        </option>
        {projects.map((x) => (
          <option key={x.slug} value={x.slug}>
            {x.name && x.name !== x.slug ? `${x.name} · ${x.slug}` : x.slug}
          </option>
        ))}
        {current && <option value={"\u0000none"}>None (drop the tag {current})</option>}
      </select>
    </label>
  );
}

// ─── Where it shows ─────────────────────────────────────────────────────────

/**
 * The panel as the third column (from 1280 px), or, collapsed by this person, a strip with its handle: a button that
 * shows it again (the choice kept in this browser, layout-core.ts panelKey).
 */
export function PanelColumn({ mode, label, onCollapse, children }: { mode: "column" | "strip"; label: string; onCollapse: (collapsed: boolean) => void; children: ReactNode }) {
  if (mode === "strip")
    return (
      <aside className="chf-pp-col" data-mode="strip" id="chf-pp" aria-label="Project panel (hidden)">
        <Tip text={`Show the project panel: ${label}`} side="left">
          <button type="button" className="chf-pp-handle" aria-expanded={false} aria-controls="chf-pp" onClick={() => onCollapse(false)} aria-label={`Show the project panel: ${label}`}>
            <PanelRightOpen aria-hidden />
            <span className="chf-pp-handle-text" aria-hidden>
              {label}
            </span>
          </button>
        </Tip>
      </aside>
    );
  return (
    <aside className="chf-pp-col" data-mode="column" id="chf-pp" aria-label={`Project panel: ${label}`}>
      {children}
    </aside>
  );
}

/** The column's collapse button, in the panel's header. */
export function CollapseButton({ onCollapse }: { onCollapse: (collapsed: boolean) => void }) {
  return (
    <Tip text="Hide the project panel (kept hidden in this browser)" side="left">
      <button type="button" className="chf-pp-collapse" aria-expanded aria-controls="chf-pp" onClick={() => onCollapse(true)} aria-label="Hide the project panel">
        <PanelRightClose aria-hidden />
      </button>
    </Tip>
  );
}

/** Under 1280 px: the panel as a sheet from the right (the whole screen on a phone), Escape or Close to leave it. */
export function PanelSheet({ open, onOpenChange, label, children }: { open: boolean; onOpenChange: (open: boolean) => void; label: string; children: ReactNode }) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="chf-pp-sheet w-full gap-0 p-0 sm:max-w-[420px]">
        <SheetTitle className="sr-only">Project panel: {label}</SheetTitle>
        {children}
      </SheetContent>
    </Sheet>
  );
}

/** The thread header's "Project" button that opens the sheet (under 1280 px). */
export function ProjectButton({ label, open, onOpen }: { label: string; open: boolean; onOpen: () => void }) {
  return (
    <Button size="sm" variant="outline" className="chf-pp-open" onClick={onOpen} aria-haspopup="dialog" aria-expanded={open} aria-label={`Project: ${label}`}>
      <FolderKanban aria-hidden /> Project
    </Button>
  );
}
