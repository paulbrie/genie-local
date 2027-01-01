"use client";

import { SquareTerminal } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import type { PageData } from "@/lib/chief/api";
import type { ChatData } from "@/lib/chief/chat-api";
import { steadyList } from "@/lib/chief/chat-core";
import { PROJECT_RE } from "@/lib/chief/core";
import { composerTarget, viewOf } from "@/lib/chief/layout-core";
import { parsePendingStaff, parseStaffParam, STAFF_OPEN_EVENT, STAFF_PENDING_KEY } from "@/lib/chief/staff-detail-core";
import { BASE_PATH } from "@/lib/config";
import { useIsMobile } from "@/lib/use-is-mobile";
import { CHIEF_WAITING_EVENT } from "@/lib/use-nav-badges";
import { openTerminal } from "@/store/terminals";

import { ChiefModelPicker } from "./chief-model-picker";
import { ChatView, GeneralChat } from "./chat-view";
import { ChatBar, useTeam } from "./chief-extras";
import { DecisionsView } from "./decisions-view";
import { MoveProjectHost } from "./move-project";
import { type UsageBy, UsageTotal, UsageView } from "./usage-view";
import { useVoiceCall } from "./voice-call";
import { useVoiceFollow } from "./voice-follow";
import "./chief.css";
import "./chief-chat.css";

/**
 * How often the page asks again while it's on screen (and at once after a message or an answer, and when the tab comes
 * back): /api/chief (the decisions) and /api/chief/chat (the rail, General (the main chat), the thread open), together.
 */
const POLL_MS = 5_000;

/** The page's tabs: the chat (General or a thread), the decisions, the usage (admins only); on a phone also the threads'
 *  list. */
type Tab = "chat" | "decide" | "threads" | "usage";

type ReadyPage = Extract<PageData, { ready: true }>;

/** The chief's state as its pill says it. */
function chiefPill(c: ReadyPage["chief"]): { tone: string; text: string } {
  if (!c.name) return { tone: "need", text: "no chief" };
  if (!c.status) return { tone: "need", text: "not reachable" };
  if (c.status === "codex-working" || c.status === "claude-working") return { tone: "work", text: "working" };
  if (c.status === "claude-background") return { tone: "work", text: "idle · work in the background" };
  if (c.status === "codex-input" || c.status === "claude-input") return { tone: "need", text: "waiting on a prompt" };
  if (c.status === "codex-idle" || c.status === "claude-idle") return { tone: "idle", text: "idle" };
  return { tone: "need", text: "no active model" };
}

/**
 * What the address says: ?tab=decide|threads|usage, ?thread=<n> (or `general`: General open without a selected thread), ?d=<n> (a decision's card), ?project=<folder name> (the rail's
 * filter), ?by=thread (the Usage tab by thread and project), ?staff=<name> (with ?thread: that staffer's details in the thread's right column).
 */
function fromAddress(): { tab: Tab | null; thread: number | null; general: boolean; d: number | null; project: string | null; by: UsageBy; staff: string | null } {
  const q = new URLSearchParams(window.location.search);
  const n = (k: string) => (/^\d{1,9}$/.test(q.get(k) ?? "") ? Number(q.get(k)) : null);
  const tab = q.get("tab");
  const project = q.get("project") ?? "";
  return {
    tab: tab === "decide" || tab === "threads" || tab === "chat" || tab === "usage" ? tab : null,
    thread: n("thread"),
    general: q.get("thread") === "general",
    d: n("d"),
    project: PROJECT_RE.test(project) ? project : null,
    by: q.get("by") === "thread" ? "thread" : "model",
    staff: n("thread") ? parseStaffParam(q.get("staff")) : null,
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
 * The Chief of Staff page (/chief): threads beside the rail, General in a floating dialog and the decisions it asks for (step 1's queue and card, the Decisions tab).
 * Header: the chief's state, the tabs, its terminal. Anyone signed in reads and writes; only the server's admins answer
 * decisions and close threads (the routes check it). The page runs nothing: messages and answers are records the chief
 * is told of by one fixed line in its terminal (src/lib/chief).
 */
export function ChiefPage() {
  const [page, setPage] = useState<PageData | null>(null);
  const [chat, setChat] = useState<ChatData | null>(null);
  const [error, setError] = useState<string | null>(null);
  // what the address says at first (the page's first render is "Reading…" either way, so the server's null matches)
  const [first] = useState(() => {
    if (typeof window === "undefined") return { tab: null, thread: null, general: false, d: null, project: null, by: "model" as const, staff: null };
    const a = fromAddress();
    // (the sidebar's agent, arriving from another page: the address isn't this page's yet at its first render)
    let pending: { thread: number; name: string } | null = null;
    try {
      pending = parsePendingStaff(sessionStorage.getItem(STAFF_PENDING_KEY), Date.now());
    } catch {
      /* none */
    }
    return pending && !a.thread && !a.d ? { ...a, tab: null, thread: pending.thread, staff: pending.name } : a;
  });
  const [tab, setTab] = useState<Tab | null>(first.d ? "decide" : first.tab);
  const [threadId, setThreadId] = useState<number | null>(first.thread);
  const [general, setGeneral] = useState(first.general && !first.d);
  // the staffer whose details are open in the thread's right column, by name (of the thread open: another thread clears it)
  const [staff, setStaff] = useState<string | null>(first.staff);
  const [card, setCard] = useState<number | null>(first.d);
  // the rail's project filter (its threads and the tickets block; never the main chat)
  const [project, setProject] = useState<string | null>(first.project);
  // the Usage tab's view: by model, or by thread and project
  const [usageBy, setUsageBy] = useState<UsageBy>(first.by);
  const mobile = useIsMobile("(max-width: 1023px)");
  // (a phone: the header's roll call keeps its numbers and drops its words, so the header keeps two lines)
  const narrow = useIsMobile("(max-width: 639px)");
  const team = useTeam();
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  // The page keeps its address (replaceState, no navigation); the project filter whatever the tab.
  useEffect(() => {
    const q = new URLSearchParams();
    if (tab && tab !== "chat") q.set("tab", tab);
    if (threadId && tab !== "decide" && tab !== "usage") q.set("thread", String(threadId));
    else if (general && tab !== "decide" && tab !== "usage") q.set("thread", "general");
    if (staff && threadId && !general && tab !== "decide" && tab !== "usage") q.set("staff", staff);
    if (card && tab === "decide") q.set("d", String(card));
    if (tab === "usage" && usageBy === "thread") q.set("by", "thread");
    if (project) q.set("project", project);
    const next = `${window.location.pathname}${q.size ? `?${q}` : ""}`;
    if (next !== `${window.location.pathname}${window.location.search}`) window.history.replaceState(window.history.state, "", next);
  }, [tab, threadId, general, card, project, usageBy, staff]);

  // (read once, at the first render; taken away once the page is up)
  useEffect(() => {
    try {
      sessionStorage.removeItem(STAFF_PENDING_KEY);
    } catch {
      /* none */
    }
  }, []);
  // (the sidebar's agents, with this page already open: that thread and its staffer's details)
  useEffect(() => {
    const open = (e: Event) => {
      const d = (e as CustomEvent<{ thread: number; name: string }>).detail;
      if (!d || !Number.isInteger(d.thread) || !parseStaffParam(d.name)) return;
      setGeneral(false);
      setThreadId(d.thread);
      setStaff(d.name);
      setTab("chat");
    };
    window.addEventListener(STAFF_OPEN_EVENT, open);
    return () => window.removeEventListener(STAFF_OPEN_EVENT, open);
  }, []);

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

  const view = viewOf(threadId, false);
  const ready = page?.ready ? page : null;
  const chatReady = chat?.ready ? chat : null;
  const waiting = ready ? ready.decisions.filter((d) => d.state === "open").length : 0;
  // the tab before the address or a choice says one: on phones prefer pending decisions, then the list when no thread is selected
  const shownTab: Tab = tab ?? (mobile && waiting > 0 ? "decide" : mobile && !threadId ? "threads" : "chat");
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
  // Voice can open General (null) without losing the selected thread.
  const onThread = useCallback((id: number | null) => {
    setGeneral(id === null);
    if (id !== null) {
      setThreadId(id);
      setStaff((s) => (id === threadId ? s : null));
    }
    setTab("chat");
  }, [threadId]);
  const onFullCard = useCallback((n: number) => {
    setGeneral(false);
    setCard(n);
    setTab("decide");
  }, []);
  // (the Claude connector's voice focus: its thread opened as a click would, or a chip; voice-follow.tsx)
  // (the view not on screen: the Decisions tab, or the phone's list)
  const voice = useVoiceFollow({ chat: chatReady, shown: general ? null : threadId ?? undefined, elsewhere: !general && (shownTab === "decide" || shownTab === "usage" || (mobile && shownTab === "threads")), open: onThread });
  // (a voice call: the Talk button and its panel, only for the Claude connector's owner with voice calls on; voice-call.tsx)
  const call = useVoiceCall(chatReady && "voiceFocus" in chatReady ? chatReady.me.name : null);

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
  // (the usage is the admins' only: no tab for a member, and its routes answer them 403)
  if (admin) tabs.push({ key: "usage", label: "Usage" });
  const current = mobile ? shownTab : desktopTab;
  // where the chat bar writes: what the view shows (General, or the thread open), nothing while it is empty
  const target = composerTarget(view);
  /** Whether the view is on screen: the chat bar's strip shows the last exchange there when it isn't. */
  const onScreen = current !== "decide" && current !== "threads" && current !== "usage";

  return (
    <main className="chf" data-testid="chief-page">
      <header className="chf-head">
        <h1 className="chf-title">Chief of Staff</h1>
        {pill && (
          <span className="chf-pill" data-tone={pill.tone} title={chiefName ? `Its terminal: ${chiefName}` : undefined}>
            {pill.text}
          </span>
        )}
        {admin && chief && <ChiefModelPicker chief={chatReady?.chief ?? chief} reload={reload} />}
        <UsageTotal on={admin} compact={narrow} open={current === "usage"} onOpen={() => go("usage")} />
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
          {call.talk}
          <Button size="sm" variant="outline" disabled={!chiefName} onClick={() => chiefName && openTerminal(chiefName)} title={chiefName ? `Open "${chiefName}" in the terminal dock` : "No Chief of Staff terminal"}>
            <SquareTerminal /> <span className="chf-hide-phone">Open terminal</span>
          </Button>
        </span>
      </header>
      <div className="chf-notes">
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
      {current === "usage" ? (
        <UsageView admin={admin} by={usageBy} onBy={setUsageBy} onOpenThread={(id) => onThread(id)} />
      ) : current === "decide" ? (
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
          generalOpen={general}
          phonePane={shownTab === "threads" ? "threads" : "chat"}
          threadId={threadId}
          view={view}
          onThread={onThread}
          onList={() => go("threads")}
          reload={reload}
          onFullCard={onFullCard}
          onAllDecisions={() => go("decide")}
          project={project}
          onProject={setProject}
          headNote={general ? null : voice.headNote}
          team={team?.team ?? null}
          chiefName={chiefName}
          staff={general ? null : staff}
          onStaff={setStaff}
        />
      ) : null}
      {chatReady && (
        <GeneralChat
          chat={chatReady}
          open={general}
          onOpenChange={setGeneral}
          decisions={ready?.decisions ?? null}
          admin={admin}
          problem={problem}
          reload={reload}
          onThread={onThread}
          onFullCard={onFullCard}
          onAllDecisions={() => { setGeneral(false); go("decide"); }}
          headNote={general ? voice.headNote : null}
          composer={<ChatBar chat={chatReady} target={general ? composerTarget({ kind: "general" }) : null} chief={pill} problem={problem} onScreen reload={reload} extra={general && voice.toggle} onOpen={() => setGeneral(true)} />}
        />
      )}
      <ChatBar chat={chatReady} target={target} chief={pill} problem={problem} onScreen={onScreen} reload={reload} extra={!general && voice.toggle} onOpen={() => go("chat")} />
      {chatReady && <MoveProjectHost chat={chatReady} reload={reload} />}
      {call.panel}
    </main>
  );
}
