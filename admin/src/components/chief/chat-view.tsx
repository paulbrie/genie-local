"use client";

import { ArrowLeft, Plus, Search, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { Wisp } from "@/components/brand/wisp";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { DecisionView } from "@/lib/chief/api";
import type { ChatData, MessageView, ThreadDetail, ThreadSummary, WorkerView } from "@/lib/chief/chat-api";
import { AUTO_CLOSE_MS, CHAT_LIMITS, elapsed, railGroup, railLabel, threadMatches, type ProjectChoice, type WorkerState } from "@/lib/chief/chat-core";
import { isYesNo, optionsOf, YES_VERB } from "@/lib/chief/core";
import { plainLine } from "@/lib/chief/light-text";
import { compactAge, liveOn, starredWords, type StarredProject } from "@/lib/chief/tickets-core";
import { columnsOf, SIDE_MAIN, sideColumn, type ChiefLayout } from "@/lib/chief/layout-core";
import { foldTimeline, linesInTimeline, TIMELINE_SHOWN, type TimelineItem } from "@/lib/chief/timeline-core";
import { confirmDialog, promptDialog } from "@/lib/ask";
import { formatDateTime } from "@/lib/format";
import { CHIEF_RECOUNT_EVENT } from "@/lib/use-nav-badges";

import { postAnswers } from "./answers-client";
import { call, errorOf } from "./chat-client";
import { MessageList, ProjectTag, ThreadPill } from "./chat-parts";
import { TicketsBlock } from "./chief-extras";
import { agoText, clock, DeliveryPill, KindChip } from "./decision-card";
import { LightText } from "./light-text";
import { MAIN_MIN, PaneHandle, type PaneSpec } from "./pane-resize";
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
  onThread: (id: number | null) => void;
  /** read both again now */
  reload: () => void;
  onFullCard: (n: number) => void;
  onAllDecisions: () => void;
  /** the rail's project filter (a folder name, `?project=`), or null for all */
  project: string | null;
  onProject: (slug: string | null) => void;
  /** a note in the open thread's header (voice-follow.tsx: "Shown by Claude · voice"), or nothing */
  headNote?: ReactNode;
  /** where the thread open goes on a wide screen (layout-core.ts): at the right, or in the middle beside the rail */
  layout: ChiefLayout;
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

/** A pane's width on screen now (0 when it isn't shown). */
const widthOf = (g: HTMLElement, sel: string) => (g.querySelector(sel) as HTMLElement | null)?.getBoundingClientRect().width ?? 0;

/**
 * The side column's width now: the thread's at the right, or the main chat's when the thread is in the middle (the
 * grid's `data-layout`, read when asked, so a handle made before a switch measures the layout of now); 0 when the
 * main chat and a thread aren't both shown (below xl a thread takes the main chat's place).
 */
function sideWidth(g: HTMLElement): number {
  const main = widthOf(g, ".chf-main");
  const thread = widthOf(g, ".chf-thread");
  if (!main || !thread) return 0;
  return g.dataset.layout === "thread-middle" ? main : thread;
}

/**
 * The rail, the thread beside the main chat and the main chat beside a thread in the middle, resizable on a desktop
 * (pane-resize.tsx), remembered per person. The middle column, whichever it is, keeps MAIN_MIN.
 */
function paneSpecs(who: string): { rail: PaneSpec; thread: PaneSpec; side: PaneSpec } {
  return {
    rail: {
      cssVar: "--chf-rail-w",
      storageKey: `admin.chief.rail.${who}`,
      min: 220,
      // (the side column keeps its width; below xl a thread takes the main chat's place)
      max: (g) => Math.min(520, g.getBoundingClientRect().width - MAIN_MIN - sideWidth(g)),
      edge: "right",
      label: "Resize the threads' list",
    },
    thread: {
      cssVar: "--chf-thread-w",
      storageKey: `admin.chief.thread.${who}`,
      min: 360,
      max: (g) => Math.min(960, g.getBoundingClientRect().width - widthOf(g, ".chf-rail") - MAIN_MIN),
      edge: "left",
      label: "Resize the thread",
    },
    side: {
      cssVar: "--chf-side-w",
      storageKey: `admin.chief.side.${who}`,
      min: SIDE_MAIN.min,
      max: (g) => Math.min(SIDE_MAIN.max, g.getBoundingClientRect().width - widthOf(g, ".chf-rail") - MAIN_MIN),
      edge: "left",
      label: "Resize the main chat",
    },
  };
}

/**
 * The Chief of Staff page's chat: the thread rail (search, New thread, the main chat, the threads grouped Needs you /
 * Working / Done with a dot for what changed since this person looked), the main chat (paged, pointer cards into
 * threads, "Needs you" pinned above the box), and the thread open (where it stands, its decisions, staff, outcomes,
 * its own messages and box). Three panes from 1280 px: rail, main chat, thread; or, "Thread in the middle", rail,
 * thread, main chat (layout-core.ts); two below (the thread in the main chat's place), one on a phone (its Chat and
 * Threads tabs). The panes are in the page in the order they're seen, so Tab and a screen reader follow the eye: the
 * switch moves one pane (React moves its element, nothing is made again) and each pane keeps its scroll
 * (scroll-keep.ts); opening or closing a thread only adds or takes away its pane, so the main chat is never moved.
 * Anyone signed in writes; only admins answer decisions and close threads (the routes check it too). A message is
 * kept; the chief is told by a fixed line in its terminal, never the words.
 */
export function ChatView(p: ChatViewProps) {
  const { chat, threadId } = p;
  const thread = chat.thread && chat.thread.id === threadId ? chat.thread : null;
  const pane = p.mobile ? (threadId ? "thread" : p.phonePane === "threads" ? "rail" : "main") : undefined;
  const specs = useMemo(() => paneSpecs(chat.me.name), [chat.me.name]);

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

  // The panes in the order they're seen (keyed: a switch of layout moves one rather than making it again; a thread
  // opened is put in its place, so the main chat never moves for it). The side column has the handle on its left edge.
  const side = sideColumn(p.layout, !!threadId);
  const panes = {
    rail: <Rail key="rail" {...p} handle={!p.mobile && <PaneHandle spec={specs.rail} controls="chf-rail" />} />,
    main: (
      <MainChat
        key="main"
        {...p}
        onOpenThread={openThread}
        onSplit={split}
        shown={!p.mobile || pane === "main"}
        handle={!p.mobile && side === "main" ? <PaneHandle spec={specs.side} controls="chf-main" /> : null}
      />
    ),
    thread: threadId ? (
      <ThreadPanel
        key="thread"
        {...p}
        detail={thread}
        onOpenThread={openThread}
        shown={!!thread}
        handle={!p.mobile && side === "thread" && <PaneHandle key={`t${threadId}`} spec={specs.thread} controls="chf-thread" />}
      />
    ) : null,
  };

  return (
    <div className="chf-chat" data-pane-grid="" data-thread={threadId ? "" : undefined} data-pane={pane} data-layout={p.layout}>
      {columnsOf(p.layout, !!threadId).map((c) => panes[c])}
    </div>
  );
}

// ─── The rail ───────────────────────────────────────────────────────────────

const GROUPS = [
  { key: "needs_you", label: "Needs you" },
  { key: "working", label: "Working" },
  { key: "done", label: "Done" },
] as const;

function Rail({ chat, threadId, onThread, reload, mobile, onFullCard, handle, project, onProject }: ChatViewProps & { handle?: ReactNode }) {
  const [q, setQ] = useState("");
  const [found, setFound] = useState<{ q: string; list: ThreadSummary[] } | null>(null);
  const [making, setMaking] = useState(false);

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
        <Button size="sm" variant={making ? "secondary" : "outline"} onClick={() => setMaking((v) => !v)} aria-expanded={making}>
          <Plus /> New thread
        </Button>
      </div>
      {making && (
        <NewThread
          projects={chat.projects}
          onDone={(id) => {
            setMaking(false);
            reload();
            if (id) onThread(id);
          }}
        />
      )}
      <div className="chf-rail-scroll">
        <button type="button" className="chf-rail-item" data-current={!threadId && !mobile ? "" : undefined} onClick={() => onThread(null)}>
          <span className="chf-dot" data-on={chat.main.unread ? "" : undefined} aria-label={chat.main.unread ? "new since you looked" : undefined} />
          <span className="chf-rail-main">
            <span className="chf-rail-title">Main chat</span>
            <span className="chf-rail-line">Everyone on this server, and the chief</span>
          </span>
        </button>
        <ProjectFilter starred={chat.starred} value={project} onChange={onProject} />
        {groups.map((g) =>
          g.items.length ? (
            <section key={g.key} aria-label={g.label}>
              <h2 className="chf-h chf-rail-h">
                {g.label} · {g.items.length}
              </h2>
              {g.items.map((t) => (
                <RailItem key={t.id} t={t} current={t.id === threadId} onOpen={() => onThread(t.id)} />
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
 * (`?project=` in the address); "All projects" or a second click on it shows everything again. The main chat isn't
 * filtered. Nothing starred (or an older server's answer): nothing drawn, unless the address names a project.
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
 * the state pill at the right. Its name to a screen reader starts with the number (railLabel).
 */
function RailItem({ t, current, onOpen }: { t: ThreadSummary; current: boolean; onOpen: () => void }) {
  return (
    <button
      type="button"
      className="chf-rail-item"
      data-current={current ? "" : undefined}
      data-closed={t.closedAt ? "" : undefined}
      onClick={onOpen}
      aria-current={current ? "true" : undefined}
      aria-label={railLabel({ id: t.id, title: t.title, view: t.view, badge: t.badge, projectLabel: t.projectTag?.label, line: t.line, unread: t.unread })}
    >
      <span className="chf-dot" data-on={t.unread ? "" : undefined} />
      <span className="chf-rail-main">
        <span className="chf-rail-title">{t.title}</span>
        <span className="chf-rail-sub">
          <span className="chf-rail-id">T-{t.id}</span>
          {t.projectTag && <ProjectTag tag={t.projectTag} />}
          {t.line && <span className="chf-rail-line">{t.line}</span>}
        </span>
      </span>
      <ThreadPill view={t.view} text={t.badge} liveWorkers={t.liveWorkers} />
    </button>
  );
}

function NewThread({ onDone, projects }: { onDone: (id: number | null) => void; projects: ProjectChoice[] }) {
  const [title, setTitle] = useState("");
  const [project, setProject] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const make = async () => {
    setBusy(true);
    try {
      const r = await call("/api/chief/threads", "POST", { title: title.trim(), body: body.trim(), project: project || null });
      if (!r.ok) {
        toast.error(errorOf(r));
        return;
      }
      const t = r.json.thread as ThreadSummary;
      toast.success(`Thread T-${t.id} opened; the chief is told.`);
      onDone(t.id);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="chf-new"
      onSubmit={(e) => {
        e.preventDefault();
        void make();
      }}
    >
      <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Its title: what it's about" maxLength={CHAT_LIMITS.titleMax} autoFocus aria-label="The thread's title" />
      <Textarea rows={3} value={body} onChange={(e) => setBody(e.target.value)} placeholder="The first message: what you'd like done" maxLength={CHAT_LIMITS.body} aria-label="The first message" />
      {projects.length > 0 && (
        <select className="chf-new-project" value={project} onChange={(e) => setProject(e.target.value)} aria-label="Its project (optional)">
          <option value="">No project</option>
          {projects.map((p) => (
            <option key={p.slug} value={p.slug}>
              {p.name || p.slug}
            </option>
          ))}
        </select>
      )}
      <div className="chf-new-row">
        <Button size="sm" type="submit" disabled={busy || title.trim().length < CHAT_LIMITS.titleMin || !body.trim()}>
          Open the thread
        </Button>
        <Button size="sm" type="button" variant="ghost" onClick={() => onDone(null)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

// ─── The main chat ──────────────────────────────────────────────────────────

function MainChat(p: ChatViewProps & { onOpenThread: (id: number) => void; onSplit: (m: MessageView) => void; shown: boolean; handle?: ReactNode }) {
  const { chat } = p;
  const s = useStream("main", "main", chat.main.messages, chat.main.hasMore);
  useSeen(null, s.messages.at(-1)?.id ?? null, p.shown && !p.threadId);
  const waiting = (p.decisions ?? []).filter((d) => d.state === "open");
  const first = !chat.threads.length && !s.messages.length;

  return (
    <section className="chf-main" id="chf-main" aria-label="Main chat">
      {p.handle}
      <header className="chf-pane-head">
        <h2 className="chf-pane-title">Main chat</h2>
        <span className="chf-pane-note">Everyone on this server reads and writes here. Each message shows who wrote it.</span>
      </header>
      <MessageList
        stream="main"
        label="Main chat"
        messages={s.messages}
        hasMore={s.hasMore}
        onOlder={s.loadOlder}
        chiefProblem={p.problem}
        onOpenThread={p.onOpenThread}
        onSplit={p.onSplit}
        moved={p.layout}
        empty={
          <div className="chf-empty">
            <Wisp size={44} title="" />
            <div>
              <p className="chf-empty-title">{first ? "Talk to the Chief of Staff here." : "Nothing said here yet."}</p>
              <p className="chf-section-note">
                Ask it for anything in plain words; it answers here, and opens a thread for work that takes a while, where you follow it and answer what it needs.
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

/** "Needs you · N", pinned above the main chat's box: the decisions waiting, oldest first, Yes/No on the simple ones. */
function NeedsYou({ waiting, admin, reload, onFullCard, onAll, onOpenThread }: { waiting: DecisionView[]; admin: boolean; reload: () => void; onFullCard: (n: number) => void; onAll: () => void; onOpenThread: (id: number) => void }) {
  const [busy, setBusy] = useState(false);
  const shown = waiting.slice(0, 3);
  const answer = async (d: DecisionView, option: string) => {
    setBusy(true);
    try {
      const sent = await postAnswers("card", [{ number: d.number, act: "answer", option }]);
      const r = sent?.results[0];
      if (r && !r.ok) toast.error(r.message ?? "Not recorded.");
      else if (r) toast.success(`D-${d.number}: ${option}. Recorded${sent?.waitsFor ? "; it waits for the chief" : ", and the chief is told"}.`);
    } finally {
      setBusy(false);
      reload();
    }
  };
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
          <li key={d.number} className="chf-needs-row">
            <button type="button" className="chf-needs-title" onClick={() => onFullCard(d.number)} title="Open its card">
              <span className="chf-mono">D-{d.number}</span> {d.title}
            </button>
            {d.threadId && (
              <button type="button" className="chf-link chf-muted chf-needs-thread" onClick={() => onOpenThread(d.threadId!)}>
                T-{d.threadId}
              </button>
            )}
            {admin && isYesNo(d.options) && !d.oneByOne ? (
              <span className="chf-needs-quick">
                <Button size="xs" disabled={busy} onClick={() => void answer(d, "Yes")} aria-label={`Yes to D-${d.number}`}>
                  Yes
                </Button>
                <Button size="xs" variant="outline" disabled={busy} onClick={() => void answer(d, "No")} aria-label={`No to D-${d.number}`}>
                  No
                </Button>
              </span>
            ) : (
              <Button size="xs" variant="outline" onClick={() => onFullCard(d.number)}>
                {admin ? (d.oneByOne ? "On its card" : "Choose") : "Read"}
              </Button>
            )}
          </li>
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

const WORKER_TONE: Record<WorkerState, string> = { running: "work", waiting: "idle", finished: "done", failed: "need" };

function ThreadPanel(p: ChatViewProps & { detail: ThreadDetail | null; onOpenThread: (id: number) => void; shown: boolean; handle?: ReactNode }) {
  const { detail: t, threadId } = p;
  const s = useStream(`t${threadId}`, String(threadId), t?.messages ?? [], t?.hasMore ?? false);
  useSeen(threadId, s.messages.at(-1)?.id ?? null, p.shown && !!t);
  // (its scrolling part: what it says first, then its messages)
  const keep = useScrollKeeper(":scope > :not(.chf-thread-facts, .chf-stream), .chf-thread-facts > *, .chf-stream > *", p.layout);

  if (!t) {
    return (
      <section className="chf-thread" aria-label="Thread">
        <header className="chf-pane-head">
          <Button size="sm" variant="ghost" className="chf-thread-back" onClick={() => p.onThread(null)}>
            <ArrowLeft /> Main chat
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
      {p.handle}
      <header className="chf-thread-head">
        <Button size="sm" variant="ghost" className="chf-thread-back" onClick={() => p.onThread(null)}>
          <ArrowLeft /> Main chat
        </Button>
        <div className="chf-thread-titles">
          <h2 className="chf-thread-title">{t.title}</h2>
          <div className="chf-thread-meta">
            <ThreadPill view={t.view} liveWorkers={t.liveWorkers} />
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
        {p.admin && (
          <Button size="sm" variant="outline" className="chf-thread-close" onClick={() => void close(t.closedAt ? "reopen" : "close")}>
            {t.closedAt ? "Reopen" : "Close thread"}
          </Button>
        )}
        {p.headNote}
      </header>

      <div ref={keep} className="chf-thread-scroll">
        <div className="chf-thread-facts">
          <section className="chf-stands" aria-label="Where it stands">
            <h3 className="chf-h">Where it stands{t.summaryAt ? ` · ${agoText(t.summaryAt)}` : ""}</h3>
            {t.summary ? <LightText text={t.summary} /> : <p className="chf-muted">The chief hasn&apos;t said yet.</p>}
            <CloseLine t={t} />
          </section>

          {decisionsOpen.map((d) => (
            <ThreadDecision key={d.number} d={d} admin={p.admin} problem={p.problem} reload={p.reload} onFullCard={p.onFullCard} />
          ))}

          {atWork.length > 0 && (
            <section aria-label="Staff at work">
              <h3 className="chf-h">Staff at work · {atWork.length}</h3>
              <ul className="chf-workers">
                {atWork.map((w) => (
                  <WorkerRow key={w.name} w={w} now={p.chat.now} />
                ))}
              </ul>
            </section>
          )}

          <Timeline t={t} who={p.chat.me.name} now={p.chat.now} problem={p.problem} onFullCard={p.onFullCard} />
        </div>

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

function WorkerRow({ w, now }: { w: WorkerView; now: string }) {
  const live = w.state === "running" || w.state === "waiting";
  const quietMin = Math.round((new Date(now).getTime() - new Date(w.updatedAt).getTime()) / 60_000);
  return (
    <li className="chf-worker">
      <span className="chf-pill" data-tone={WORKER_TONE[w.state]}>
        {w.state}
      </span>
      <span className="chf-worker-name">{w.name}</span>
      <Tooltip>
        <TooltipTrigger render={<span className="chf-muted chf-worker-time" />}>
          {live ? `for ${elapsed(w.startedAt, new Date(now))}` : `took ${elapsed(w.startedAt, new Date(w.updatedAt))}`}
          {live && quietMin >= 20 ? ` · no word for ${elapsed(w.updatedAt, new Date(now))}` : ""}
        </TooltipTrigger>
        <TooltipContent side="top">{`Started ${formatDateTime(w.startedAt)}; last word ${formatDateTime(w.updatedAt)}`}</TooltipContent>
      </Tooltip>
      {w.note && <span className="chf-worker-note">{w.note}</span>}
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
          What happened · {items.length}
        </h3>
        {items.length > TIMELINE_SHOWN && (
          <button type="button" className="chf-tl-fold" aria-expanded={all} aria-controls="chf-tl-list" onClick={toggle}>
            {all ? `Show the latest ${TIMELINE_SHOWN}` : `Show all ${items.length}`}
          </button>
        )}
      </div>
      <ol className="chf-tl-list" id="chf-tl-list">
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
