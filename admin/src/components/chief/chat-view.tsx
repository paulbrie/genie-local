"use client";

import { ArrowLeft, ChevronDown, ChevronRight, MessagesSquare, Orbit, Pin, Search, UserRound, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { toast } from "sonner";

import { openAgentTeam } from "@/components/agent-team-overlay";
import { Wisp } from "@/components/brand/wisp";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { DecisionView } from "@/lib/chief/api";
import type { ChatData, MessageView, ThreadDetail, ThreadSummary, WorkerView } from "@/lib/chief/chat-api";
import { AUTO_CLOSE_MS, elapsed, GENERAL, railGroup, railLabel, threadMatches } from "@/lib/chief/chat-core";
import { isOutcomeKind, isYesNo, optionsOf, YES_VERB } from "@/lib/chief/core";
import { plainLine } from "@/lib/chief/light-text";
import { agentTarget, memberOf, parseSeen, seenKeyOf, standsKey, standsOpen, standsSeenKey, standsUpdated, withSeen } from "@/lib/chief/stands-core";
import type { TeamMember, TeamView } from "@/lib/chief/team-core";
import { compactAge, liveOn, starredWords, type StarredProject } from "@/lib/chief/tickets-core";
import { columnsFor, PANEL_QUERY, panelCollapsed, panelFor, panelKey, panelMode, type View } from "@/lib/chief/layout-core";
import { minimizeTerminal } from "@/store/terminals";
import { foldTimeline, linesInTimeline, TIMELINE_SHOWN, type TimelineItem } from "@/lib/chief/timeline-core";
import { confirmDialog, promptDialog } from "@/lib/ask";
import { formatDateTime } from "@/lib/format";
import { CHIEF_RECOUNT_EVENT } from "@/lib/use-nav-badges";

import { postAnswers } from "./answers-client";
import { call, errorOf } from "./chat-client";
import { ChiefModel, WorkerMark, chiefLabel } from "./chief-model";
import { ThreadTokens } from "./thread-usage";
import { MessageList, ProjectTag, QuickDecision, StaffState, ThreadPill, WorkingSpin, useQuickAnswer } from "./chat-parts";
import { RequestBox, TicketsBlock } from "./chief-extras";
import { agoText, clock, DeliveryPill, KindChip, OutcomePill } from "./decision-card";
import { DoingLine, doingWords } from "./doing-line";
import { LightText } from "./light-text";
import { MAIN_MIN, PaneHandle, type PaneSpec } from "./pane-resize";
import { CollapseButton, PanelColumn, PanelSheet, ProjectButton, ProjectPanel } from "./project-panel";
import { useScrollKeeper } from "./scroll-keep";
import "./chief.css";
import "./chief-chat.css";

type Ready = Extract<ChatData, { ready: true }>;

export type ChatViewProps = {
  chat: Ready;
  /** the decisions as /api/chief has them (null before its migration) */
  decisions: DecisionView[] | null;
  admin: boolean;
  problem: string | null;
  /** below lg: one pane at a time (the phone's Chat or Threads tab) */
  mobile: boolean;
  phonePane: "chat" | "threads";
  threadId: number | null;
  /** what the view beside the rail shows: General, the thread open, or nothing yet (layout-core.ts) */
  view: View;
  /** open a rail row in the view: a thread, or General (null) */
  onThread: (id: number | null) => void;
  /** back to the list (a phone's Threads tab) */
  onList: () => void;
  /** read both again now */
  reload: () => void;
  onFullCard: (n: number) => void;
  onAllDecisions: () => void;
  /** the rail's project filter (a folder name, `?project=`), or null for all */
  project: string | null;
  onProject: (slug: string | null) => void;
  /** a note in the view's header, a thread's or General's (voice-follow.tsx: "Shown by Claude · voice"), or nothing */
  headNote?: ReactNode;
  /** the chief's team (the page's own read), for a staff line's agent, model and line; null before it came */
  team?: TeamView | null;
  /** the chief's terminal, which the Agents overlay is opened on for a staff line's agent */
  chiefName?: string | null;
};

// ─── A stream with its earlier pages ────────────────────────────────────────

/** The latest page as polled, with the earlier pages asked for (kept while the stream is the same). */
function useStream(key: string, threadParam: string, latest: MessageView[], latestHasMore: boolean) {
  const [older, setOlder] = useState<{ key: string; list: MessageView[]; hasMore: boolean } | null>(null);
  const mine = older?.key === key ? older : null;
  const messages = useMemo(() => {
    if (!mine) return latest;
    const ids = new Set(latest.map((m) => m.id));
    return [...mine.list.filter((m) => !ids.has(m.id)), ...latest].sort((a, b) => a.id - b.id);
  }, [mine, latest]);
  const hasMore = mine ? mine.hasMore : latestHasMore;
  const loadOlder = useCallback(async () => {
    const first = messages[0];
    if (!first) return;
    const r = await call(`/api/chief/chat/messages?thread=${threadParam}&before=${first.id}`, "GET");
    if (!r.ok) {
      toast.error(errorOf(r));
      return;
    }
    const list = (r.json.messages as MessageView[]) ?? [];
    setOlder((o) => ({ key, list: [...list, ...(o?.key === key ? o.list : [])], hasMore: !!r.json.hasMore }));
  }, [messages, threadParam, key]);
  return { messages, hasMore, loadOlder };
}

/** This person looked at a stream: said to the admin when it's on screen and its latest message changes. */
function useSeen(threadId: number | null, lastId: number | null, shown: boolean) {
  const said = useRef<string | null>(null);
  useEffect(() => {
    if (!shown || document.visibilityState !== "visible") return;
    const k = `${threadId ?? "main"}:${lastId ?? 0}`;
    if (said.current === k) return;
    said.current = k;
    // (then the browser tab's count, which counts the chief's answers not looked at, is asked again)
    void call("/api/chief/chat/seen", "POST", { thread: threadId }).then(() => window.dispatchEvent(new Event(CHIEF_RECOUNT_EVENT)));
  }, [threadId, lastId, shown]);
}

// ─── The view ───────────────────────────────────────────────────────────────

/**
 * Whether a media query matches, right from the first render (the chat is drawn only in the browser, once its data
 * came), so the project panel's column is there at once rather than a frame later; follows its changes.
 */
function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (on) => {
      const mq = window.matchMedia(query);
      mq.addEventListener("change", on);
      return () => mq.removeEventListener("change", on);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

function projectSpec(who: string): PaneSpec {
  return {
    cssVar: "--chf-panel-w",
    storageKey: `admin.chief.projectWidth.${who}`,
    min: 320,
    max: grid => grid.clientWidth - MAIN_MIN - (grid.querySelector<HTMLElement>(":scope > .chf-rail")?.offsetWidth ?? 264),
    edge: "left",
    label: "Resize the project panel",
  };
}

/** The project panel's column (or its strip) beside the view now, in px; 0 when there is none. */
function panelWidth(g: HTMLElement): number {
  return g.querySelector<HTMLElement>(":scope > .chf-pp-col")?.getBoundingClientRect().width ?? 0;
}

/**
 * The rail, resizable on a desktop (pane-resize.tsx), remembered per person; the view beside it, General or a thread,
 * keeps MAIN_MIN, the project panel beside a thread its own width.
 */
function railSpec(who: string): PaneSpec {
  return {
    cssVar: "--chf-rail-w",
    storageKey: `admin.chief.rail.${who}`,
    min: 220,
    max: (g) => Math.min(520, g.getBoundingClientRect().width - MAIN_MIN - panelWidth(g)),
    edge: "right",
    label: "Resize the threads' list",
  };
}

/**
 * The Chief of Staff page's chat: the thread rail (New request, search, General pinned first, the starred projects'
 * filter, the threads grouped Needs you / Working / Done with a dot for what changed since this person looked) and the
 * view beside it (layout-core.ts): General, the main chat as a thread is shown (paged, pointer cards into threads,
 * "Needs you" pinned at its foot), or the thread open (where it stands, its decisions, staff, timeline, its messages).
 * From 1024 px the rail and the view, and from 1280 px beside a thread its project's panel (project-panel.tsx), a third
 * column or its strip; below, one at a time (a phone's Chat and Threads tabs), the panel a sheet from the thread's
 * header. The panes are in the page in the order they're seen, so Tab and a screen reader follow the
 * eye; each keeps its scroll (scroll-keep.ts); opening or leaving a thread only adds or takes away its pane, General
 * hidden meanwhile, never remade.
 * Anyone signed in writes; only admins answer decisions and close threads (the routes check it too). A message is
 * kept; the chief is told by a fixed line in its terminal, never the words.
 */
export function ChatView(p: ChatViewProps) {
  const { chat, threadId, view } = p;
  const thread = chat.thread && chat.thread.id === threadId ? chat.thread : null;
  const pane = p.mobile ? (p.phonePane === "threads" ? "rail" : view.kind === "thread" ? "thread" : view.kind === "general" ? "main" : "empty") : undefined;
  const panelSpec = useMemo(() => projectSpec(chat.me.name), [chat.me.name]);
  const spec = useMemo(() => railSpec(chat.me.name), [chat.me.name]);

  // (stable, so a read re-renders only the messages that changed: MessageItem is memoised)
  const { onThread, reload } = p;
  const openThread = useCallback((id: number) => onThread(id), [onThread]);

  const split = useCallback(
    async (m: MessageView) => {
      const title = await promptDialog("A title for the new thread (what it's about, on its own)", plainLine(m.body, 80), {
        title: "Split into a thread",
        confirmLabel: "Make the thread",
        placeholder: "Map editor: undo loses the last stroke",
      });
      if (!title?.trim()) return;
      const r = await call("/api/chief/threads", "POST", { title: title.trim(), fromMessage: m.id });
      if (!r.ok) {
        toast.error(errorOf(r));
        return;
      }
      const t = r.json.thread as ThreadSummary;
      toast.success(`Thread T-${t.id} made; the chief is told.`);
      reload();
      onThread(t.id);
    },
    [reload, onThread],
  );

  // The project panel (step 2 of D-73) beside a thread: what it is about from the rail's row (known before the thread is
  // read, so the columns don't move when it comes), a column from 1280 px (or its strip, collapsed by this person), a
  // sheet from the thread's header below; none beside General.
  const row = threadId ? (chat.threads.find((t) => t.id === threadId) ?? thread) : null;
  const panel = panelFor(view, row);
  const wide = useMedia(PANEL_QUERY);
  const who = chat.me.name;
  // (the page draws the chat only in the browser, once its data came: no server render to match)
  const [collapsed, setCollapsed] = useState(() => typeof window !== "undefined" && panelCollapsed(localStorage.getItem(panelKey(who))));
  const collapse = useCallback(
    (v: boolean) => {
      setCollapsed(v);
      localStorage.setItem(panelKey(who), v ? "closed" : "open");
    },
    [who],
  );
  const mode = panelMode(panel, wide, collapsed);
  // (the sheet belongs to the thread it was opened on: another thread, the column or another tab closes it)
  const [sheetFor, setSheetFor] = useState<number | null>(null);
  const sheetOpen = mode === "sheet" && sheetFor !== null && sheetFor === threadId;
  const panelLabel = panel ? (panel.kind === "unset" ? "No project" : panel.label) : "";
  // (a card opened from the sheet shows on the Decisions tab: the sheet goes; a thread opened from it closes it anyway)
  const fullCard = (n: number) => {
    setSheetFor(null);
    p.onFullCard(n);
  };
  const panelBody = (control?: ReactNode, onAgent?: () => void) =>
    panel && threadId ? (
      <ProjectPanel panel={panel} chat={chat} thread={thread} threadId={threadId} decisions={p.decisions} admin={p.admin} reload={reload} onThread={onThread} onFullCard={fullCard} control={control} team={p.team} chiefName={p.chiefName} onAgent={onAgent} />
    ) : null;

  // The panes in the order they're seen (keyed: a thread opened is put in its place beside General, which is only
  // hidden meanwhile, so it is never made again for it), then the project panel's column.
  const panes: Record<ReturnType<typeof columnsFor>[number], ReactNode[]> = {
    rail: [<Rail key="rail" {...p} handle={!p.mobile && <PaneHandle spec={spec} controls="chf-rail" />} />],
    view: [
      <GeneralPane key="general" {...p} onOpenThread={openThread} onSplit={split} shown={view.kind === "general" && (!p.mobile || pane === "main")} />,
      threadId ? (
        <ThreadPanel
          key="thread"
          {...p}
          detail={thread}
          onOpenThread={openThread}
          shown={!!thread && (!p.mobile || pane === "thread")}
          projectButton={mode === "sheet" ? <ProjectButton label={panelLabel} open={sheetOpen} onOpen={() => setSheetFor(threadId)} /> : null}
        />
      ) : null,
      view.kind === "empty" ? <EmptyView key="empty" /> : null,
    ],
    project:
      mode === "column" || mode === "strip"
        ? [
            <PanelColumn key="project" mode={mode} label={panelLabel} onCollapse={collapse}>
              {mode === "column" && <PaneHandle spec={panelSpec} controls="chf-pp" />}
              {panelBody(<CollapseButton onCollapse={collapse} />)}
            </PanelColumn>,
          ]
        : [],
  };

  return (
    <div className="chf-chat" data-pane-grid="" data-view={view.kind} data-pane={pane} data-panel={mode}>
      {columnsFor(mode).flatMap((c) => panes[c])}
      {mode === "sheet" && (
        <PanelSheet open={sheetOpen} onOpenChange={(o) => setSheetFor(o ? threadId : null)} label={panelLabel}>
          {sheetOpen && panelBody(undefined, () => setSheetFor(null))}
        </PanelSheet>
      )}
    </div>
  );
}

/** The view with nothing picked (NOTHING_PICKED "empty"): what to pick. */
function EmptyView() {
  return (
    <section className="chf-empty-view" aria-label="Nothing open">
      <MessagesSquare aria-hidden />
      <p>Open General or a thread from the list, or send a new request: it opens a thread of its own.</p>
    </section>
  );
}

// ─── The rail ───────────────────────────────────────────────────────────────

const GROUPS = [
  { key: "needs_you", label: "Needs you" },
  { key: "working", label: "Working" },
  { key: "waiting", label: "Waiting" },
  { key: "done", label: "Done" },
] as const;

function Rail({ chat, threadId, view, onThread, reload, mobile, onFullCard, handle, project, onProject }: ChatViewProps & { handle?: ReactNode }) {
  const [q, setQ] = useState("");
  const [doneOpen, setDoneOpen] = useState(true);
  const [matchesOpen, setMatchesOpen] = useState(true);
  const [showDone, toggleDone] = q.trim() ? [matchesOpen, setMatchesOpen] as const : [doneOpen, setDoneOpen] as const;
  const [found, setFound] = useState<{ q: string; list: ThreadSummary[] } | null>(null);

  // Searching: the threads on the rail at once, then the server's answer (closed ones of before too; a number alone,
  // "7", is asked too: T-7 may be one closed long ago).
  useEffect(() => {
    const words = q.trim();
    if (words.length < 2 && !/^\d$/.test(words)) return;
    let active = true;
    const t = setTimeout(async () => {
      const r = await call(`/api/chief/threads?q=${encodeURIComponent(words)}`, "GET");
      if (active && r.ok) setFound({ q: words, list: r.json.threads as ThreadSummary[] });
    }, 250);
    return () => {
      active = false;
      clearTimeout(t);
    };
  }, [q]);

  const local = useMemo(() => {
    // (a word may be its number, "T-13", "t13", "13", or in the title or the project's name or folder name; the server's
    // answer does the same, and the summary too)
    return q.trim() ? chat.threads.filter((t) => threadMatches({ id: t.id, title: t.title, project: t.project, projectLabel: t.projectTag?.label }, q)) : chat.threads;
  }, [q, chat.threads]);
  // (the project filter: its threads only; one without a project shows under All alone)
  const list = (found && found.q === q.trim() ? found.list : local).filter((t) => !project || t.project === project);
  const groups = GROUPS.map((g) => ({ ...g, items: list.filter((t) => railGroup(t.view) === g.key) }));
  const projectName = project ? (chat.starred?.find((x) => x.slug === project)?.label ?? project) : null;

  return (
    <nav className="chf-rail" id="chf-rail" aria-label="Threads">
      {handle}
      <div className="chf-rail-top">
        <RequestBox
          projects={chat.projects}
          filter={project}
          onOpened={(id) => {
            if (chat.chief.name) minimizeTerminal(chat.chief.name);
            reload();
            onThread(id);
          }}
        />
        <label className="chf-rail-search">
          <Search aria-hidden />
          <span className="sr-only">Search threads</span>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search threads or T-n" onKeyDown={(e) => e.key === "Escape" && setQ("")} />
          {q && (
            <button type="button" onClick={() => setQ("")} aria-label="Clear the search">
              <X />
            </button>
          )}
        </label>
      </div>
      <div className="chf-rail-scroll">
        <button
          type="button"
          className="chf-rail-item chf-rail-general"
          data-current={view.kind === "general" && !mobile ? "" : undefined}
          aria-current={view.kind === "general" && !mobile ? "true" : undefined}
          onClick={() => onThread(null)}
          aria-label={`${GENERAL.name}, the main chat: ${GENERAL.line}${chat.main.unread ? ", new since you looked" : ""}`}
        >
          <span className="chf-dot" data-on={chat.main.unread ? "" : undefined} />
          <span className="chf-rail-main">
            <span className="chf-rail-title">{GENERAL.name} <ChiefModel chief={chat.chief} /></span>
            <span className="chf-rail-line">{GENERAL.line}</span>
          </span>
          <Pin className="chf-rail-pin" aria-hidden />
        </button>
        <ProjectFilter starred={chat.starred} value={project} onChange={onProject} />
        {groups.map((g) =>
          g.items.length ? (
            <section key={g.key} aria-label={g.label} className="chf-rail-group" data-group={g.key}>
              <h2 className="chf-h chf-rail-h">
                {g.key === "done" ? (
                  <button type="button" className="chf-pin-toggle w-full" aria-expanded={showDone} onClick={() => toggleDone(!showDone)}>
                    {showDone ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
                    {g.label} · {g.items.length}
                  </button>
                ) : (
                  <>{g.label} · {g.items.length}</>
                )}
              </h2>
              {(g.key !== "done" || showDone) && g.items.map((t) => (
                <RailItem chief={chat.chief} key={t.id} t={t} now={chat.now} current={t.id === threadId && !mobile} onOpen={() => onThread(t.id)} />
              ))}
            </section>
          ) : null,
        )}
        {!list.length && (
          <p className="chf-rail-none">
            {q.trim()
              ? `No thread${projectName ? ` of ${projectName}` : ""} has those words in its title or project.`
              : projectName
                ? `No thread of ${projectName} open or closed lately. All projects shows the others.`
                : "No threads yet. The chief opens one for work that takes a while; you can too."}
          </p>
        )}
      </div>
      <TicketsBlock project={project} projectName={projectName} onOpenThread={(id) => onThread(id)} onFullCard={onFullCard} />
      <p className="chf-rail-foot">
        A thread closes itself {AUTO_CLOSE_MS / 60_000} min after its last outcome, when nothing is open in it.
        {chat.closedThisWeek > 0 && ` ${chat.closedThisWeek} closed this week.`}
      </p>
    </nav>
  );
}

/**
 * The viewer's starred projects above the threads (the same stars as the tickets block, `project_stars`), by name: a dot
 * when something is live on one (a thread working or needing you, in the needs-you colour then; a ticket in progress
 * whose holder still holds it), and its open threads. One picked shows only its threads here and its tickets below
 * (`?project=` in the address), and a new request is opened in it; "All projects" or a second click on it shows
 * everything again. General isn't filtered. Nothing starred (or an older server's answer): nothing drawn, unless the
 * address names a project.
 */
function ProjectFilter({ starred, value, onChange }: { starred: StarredProject[] | undefined; value: string | null; onChange: (slug: string | null) => void }) {
  const list = starred ?? [];
  if (!list.length && !value) return null;
  const known = !value || list.some((p) => p.slug === value);
  return (
    <section className="chf-pf" aria-labelledby="chf-pf-h">
      <h2 className="chf-h chf-rail-h" id="chf-pf-h">
        Starred projects
      </h2>
      <div className="chf-pf-list" role="group" aria-label="Show the threads and tickets of">
        <button type="button" className="chf-pf-item" aria-pressed={!value} onClick={() => onChange(null)}>
          <span className="chf-pf-name">All projects</span>
        </button>
        {list.map((p) => (
          <Tooltip key={p.slug}>
            <TooltipTrigger
              render={
                <button type="button" className="chf-pf-item" aria-pressed={value === p.slug} onClick={() => onChange(value === p.slug ? null : p.slug)}>
                  {liveOn(p) && <span className="chf-pf-dot" data-tone={p.needsYou ? "need" : "work"} aria-hidden />}
                  <span className="chf-pf-name">{p.label}</span>
                  <span className="chf-pf-n" aria-hidden>
                    {p.openThreads}
                  </span>
                  <span className="sr-only">, {starredWords(p)}</span>
                </button>
              }
            />
            <TooltipContent side="top">
              {p.label !== p.slug ? `${p.label} · ${p.slug}` : p.label}: {starredWords(p)}. {value === p.slug ? "Click to show every project again." : "Click to show only its threads and tickets."}
            </TooltipContent>
          </Tooltip>
        ))}
        {!known && value && (
          <button type="button" className="chf-pf-item" aria-pressed onClick={() => onChange(null)}>
            <span className="chf-pf-name">{plainLine(value, 60)}</span>
            <span className="chf-pf-n">not starred</span>
          </button>
        )}
      </div>
    </section>
  );
}

/**
 * A thread's row: the "new" dot, the title on one line, then its number ("T-13", as it's said aloud and as the chief
 * writes it; muted, figures of one width, so the numbers line up down the rail), its project's tag and where it stands;
 * the state pill at the right. Its name to a screen reader starts with the number (railLabel). A working thread's line,
 * what it is doing now (Muse's, or the latest staff line: doing-line.tsx), runs under the title across the row.
 */
function GoogleMark() {
  return (
    <svg aria-hidden className="size-3.5 shrink-0" viewBox="0 0 24 24">
      <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.76h3.56c2.08-1.92 3.28-4.74 3.28-8.09Z" />
      <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.56-2.76c-.98.66-2.23 1.05-3.72 1.05-2.86 0-5.29-1.93-6.16-4.53H2.16v2.84A11 11 0 0 0 12 23Z" />
      <path fill="#FBBC05" d="M5.84 14.1a6.6 6.6 0 0 1 0-4.2V7.06H2.16a11 11 0 0 0 0 9.88Z" />
      <path fill="#EA4335" d="M12 5.37c1.62 0 3.07.56 4.21 1.65l3.15-3.15A10.58 10.58 0 0 0 12 1a11 11 0 0 0-9.84 6.06L5.84 9.9C6.71 7.3 9.14 5.37 12 5.37Z" />
    </svg>
  );
}

function RailItem({ chief, t, now, current, onOpen }: { chief: Ready["chief"]; t: ThreadSummary; now: string; current: boolean; onOpen: () => void }) {
  const workers = t.view === "working" && t.liveWorkers > 0 ? t.activeWorkers ?? [] : [];
  const labels = workers.map(w => `Worker · ${w.model || "Model unknown"} · ${w.name} · ${w.state}`);
  return (
    <button
      type="button"
      className="chf-rail-item"
      data-current={current ? "" : undefined}
      data-group={railGroup(t.view)}
      data-closed={t.closedAt ? "" : undefined}
      data-doing={t.doing ? "" : undefined}
      onClick={onOpen}
      aria-current={current ? "true" : undefined}
      aria-label={`${railLabel({ id: t.id, title: t.title, view: t.view, badge: t.badge, projectLabel: t.projectTag?.label, line: t.line, unread: t.unread })}, ${chiefLabel(chief, !!t.closedAt)}${labels.length ? ", " + labels.join(", ") : ""}${t.doing ? `, ${doingWords(t.doing, now)}` : ""}`}
    >
      <span className="chf-dot" data-on={t.unread ? "" : undefined} />
      <span className="chf-rail-main">
        <span className="chf-rail-title">{t.title}</span>
        {t.doing && <DoingLine doing={t.doing} now={now} place="rail" />}
        <span className="chf-rail-sub">
          <span className="chf-rail-id">T-{t.id}</span>
          <ChiefModel chief={chief} closed={!!t.closedAt} />
          {workers.length > 0 && (
            <span className="inline-flex shrink-0 items-center gap-1 border-l pl-1.5">
              {workers.slice(0, 3).map((w, i) => <WorkerMark key={w.name} model={w.model} label={labels[i]} />)}
              {workers.length > 3 && <span title={labels.slice(3).join("\n")}>+{workers.length - 3}</span>}
            </span>
          )}
          {t.projectTag && <ProjectTag tag={t.projectTag} />}
          {t.openerLine ? (
            <span className="chf-rail-line inline-flex items-center gap-1" title={t.line}>
              <span className="truncate">opened by</span>
              {t.openerLine === "google" ? <GoogleMark /> : <UserRound aria-hidden className="size-3.5 shrink-0" />}
            </span>
          ) : t.line && <span className="chf-rail-line">{t.line}</span>}
        </span>
      </span>
      {railGroup(t.view) === "done" && isOutcomeKind(t.badge) ? (
        <OutcomePill outcome={t.badge} />
      ) : t.view === "working" && t.badge === "working" ? (
        <span className="chf-pill chf-pill-icon" data-tone="work" title="Working" role="img" aria-label="Working">
          <WorkingSpin />
        </span>
      ) : <ThreadPill view={t.view} text={t.badge} liveWorkers={t.liveWorkers} />}
    </button>
  );
}

// ─── General (the main chat) ────────────────────────────────────────────────

/**
 * General: the main chat, shown as a thread is (the owner's D-73), in the view beside the rail, with a thread's header:
 * its name, its line and who reads it, the voice note; none of a thread's own parts (its state, number, project,
 * ticket, who opened it, Close, where it stands, its decisions, staff and timeline): it is everyone's quick questions
 * and what belongs to no project, never closed. Its messages may be split into threads; the decisions waiting pinned at
 * its foot ("Needs you"), as before. Hidden, never remade, while a thread is open.
 */
function GeneralPane(p: ChatViewProps & { onOpenThread: (id: number) => void; onSplit: (m: MessageView) => void; shown: boolean }) {
  const { chat } = p;
  const s = useStream("main", "main", chat.main.messages, chat.main.hasMore);
  useSeen(null, s.messages.at(-1)?.id ?? null, p.shown);
  const waiting = (p.decisions ?? []).filter((d) => d.state === "open");
  const first = !chat.threads.length && !s.messages.length;

  return (
    <section className="chf-main" id="chf-main" aria-label={`${GENERAL.name}, the main chat`}>
      <header className="chf-thread-head">
        <Button size="sm" variant="ghost" className="chf-thread-back" onClick={p.onList}>
          <ArrowLeft /> Threads
        </Button>
        <div className="chf-thread-titles">
          <h2 className="chf-thread-title">{GENERAL.name} <ChiefModel chief={p.chat.chief} /></h2>
          <div className="chf-thread-meta">
            <span className="chf-muted">{GENERAL.line}. Everyone on this server and the chief read and write here.</span>
          </div>
        </div>
        {p.view.kind === "general" && p.headNote}
      </header>
      <MessageList
        stream="main"
        label={GENERAL.name}
        messages={s.messages}
        hasMore={s.hasMore}
        onOlder={s.loadOlder}
        chiefProblem={p.problem}
        onOpenThread={p.onOpenThread}
        onSplit={p.onSplit}
        empty={
          <div className="chf-empty">
            <Wisp size={44} title="" />
            <div>
              <p className="chf-empty-title">{first ? "Talk to the Chief of Staff here." : "Nothing said here yet."}</p>
              <p className="chf-section-note">
                Ask it anything quick, or about no project, in plain words; it answers here. For a piece of work, send a new request at the top of the list: it opens a thread of its own, where you follow it and answer what it needs.
              </p>
            </div>
          </div>
        }
      />
      {waiting.length > 0 && (
        <div className="chf-foot">
          <NeedsYou waiting={waiting} admin={p.admin} reload={p.reload} onFullCard={p.onFullCard} onAll={p.onAllDecisions} onOpenThread={p.onOpenThread} />
        </div>
      )}
    </section>
  );
}

/** "Needs you · N", pinned at General's foot: the decisions waiting, oldest first, Yes/No on the simple ones. */
function NeedsYou({ waiting, admin, reload, onFullCard, onAll, onOpenThread }: { waiting: DecisionView[]; admin: boolean; reload: () => void; onFullCard: (n: number) => void; onAll: () => void; onOpenThread: (id: number) => void }) {
  const { busy, answer } = useQuickAnswer(reload);
  const shown = waiting.slice(0, 3);
  return (
    <div className="chf-needs" role="region" aria-label="Decisions waiting for you">
      <div className="chf-needs-head">
        <span className="chf-pill" data-tone="need">
          Needs you · {waiting.length}
        </span>
        {!admin && <span className="chf-muted">only admins answer</span>}
      </div>
      <ul>
        {shown.map((d) => (
          <QuickDecision key={d.number} d={d} admin={admin} busy={busy} onAnswer={(x, o) => void answer(x, o)} onFullCard={onFullCard} onOpenThread={onOpenThread} />
        ))}
      </ul>
      {waiting.length > shown.length && (
        <button type="button" className="chf-link chf-muted chf-needs-more" onClick={onAll}>
          +{waiting.length - shown.length} more · Open all
        </button>
      )}
    </div>
  );
}

// ─── A thread ───────────────────────────────────────────────────────────────

function ThreadPanel(p: ChatViewProps & { detail: ThreadDetail | null; onOpenThread: (id: number) => void; shown: boolean; projectButton?: ReactNode }) {
  const { detail: t, threadId } = p;
  const s = useStream(`t${threadId}`, String(threadId), t?.messages ?? [], t?.hasMore ?? false);
  useSeen(threadId, s.messages.at(-1)?.id ?? null, p.shown && !!t);
  // (its scrolling part: what it says first, then its messages)
  const keep = useScrollKeeper(":scope > :not(.chf-stream), .chf-stream > *");

  if (!t) {
    return (
      <section className="chf-thread" aria-label="Thread">
        <header className="chf-pane-head">
          <Button size="sm" variant="ghost" className="chf-thread-back" onClick={p.onList}>
            <ArrowLeft /> Threads
          </Button>
        </header>
        <p className="chf-loading">{p.chat.thread === null && p.chat.threads.every((x) => x.id !== threadId) ? "Reading the thread… (if it stays, it may not exist)" : "Reading the thread…"}</p>
      </section>
    );
  }

  const close = async (action: "close" | "reopen") => {
    if (action === "close") {
      const open = t.openDecisions || t.liveWorkers;
      const ok = await confirmDialog(
        open
          ? `T-${t.id} still has ${[t.openDecisions && `${t.openDecisions} decision${t.openDecisions === 1 ? "" : "s"} open`, t.liveWorkers && `${t.liveWorkers} staff at work`].filter(Boolean).join(" and ")}. Close it anyway? They stay as they are; the chief sees it closed.`
          : `Close T-${t.id} "${t.title}"? Anyone writing in it opens it again.`,
        { title: "Close the thread?", confirmLabel: "Close thread" },
      );
      if (!ok) return;
    }
    const r = await call(`/api/chief/threads/${t.id}`, "PATCH", { action });
    if (!r.ok) toast.error(errorOf(r));
    else toast.success(action === "close" ? `T-${t.id} closed.` : `T-${t.id} open again.`);
    p.reload();
  };

  const decisionsOpen = t.decisions.filter((d) => d.state === "open" || d.state === "snoozed");
  const atWork = t.workers.filter((w) => w.state === "running" || w.state === "waiting");
  // (its own lines the timeline says, "Staff … finished", "The chief marked it done", are its rows: the chat is what was said)
  const told = t.timeline ? linesInTimeline(t.timeline) : null;
  const said = told ? s.messages.filter((m) => !(m.author === "system" && m.kind === "event" && told(m))) : s.messages;

  return (
    <section className="chf-thread" id="chf-thread" aria-label={`Thread T-${t.id}`}>
      <header className="chf-thread-head">
        <Button size="sm" variant="ghost" className="chf-thread-back" onClick={p.onList}>
          <ArrowLeft /> Threads
        </Button>
        <div className="chf-thread-titles">
          <h2 className="chf-thread-title">{t.title}</h2>
          <div className="chf-thread-meta">
            <ThreadPill view={t.view} liveWorkers={t.liveWorkers} />
            <ChiefModel chief={p.chat.chief} closed={!!t.closedAt} />
            {p.admin && <ThreadTokens key={t.id} id={t.id} />}
            <span className="chf-mono">T-{t.id}</span>
            {t.projectTag && t.project && t.projectTag.known && (
              <Link className="chf-ptag chf-ptag-link" data-known="" href={`/projects/${encodeURIComponent(t.project)}`}>
                {t.projectTag.label}
              </Link>
            )}
            {t.projectTag && !t.projectTag.known && <span className="chf-ptag">{t.projectTag.label}</span>}
            {t.ticket ? (
              t.project && t.projectTag?.known ? (
                <Link className="chf-link chf-muted" href={`/projects/${encodeURIComponent(t.project)}/tasks?task=${t.ticket}`}>
                  #{t.ticket}
                </Link>
              ) : (
                <span className="chf-muted">#{t.ticket}</span>
              )
            ) : null}
            <span className="chf-muted" title={formatDateTime(t.createdAt)}>
              opened by {t.createdBy ?? "someone"}, {agoText(t.createdAt)}
            </span>
          </div>
        </div>
        {p.projectButton}
        {p.admin && (
          <Button size="sm" variant="outline" className="chf-thread-close" onClick={() => void close(t.closedAt ? "reopen" : "close")}>
            {t.closedAt ? "Reopen" : "Close thread"}
          </Button>
        )}
        {p.view.kind === "thread" && p.headNote}
      </header>

      <div className="chf-thread-pins" key={t.id}>
        <Stands t={t} atWork={atWork} now={p.chat.now} who={p.chat.me.name} team={p.team} chiefName={p.chiefName ?? null} />
        {decisionsOpen.length > 0 && (
          <details className="chf-thread-decisions" open key={decisionsOpen.map((d) => d.number).join(",")}>
            <summary className="chf-pin-toggle chf-h">
              <ChevronRight aria-hidden />
              {decisionsOpen.length === 1 ? "Decision" : "Decisions"} · {decisionsOpen.length}
            </summary>
            <div className="chf-decision-list">
              {decisionsOpen.map((d) => (
                <ThreadDecision key={d.number} d={d} admin={p.admin} problem={p.problem} reload={p.reload} onFullCard={p.onFullCard} />
              ))}
            </div>
          </details>
        )}
        <Timeline t={t} who={p.chat.me.name} now={p.chat.now} problem={p.problem} onFullCard={p.onFullCard} />
      </div>

      <div ref={keep} className="chf-thread-scroll">
        <h3 className="chf-h chf-thread-in">In this thread</h3>
        <MessageList
          stream={`t${t.id}`}
          label={`Thread T-${t.id}`}
          messages={said}
          hasMore={s.hasMore}
          onOlder={s.loadOlder}
          chiefProblem={p.problem}
          onOpenThread={p.onOpenThread}
          empty={<p className="chf-muted chf-stream-none">Nothing said in it yet.</p>}
        />
      </div>
    </section>
  );
}

/** When it closes, or how it closed. */
function CloseLine({ t }: { t: ThreadDetail }) {
  if (t.closedAt)
    return (
      <p className="chf-muted chf-close-line">
        Closed {t.closedHow === "auto" ? "by itself" : `by ${t.closedBy ?? (t.closedHow === "chief" ? "the chief" : "an admin")}`} at {formatDateTime(t.closedAt)}. Writing in it opens it again.
      </p>
    );
  if (t.autoCloseAt) return <p className="chf-muted chf-close-line">Nothing is open in it: it closes by itself at {clock(t.autoCloseAt)} unless something happens.</p>;
  return null;
}

/**
 * "Where it stands" and "Staff at work", pinned under the thread's header (alongside decisions and the timeline). Open unless this
 * browser folded it (`admin.chief.stands.<name>`, one choice for every thread); folded, one line: the heading and its
 * age, a dot "updated" when the chief changed it since this person last had it open or in sight (the seen text per thread,
 * `admin.chief.stands.seen.<name>`), and the staff at work with their state marks. Its height is capped (a third of the
 * column, less on a short window), the part inside scrolls.
 */
function Stands({ t, atWork, now, who, team, chiefName }: { t: ThreadDetail; atWork: WorkerView[]; now: string; who: string; team: TeamView | null | undefined; chiefName: string | null }) {
  // (the page draws the chat only in the browser, once its data came: no server render to match)
  const [open, setOpen] = useState(() => typeof window === "undefined" || standsOpen(localStorage.getItem(standsKey(who))));
  const [seen, setSeen] = useState(() => (typeof window === "undefined" ? {} : parseSeen(localStorage.getItem(standsSeenKey(who)))));
  const at = t.summaryAt;
  const seenAt = seen[seenKeyOf(t.id)];
  // shown open, or first met: what it says now is what this person has seen (written here, read into `seen` when it is
  // folded or the thread changes, so the dot never lights for a text that was in sight)
  useEffect(() => {
    if (!at) return;
    const stored = parseSeen(localStorage.getItem(standsSeenKey(who)));
    if (stored[seenKeyOf(t.id)] && !open) return;
    if (stored[seenKeyOf(t.id)] === at) return;
    localStorage.setItem(standsSeenKey(who), JSON.stringify(withSeen(stored, t.id, at)));
  }, [open, at, t.id, who]);
  const toggle = () =>
    setOpen((v) => {
      localStorage.setItem(standsKey(who), v ? "0" : "1");
      if (v) setSeen(parseSeen(localStorage.getItem(standsSeenKey(who))));
      return !v;
    });
  const updated = standsUpdated(!open, at, seenAt);
  const showDoing = !!t.doing && t.view === "working";
  const age = t.summaryAt ? ` · ${agoText(t.summaryAt)}` : "";
  return (
    <div className="chf-pin" data-open={open ? "" : undefined} role="region" aria-label="Where it stands and the staff at work">
      <div className="chf-pin-bar">
        <button type="button" className="chf-pin-toggle" aria-expanded={open} aria-controls="chf-pin-body" onClick={toggle}>
          {open ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
          <span className="chf-h">Where it stands{age}</span>
          {updated && (
            <span className="chf-pin-dot" role="img" aria-label="updated since you last looked" title="Updated since you last looked" />
          )}
        </button>
        {!open && showDoing && (
          <span className="chf-pin-doing">
            <DoingLine doing={t.doing!} now={now} place="rail" />
          </span>
        )}
      </div>
      {open && (
        <div className="chf-pin-body" id="chf-pin-body">
          <section className="chf-stands" aria-label="Where it stands" tabIndex={0}>
            {t.summary ? <LightText text={t.summary} /> : <p className="chf-muted">The chief hasn&apos;t said yet.</p>}
            <CloseLine t={t} />
          </section>
          {showDoing && (
            <p className="chf-doing-now shrink-0">
              <DoingLine doing={t.doing!} now={now} place="thread" />
            </p>
          )}
          {atWork.length > 0 && (
            <section className="chf-pin-staffs" aria-label="Staff at work">
              <h3 className="chf-h">Staff at work · {atWork.length}</h3>
              <ul className="chf-workers">
                {atWork.map((w) => (
                  <WorkerRow key={w.name} w={w} now={now} member={memberOf(team?.members, t.id, w.name)} chiefName={chiefName} />
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </div>
  );
}

function WorkerRow({ w, now, member, chiefName }: { w: WorkerView; now: string; member: TeamMember | null; chiefName: string | null }) {
  const live = w.state === "running" || w.state === "waiting";
  const quietMin = Math.round((new Date(now).getTime() - new Date(w.updatedAt).getTime()) / 60_000);
  const target = agentTarget(chiefName, w.agentId, member);
  const model = member?.model ?? w.model ?? null;
  // (the agent's own line, what it really does now; a report alone has none)
  const doing = member?.doing ? plainLine(member.doing, 200) : null;
  return (
    <li className="chf-worker">
      <StaffState state={w.state} />
      {target ? (
        <Tooltip>
          <TooltipTrigger render={<button type="button" className="chf-worker-name chf-link chf-worker-agent" onClick={() => openAgentTeam(target)} aria-label={`${w.name}: open its agent in the Agents overlay`} />}>
            <span className="truncate">{w.name}</span>
            <Orbit aria-hidden />
          </TooltipTrigger>
          <TooltipContent side="top">Open this agent in the Agents overlay</TooltipContent>
        </Tooltip>
      ) : (
        <span className="chf-worker-name">{w.name}</span>
      )}
      <Tooltip>
        <TooltipTrigger render={<span className="chf-muted chf-worker-time" />}>
          {live ? `for ${elapsed(w.startedAt, new Date(now))}` : `took ${elapsed(w.startedAt, new Date(w.updatedAt))}`}
          {live && quietMin >= 20 ? ` · no word for ${elapsed(w.updatedAt, new Date(now))}` : ""}
        </TooltipTrigger>
        <TooltipContent side="top">{`Started ${formatDateTime(w.startedAt)}; last word ${formatDateTime(w.updatedAt)}`}</TooltipContent>
      </Tooltip>
      {w.note && <span className="chf-worker-note">{w.note}</span>}
      {(model || doing) && (
        <span className="chf-worker-note chf-worker-agentline">
          {model && <span className="chf-worker-model">{plainLine(model, 40)}</span>}
          {doing && <span>{doing}</span>}
        </span>
      )}
    </li>
  );
}

// ─── A thread's timeline ────────────────────────────────────────────────────

/**
 * What happened in a thread, oldest first (timeline-core.ts, built by the server from what it records): a small mark in
 * the pills' tones, a short sentence, how long ago (the date and time in the shared tooltip, and to a screen reader).
 * In place of the panel's old Staff (ended), Outcomes and "From the main chat": the staffers ended, each decision asked,
 * answered (the option and who, with where the answer is with the chief while it's being carried out) and its outcomes
 * (kind, text, ref), the main-chat message it came from. The latest 6 while folded, "Show all N", the choice kept per
 * person in this browser (`admin.chief.timeline.<name>`, as the other folds). A decision's row opens its card.
 */
function Timeline({ t, who, now, problem, onFullCard }: { t: ThreadDetail; who: string; now: string; problem: string | null; onFullCard: (n: number) => void }) {
  const key = `admin.chief.timeline.${who}`;
  // (the page draws the chat only in the browser, once its data came: no server render to match)
  const [all, setAll] = useState(() => typeof window !== "undefined" && localStorage.getItem(key) === "all");
  const [expanded, setExpanded] = useState(true);
  const items = t.timeline ?? [];
  if (!items.length) return null;
  const { items: shown, hidden } = foldTimeline(items, all);
  const toggle = () =>
    setAll((v) => {
      localStorage.setItem(key, v ? "latest" : "all");
      return !v;
    });
  return (
    <section className="chf-tl" aria-labelledby="chf-tl-h">
      <div className="chf-tl-head">
        <h3 className="chf-h" id="chf-tl-h">
          <button type="button" className="chf-pin-toggle" aria-expanded={expanded} aria-controls="chf-tl-list" onClick={() => setExpanded(!expanded)}>
            {expanded ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
            What happened · {items.length}
          </button>
        </h3>
        {expanded && items.length > TIMELINE_SHOWN && (
          <button type="button" className="chf-tl-fold" aria-expanded={all} aria-controls="chf-tl-list" onClick={toggle}>
            {all ? `Show the latest ${TIMELINE_SHOWN}` : `Show all ${items.length}`}
          </button>
        )}
      </div>
      <ol className="chf-tl-list" id="chf-tl-list" hidden={!expanded}>
        {hidden > 0 && (
          <li className="chf-tl-hidden" aria-hidden>
            {hidden} earlier
          </li>
        )}
        {shown.map((it) => (
          <TimelineRow key={it.key} it={it} now={now} d={it.decision ? t.decisions.find((x) => x.number === it.decision) : undefined} problem={problem} onFullCard={onFullCard} />
        ))}
      </ol>
    </section>
  );
}

function TimelineRow({ it, now, d, problem, onFullCard }: { it: TimelineItem; now: string; d: DecisionView | undefined; problem: string | null; onFullCard: (n: number) => void }) {
  // (an answer the chief is carrying out: where it is with the chief, as the old Outcomes said)
  const delivery = it.kind === "answered" && d?.state === "answered" && d.answer?.at === it.at;
  return (
    <li className="chf-tl-row" data-kind={it.kind}>
      <span className="chf-tl-mark" data-tone={it.tone} aria-hidden />
      <span className="chf-tl-main">
        {it.decision ? (
          <Tooltip>
            <TooltipTrigger render={<button type="button" className="chf-tl-text chf-tl-btn" onClick={() => onFullCard(it.decision!)} />}>{it.text}</TooltipTrigger>
            <TooltipContent side="top">{d ? `D-${d.number}: ${plainLine(d.title, 160)}. Open its card.` : `Open D-${it.decision}'s card.`}</TooltipContent>
          </Tooltip>
        ) : (
          <span className="chf-tl-text">{it.text}</span>
        )}
        {it.until && <span className="chf-tl-until"> until {clock(it.until)}</span>}
        {(it.detail || it.ref) && (
          <span className="chf-tl-detail">
            {it.detail}
            {it.detail && it.ref ? " · " : null}
            {it.ref && <span className="chf-mono chf-tl-ref">{it.ref}</span>}
          </span>
        )}
        {delivery && d && (
          <span className="chf-tl-pill">
            <DeliveryPill d={d} chiefProblem={problem} />
          </span>
        )}
      </span>
      <Tooltip>
        <TooltipTrigger render={<time className="chf-tl-at" dateTime={it.at} />}>
          <span aria-hidden>{compactAge(it.at, now)}</span>
          <span className="sr-only">
            {agoText(it.at, Date.parse(now))}, {formatDateTime(it.at)}
          </span>
        </TooltipTrigger>
        <TooltipContent side="left">{formatDateTime(it.at)}</TooltipContent>
      </Tooltip>
    </li>
  );
}

/** A thread's decision, compact: answered here (an admin; the one-by-one kinds after a confirm), or its full card. */
function ThreadDecision({ d, admin, problem, reload, onFullCard }: { d: DecisionView; admin: boolean; problem: string | null; reload: () => void; onFullCard: (n: number) => void }) {
  const [busy, setBusy] = useState(false);
  const yesNo = isYesNo(d.options);
  const options = optionsOf(d.options);
  const act = async (item: Parameters<typeof postAnswers>[1][number], done: string) => {
    setBusy(true);
    try {
      const sent = await postAnswers("card", [item]);
      const r = sent?.results[0];
      if (r && !r.ok) toast.error(r.message ?? "Not recorded.");
      else if (r) toast.success(`${done}${sent?.waitsFor ? "; it waits for the chief" : ", and the chief is told"}.`);
    } finally {
      setBusy(false);
      reload();
    }
  };
  const answer = async (option: string) => {
    if (d.oneByOne && !(await confirmDialog(`${option} to D-${d.number}: "${d.title}"?`, { title: `Answer this ${d.kindLabel}?`, confirmLabel: option }))) return;
    await act({ number: d.number, act: "answer", option }, `D-${d.number}: ${option}. Recorded`);
  };
  const ask = async () => {
    const q = await promptDialog(`Your question on D-${d.number} (the decision stays open)`, "", { title: "Ask the chief", confirmLabel: "Send the question", placeholder: "Why now? What would a No cost?" });
    if (q?.trim()) await act({ number: d.number, act: "ask", comment: q.trim() }, `Your question on D-${d.number} is recorded`);
  };
  return (
    <section className="chf-tdec" aria-label={`Decision D-${d.number}`}>
      <div className="chf-tdec-top">
        <span className="chf-mono">D-{d.number}</span>
        <KindChip kind={d.kind} label={d.kindLabel} oneByOne={d.oneByOne} />
        <span className="chf-muted">asked {agoText(d.askedAt)}</span>
        {d.state === "snoozed" && d.snoozedUntil && <span className="chf-muted">· put off until {clock(d.snoozedUntil)}</span>}
      </div>
      <p className="chf-tdec-title">{d.title}</p>
      {d.context && <p className="chf-tdec-context">{plainLine(d.context, 260)}</p>}
      {admin ? (
        <div className="chf-actions">
          {options.map((o, i) => (
            <Button key={o} size="sm" variant={yesNo && i === 0 ? "default" : "outline"} disabled={busy} onClick={() => void answer(o)}>
              {yesNo && i === 0 ? `Yes, ${YES_VERB[d.kind]}` : o}
            </Button>
          ))}
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void ask()}>
            Ask
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act({ number: d.number, act: "later", later: "1h" }, `D-${d.number} put off an hour`)}>
            Later
          </Button>
          <Button size="sm" variant="ghost" onClick={() => onFullCard(d.number)}>
            Full card
          </Button>
        </div>
      ) : (
        <p className="chf-readonly">
          Only this server&apos;s admins answer decisions.{" "}
          <button type="button" className="chf-link" onClick={() => onFullCard(d.number)}>
            Its full card
          </button>
        </p>
      )}
      {problem && <p className="chf-muted chf-tdec-note">An answer is kept and waits for the chief.</p>}
    </section>
  );
}
