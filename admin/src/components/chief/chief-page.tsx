"use client";

import { SquareTerminal } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import type { PageData } from "@/lib/chief/api";
import type { ChatData } from "@/lib/chief/chat-api";
import { steadyList } from "@/lib/chief/chat-core";
import { PROJECT_RE } from "@/lib/chief/core";
import { layoutKey, parseLayout, pickLayout, type ChiefLayout } from "@/lib/chief/layout-core";
import { BASE_PATH } from "@/lib/config";
import { useIsMobile } from "@/lib/use-is-mobile";
import { CHIEF_WAITING_EVENT } from "@/lib/use-nav-badges";
import { openTerminal } from "@/store/terminals";

import { ChatView } from "./chat-view";
import { ChatBar, TeamButton, TeamPanel, useTeam } from "./chief-extras";
import { DecisionsView } from "./decisions-view";
import { useVoiceFollow } from "./voice-follow";
import { LayoutSwitch } from "./layout-switch";
import "./chief.css";
import "./chief-chat.css";

/**
 * How often the page asks again while it's on screen (and at once after a message or an answer, and when the tab comes
 * back): /api/chief (the decisions) and /api/chief/chat (the rail, the main chat, the thread open), together.
 */
const POLL_MS = 5_000;

/** The page's tabs: the chat (the main chat or a thread), the decisions; on a phone also the threads' list. */
type Tab = "chat" | "decide" | "threads";

type ReadyPage = Extract<PageData, { ready: true }>;

/** The chief's state as its pill says it. */
function chiefPill(c: ReadyPage["chief"]): { tone: string; text: string } {
  if (!c.name) return { tone: "need", text: "no chief" };
  if (!c.status) return { tone: "need", text: "not reachable" };
  if (c.status === "claude-working") return { tone: "work", text: "working" };
  if (c.status === "claude-background") return { tone: "work", text: "idle · work in the background" };
  if (c.status === "claude-input") return { tone: "need", text: "waiting on a prompt" };
  if (c.status === "claude-idle") return { tone: "idle", text: "idle" };
  return { tone: "need", text: "not running Claude" };
}

/**
 * What the address says: ?tab=decide|threads, ?thread=<n>, ?d=<n> (a decision's card), ?project=<folder name> (the
 * rail's filter), ?layout=thread-middle|chat-middle (the columns: a link that sets them, remembered, then left out of the
 * address).
 */
function fromAddress(): { tab: Tab | null; thread: number | null; d: number | null; project: string | null; layout: ChiefLayout | null } {
  const q = new URLSearchParams(window.location.search);
  const n = (k: string) => (/^\d{1,9}$/.test(q.get(k) ?? "") ? Number(q.get(k)) : null);
  const tab = q.get("tab");
  const project = q.get("project") ?? "";
  return {
    tab: tab === "decide" || tab === "threads" || tab === "chat" ? tab : null,
    thread: n("thread"),
    d: n("d"),
    project: PROJECT_RE.test(project) ? project : null,
    layout: parseLayout(q.get("layout")),
  };
}

/**
 * A new read with the messages that didn't change kept as the same objects (steadyList), the open thread's too: the
 * chat's messages are memoised, so a read re-renders only those that changed (a pointer card whose thread moved).
 */
function steadyChat(prev: ChatData | null, next: ChatData): ChatData {
  if (!prev?.ready || !next.ready) return next;
  const main = { ...next.main, messages: steadyList(prev.main.messages, next.main.messages) };
  const thread = next.thread && prev.thread?.id === next.thread.id ? { ...next.thread, messages: steadyList(prev.thread.messages, next.thread.messages) } : next.thread;
  return { ...next, main, thread };
}

/**
 * The Chief of Staff page (/chief): the chat with the chief (the main chat, its threads) and the decisions it asks for
 * (step 1's queue and card, the Decisions tab). Header: the chief's state, the tabs, its terminal. Anyone signed in
 * reads and writes; only the server's admins answer decisions and close threads (the routes check it). The page runs
 * nothing: messages and answers are records the chief is told of by one fixed line in its terminal (src/lib/chief).
 */
export function ChiefPage() {
  const [page, setPage] = useState<PageData | null>(null);
  const [chat, setChat] = useState<ChatData | null>(null);
  const [error, setError] = useState<string | null>(null);
  // what the address says at first (the page's first render is "Reading…" either way, so the server's null matches)
  const [first] = useState(() => (typeof window === "undefined" ? { tab: null, thread: null, d: null, project: null, layout: null } : fromAddress()));
  const [tab, setTab] = useState<Tab | null>(first.d ? "decide" : first.tab);
  const [threadId, setThreadId] = useState<number | null>(first.thread);
  const [card, setCard] = useState<number | null>(first.d);
  // the rail's project filter (its threads and the tickets block; never the main chat)
  const [project, setProject] = useState<string | null>(first.project);
  // the columns on a wide screen: the address's or a click's choice (kept for this person in this browser), else the
  // one kept, else today's (layout-core.ts). Read when the person is known, which is when the chat is first drawn: no
  // other layout is ever painted before it.
  const [layoutPicked, setLayoutPicked] = useState<ChiefLayout | null>(first.layout);
  const who = chat?.me.name ?? page?.me.name ?? null;
  const layoutKept = useMemo(() => (who && typeof window !== "undefined" ? localStorage.getItem(layoutKey(who)) : null), [who]);
  const layout = pickLayout(layoutPicked, layoutKept);
  useEffect(() => {
    if (who && layoutPicked) localStorage.setItem(layoutKey(who), layoutPicked);
  }, [who, layoutPicked]);
  const mobile = useIsMobile("(max-width: 1023px)");
  // (three panes from 1280 px: the main chat stays beside a thread)
  const wide = useIsMobile("(min-width: 1280px)");
  // (a phone: the header's roll call keeps its numbers and drops its words, so the header keeps two lines)
  const narrow = useIsMobile("(max-width: 639px)");
  const team = useTeam();
  const [teamOpen, setTeamOpen] = useState(false);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  // The page keeps its address (replaceState, no navigation); the project filter whatever the tab.
  useEffect(() => {
    const q = new URLSearchParams();
    if (tab && tab !== "chat") q.set("tab", tab);
    if (threadId && tab !== "decide") q.set("thread", String(threadId));
    if (card && tab === "decide") q.set("d", String(card));
    if (project) q.set("project", project);
    const next = `${window.location.pathname}${q.size ? `?${q}` : ""}`;
    if (next !== `${window.location.pathname}${window.location.search}`) window.history.replaceState(window.history.state, "", next);
  }, [tab, threadId, card, project]);

  useEffect(() => {
    let active = true;
    const run = async () => {
      const t = threadId;
      try {
        const [a, b] = await Promise.all([fetch(`${BASE_PATH}/api/chief`, { cache: "no-store" }), fetch(`${BASE_PATH}/api/chief/chat${t ? `?thread=${t}` : ""}`, { cache: "no-store" })]);
        if (!a.ok || !b.ok) {
          const s = !a.ok ? a.status : b.status;
          if (active) setError(s === 401 ? "Signed out: sign in again." : `The page couldn't be read (${s}).`);
          return;
        }
        const [p, c] = (await Promise.all([a.json(), b.json()])) as [PageData, ChatData];
        if (!active) return;
        setPage(p);
        setChat((prev) => steadyChat(prev, c));
        setError(null);
        // the sidebar's count, at once rather than at its next poll
        if (p.ready) window.dispatchEvent(new CustomEvent(CHIEF_WAITING_EVENT, { detail: p.decisions.filter((d) => d.state === "open").length }));
      } catch {
        if (active) setError("The admin can't be reached right now; trying again.");
      }
    };
    void run();
    const id = setInterval(() => {
      if (document.visibilityState === "visible") void run();
    }, POLL_MS);
    const back = () => document.visibilityState === "visible" && void run();
    document.addEventListener("visibilitychange", back);
    return () => {
      active = false;
      clearInterval(id);
      document.removeEventListener("visibilitychange", back);
    };
  }, [tick, threadId]);

  const ready = page?.ready ? page : null;
  const chatReady = chat?.ready ? chat : null;
  const waiting = ready ? ready.decisions.filter((d) => d.state === "open").length : 0;
  // the tab before the address or a choice says one: on a phone with decisions waiting, Decide; else the chat
  const shownTab: Tab = tab ?? (mobile && waiting > 0 ? "decide" : "chat");
  const desktopTab = shownTab === "threads" ? "chat" : shownTab;
  const admin = !!(page?.me.admin ?? chat?.me.admin);
  const problem = ready?.chief.problem ?? chatReady?.chief.problem ?? null;
  const chief = ready?.chief ?? chatReady?.chief ?? null;
  const chiefName = chief?.name ?? null;
  const pill = chief ? chiefPill(chief) : null;
  const unreadThreads = chatReady ? chatReady.threads.filter((t) => t.unread).length + (chatReady.main.unread ? 1 : 0) : 0;
  const openThreads = chatReady ? chatReady.threads.filter((t) => !t.closedAt).length : 0;
  const messagesWaiting = chatReady?.delivery.waiting ?? 0;
  const answersWaiting = ready?.delivery.waiting ?? 0;

  const go = useCallback((t: Tab) => setTab(t), []);
  const onThread = useCallback(
    (id: number | null) => {
      setThreadId(id);
      setTab((t) => (t === "decide" ? "chat" : mobile && id === null && t === "threads" ? "threads" : "chat"));
    },
    [mobile],
  );
  const onFullCard = useCallback((n: number) => {
    setCard(n);
    setTab("decide");
  }, []);
  // (the Claude connector's voice focus: its thread opened as a click would, or a chip; voice-follow.tsx)
  const voice = useVoiceFollow({ chat: chatReady, threadId, onDecisions: shownTab === "decide", open: onThread });

  if (!page && !chat) return <main className="chf">{error ? <p className="chf-banner m-4" data-tone="warn">{error}</p> : <p className="chf-loading">Reading…</p>}</main>;

  const tabs: { key: Tab; label: string; count?: number; phoneOnly?: boolean }[] = mobile
    ? [
        { key: "decide", label: "Decide", count: waiting },
        { key: "chat", label: "Chat" },
        { key: "threads", label: "Threads", count: openThreads },
      ]
    : [
        { key: "chat", label: "Chat" },
        { key: "decide", label: "Decisions", count: waiting },
      ];
  const current = mobile ? shownTab : desktopTab;
  /** Whether a stream (null: the main chat) is on screen: the chat bar's strip shows the last exchange when it isn't. */
  const onScreen = (target: number | null) => {
    if (current === "decide" || current === "threads") return false;
    if (target !== null) return threadId === target;
    return !threadId || (!mobile && wide);
  };

  return (
    <main className="chf" data-testid="chief-page">
      <header className="chf-head">
        <h1 className="chf-title">Chief of Staff</h1>
        {pill && (
          <span className="chf-pill" data-tone={pill.tone} title={chiefName ? `Its terminal: ${chiefName}` : undefined}>
            {pill.text}
          </span>
        )}
        <TeamButton team={team?.team ?? null} now={team?.now ?? ""} compact={narrow} open={teamOpen} onToggle={() => setTeamOpen((v) => !v)} />
        <div className="chf-tabs" role="tablist" aria-label="Chief of Staff">
          {tabs.map((t) => (
            <button key={t.key} type="button" role="tab" className="chf-tab" aria-selected={current === t.key} onClick={() => go(t.key)}>
              {t.label}
              {t.count ? (
                <span className="chf-tab-count" data-tone={t.key === "decide" ? "need" : undefined}>
                  {t.count}
                </span>
              ) : null}
              {t.key === "threads" && unreadThreads > 0 && <span className="chf-dot" data-on="" aria-label="new since you looked" />}
            </button>
          ))}
        </div>
        <span className="chf-head-actions">
          {current !== "decide" && <LayoutSwitch value={layout} onChange={setLayoutPicked} />}
          <Button size="sm" variant="outline" disabled={!chiefName} onClick={() => chiefName && openTerminal(chiefName)} title={chiefName ? `Open "${chiefName}" in the terminal dock` : "No Chief of Staff terminal"}>
            <SquareTerminal /> <span className="chf-hide-phone">Open terminal</span>
          </Button>
        </span>
      </header>
      <div className="chf-notes">
        {teamOpen && <TeamPanel team={team?.team ?? null} now={team?.now ?? new Date().toISOString()} chiefName={chiefName} onOpenThread={(id) => onThread(id)} onClose={() => setTeamOpen(false)} />}
        {error && <p className="chf-banner" data-tone="warn">{error}</p>}
        {page && !page.ready && <p className="chf-banner" data-tone="warn">{page.message}</p>}
        {chat && !chat.ready && page?.ready && <p className="chf-banner" data-tone="warn">{chat.message}</p>}
        {(problem || chatReady?.delivery.error) && (
          <div className="chf-banner" data-tone="warn" role="status">
            <span className="chf-banner-text">
              {problem ?? `The last line couldn't be typed: ${chatReady?.delivery.error}. It's tried again every few seconds.`}
              {messagesWaiting + answersWaiting > 0 &&
                ` Waiting for the chief: ${[answersWaiting && `${answersWaiting} answer${answersWaiting === 1 ? "" : "s"}`, messagesWaiting && `${messagesWaiting} message${messagesWaiting === 1 ? "" : "s"}`].filter(Boolean).join(" and ")}, kept.`}
            </span>
            {chiefName && (
              <Button size="sm" variant="outline" onClick={() => openTerminal(chiefName)}>
                Open its terminal
              </Button>
            )}
          </div>
        )}
        {ready && !admin && current === "decide" && (
          <p className="chf-banner" data-tone="info">
            You see the decisions as the admins do. Only this server&apos;s admins answer them.
          </p>
        )}
      </div>
      {voice.layer}
      {current === "decide" ? (
        ready ? (
          <>
            <p className="chf-promise">
              A Yes is recorded and passed to the chief, which carries it out and records what came of it. This page runs nothing and holds no credentials.
            </p>
            <DecisionsView data={ready} admin={admin} who={ready.me.name} problem={problem} mobile={mobile} load={reload} initial={card} onSelected={setCard} onOpenThread={(id) => onThread(id)} />
          </>
        ) : null
      ) : chatReady ? (
        <ChatView
          chat={chatReady}
          decisions={ready?.decisions ?? null}
          admin={admin}
          problem={problem}
          mobile={mobile}
          phonePane={shownTab === "threads" ? "threads" : "chat"}
          threadId={threadId}
          onThread={onThread}
          reload={reload}
          onFullCard={onFullCard}
          onAllDecisions={() => go("decide")}
          project={project}
          onProject={setProject}
          headNote={voice.headNote}
          layout={layout}
        />
      ) : null}
      <ChatBar
        chat={chatReady}
        threadId={threadId}
        chief={pill}
        problem={problem}
        onScreen={onScreen}
        reload={reload}
        extra={voice.toggle}
        onOpenThread={(id) => {
          setThreadId(id);
          setTab("chat");
        }}
      />
    </main>
  );
}
