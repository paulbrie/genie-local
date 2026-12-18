"use client";

import { ChevronDown, ChevronRight, Paperclip, Send, Users } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { openAgentTeam } from "@/components/agent-team-overlay";
import { Button } from "@/components/ui/button";
import { attachmentsLine } from "@/lib/chief/attach-core";
import type { ChatData, MessageView, TeamData, TicketsData } from "@/lib/chief/chat-api";
import { CHAT_LIMITS, elapsed } from "@/lib/chief/chat-core";
import { plainLine } from "@/lib/chief/light-text";
import { teamLine, type TeamMember, type TeamView } from "@/lib/chief/team-core";
import type { TicketView } from "@/lib/chief/tickets-core";
import { formatDateTime } from "@/lib/format";
import { DICTATE_KEYS } from "@/lib/speech-input-core";

import { useAttachDraft } from "./attachments";
import { deliveryWords } from "./chat-parts";
import { call, sendMessage } from "./chat-client";
import { DictateButton, DictationLine, InterimGhost, useChatDictation } from "./chat-dictation";
import { ago, agoText } from "./decision-card";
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

/** "3 workers · 1 advisor active" in the header; opens the panel. "team unknown" when the chief's agents can't be read. */
export function TeamButton({ team, open, onToggle }: { team: TeamView | null; open: boolean; onToggle: () => void }) {
  const line = team ? teamLine(team) : "team…";
  return (
    <button type="button" className="chf-team-btn" onClick={onToggle} aria-expanded={open} data-unknown={team && !team.known ? "" : undefined} title="The chief's staff and advisors">
      <Users aria-hidden />
      <span>{line}</span>
    </button>
  );
}

const MEMBER_TONE: Record<TeamMember["state"], string> = { running: "work", quiet: "work", waiting: "idle", finished: "done", failed: "need", stopped: "idle" };

/** Who they are: each active one with what it's doing and since when, then the ones that ended in the last 30 min. */
export function TeamPanel({ team, now, chiefName, onOpenThread, onClose }: { team: TeamView | null; now: string; chiefName: string | null; onOpenThread: (id: number) => void; onClose: () => void }) {
  const active = team?.members.filter((m) => m.active) ?? [];
  const ended = team?.members.filter((m) => !m.active) ?? [];
  const row = (m: TeamMember) => (
    <li key={m.key} className="chf-member">
      <span className="chf-pill" data-tone={m.kind === "advisor" ? "chief" : "idle"}>
        {m.kind === "advisor" ? "advisor" : "staff"}
      </span>
      <span className="chf-member-main">
        <span className="chf-member-name">{m.name}</span>
        {m.doing && <span className="chf-member-doing">{plainLine(m.doing, 200)}</span>}
        <span className="chf-member-meta">
          {m.model && <span>{m.model}</span>}
          {m.since && <span title={formatDateTime(m.since)}>{m.active ? `for ${elapsed(m.since, new Date(now))}` : m.endedAt ? `ended ${agoText(m.endedAt)}` : ""}</span>}
          {m.thread && (
            <button type="button" className="chf-link" onClick={() => onOpenThread(m.thread!.id)}>
              T-{m.thread.id} {m.thread.title}
            </button>
          )}
          {m.source === "thread" && <span>reported in its thread</span>}
        </span>
      </span>
      <span className="chf-pill" data-tone={MEMBER_TONE[m.state]}>
        {m.state === "quiet" ? "quiet 5 min+" : m.state}
      </span>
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

/** The tickets not done of the projects this person starred, grouped; folded or not as this browser left it. */
export function TicketsBlock({ onOpenThread, onFullCard }: { onOpenThread: (id: number) => void; onFullCard: (n: number) => void }) {
  // (the page draws this only in the browser, once its data came: no server render to match)
  const [open, setOpen] = useState(() => typeof window === "undefined" || localStorage.getItem(OPEN_KEY) !== "0");
  const { data, error } = usePolled<TicketsData>("/api/chief/tickets", 30_000, open);
  const toggle = () =>
    setOpen((v) => {
      localStorage.setItem(OPEN_KEY, v ? "0" : "1");
      return !v;
    });
  const inProgress = data?.projects.reduce((n, p) => n + p.inProgress.length, 0) ?? 0;
  const row = (slug: string, t: TicketView) => (
    <li key={t.id} className="chf-ticket">
      <Link className="chf-ticket-title" href={`/projects/${encodeURIComponent(slug)}/tasks?task=${t.id}`} title="Open the ticket on its board">
        <span className="chf-mono">#{t.id}</span> {t.title}
      </Link>
      <span className="chf-ticket-meta">
        <span className="chf-pill" data-tone={t.status === "in_progress" ? "work" : "idle"}>
          {t.status === "in_progress" ? "in progress" : "to do"}
        </span>
        <span title={t.claimed ? "an agent's claim on it is live" : undefined}>{t.holder ? `${t.holder}${t.claimed ? " ●" : ""}` : "nobody"}</span>
        <span title={formatDateTime(t.since)}>{ago(t.since)}</span>
        {t.links.map((l) =>
          l.kind === "thread" ? (
            <button key={`t${l.id}`} type="button" className="chf-link" onClick={() => onOpenThread(l.id)} title={l.title}>
              T-{l.id}
            </button>
          ) : (
            <button key={`d${l.id}`} type="button" className="chf-link" onClick={() => onFullCard(l.id)} title={l.title}>
              D-{l.id}
            </button>
          ),
        )}
      </span>
    </li>
  );
  return (
    <section className="chf-tickets" aria-label="Tickets of starred projects">
      <button type="button" className="chf-tickets-head" onClick={toggle} aria-expanded={open}>
        {open ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
        <span className="chf-h">Starred projects&apos; tickets</span>
        {inProgress > 0 && <span className="chf-pill" data-tone="work">{inProgress} in progress</span>}
      </button>
      {open && (
        <div className="chf-tickets-body">
          {error && <p className="chf-muted">{error}</p>}
          {!data && !error && <p className="chf-muted">Reading…</p>}
          {data && !data.starred && <p className="chf-muted">Star a project to see its tickets here: the star by its name in the sidebar (on hover), or in the project&apos;s header.</p>}
          {data?.projects.map((p) => (
            <div key={p.slug} className="chf-tproject">
              <Link className="chf-tproject-name" href={`/projects/${encodeURIComponent(p.slug)}/tasks`}>
                {p.name}
              </Link>
              {!p.inProgress.length && !p.open.length ? (
                <p className="chf-muted chf-tproject-none">Nothing open.</p>
              ) : (
                <ul>
                  {p.inProgress.map((t) => row(p.slug, t))}
                  {p.open.map((t) => row(p.slug, t))}
                </ul>
              )}
              {p.moreOpen > 0 && (
                <Link className="chf-link chf-muted chf-tproject-more" href={`/projects/${encodeURIComponent(p.slug)}/tasks`}>
                  +{p.moreOpen} more to do
                </Link>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

// ─── The chat bar ───────────────────────────────────────────────────────────

type BarProps = {
  chat: Ready | null;
  /** the thread open on the page (null: none) */
  threadId: number | null;
  chief: { tone: string; text: string } | null;
  problem: string | null;
  /** whether a stream (null: the main chat) is on screen now: the strip shows the last exchange when it isn't */
  onScreen: (target: number | null) => boolean;
  reload: () => void;
  onOpenThread: (id: number | null) => void;
};

/**
 * The bar at the foot of every view of the page (Decide, Chat, Threads, a thread): writes to the main chat, or to the
 * thread open ("to:" says which, and switches), Enter sends, Shift+Enter a new line. When that stream isn't on screen, a
 * strip above it shows the last exchange there (your last message, where it is with the chief, and the chief's answer
 * after it), so an answer is seen without changing view. Beside it, the chief's state: whether to expect an answer.
 * Files pasted, picked (the paperclip) or dropped on it go with the message as attachments (attachments.tsx): pictures
 * and videos shown, any other file a chip to download.
 * The microphone dictates into the box (chat-dictation.tsx): words at the caret, never sent by themselves; sending
 * while it listens keeps the words heard so far and stops it. The two don't touch: an attachment added or removed
 * leaves dictation on and its words where they were. In the row: "to:", the paperclip, the box, the microphone, Send.
 */
export function ChatBar({ chat, threadId, chief, problem, onScreen, reload, onOpenThread }: BarProps) {
  // where it goes: the thread open, unless switched while that thread is open (a thread opened or left: back to it)
  const [choice, setChoice] = useState<{ open: number | null; target: number | null } | null>(null);
  const target = choice && choice.open === threadId ? choice.target : threadId;
  const setTarget = (t: number | null) => setChoice({ open: threadId, target: t });
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<{ id: number; target: number | null } | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const draft = useAttachDraft(box);
  const dict = useChatDictation(box, !!chat);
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
  const thread = target !== null && chat?.thread?.id === target ? chat.thread : null;
  const threadTitle = thread?.title ?? chat?.threads.find((t) => t.id === target)?.title ?? (target ? `T-${target}` : null);
  const stream: MessageView[] = target === null ? (chat?.main.messages ?? []) : (thread?.messages ?? []);

  const send = async () => {
    // an attachment still being sent holds the message (and dictation goes on: nothing is done yet)
    if (draft.busy || busy || !chat) return;
    // dictating: the words heard so far go in first, and the microphone stops (a message is done)
    if (speech.phase !== "idle" || speech.listening) speech.flush();
    const body = (box.current?.value ?? text).trim();
    if (!body && !draft.ids.length) return;
    setBusy(true);
    try {
      const id = await sendMessage(target, body, draft.ids);
      if (id) {
        setText("");
        draft.clear();
        setSent({ id, target });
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
  const strip = !onScreen(target) && mine;
  const just = sent && sent.target === target ? stream.find((m) => m.id === sent.id) : null;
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
          <button type="button" className="chf-link chf-muted" onClick={() => onOpenThread(target)}>
            Open {target === null ? "the main chat" : `T-${target}`}
          </button>
        </div>
      )}
      {draft.tray}
      <div className="chf-bar-row">
        <label className="chf-bar-to" title="Where it goes">
          <span>to:</span>
          <select value={target === null ? "main" : String(target)} onChange={(e) => setTarget(e.target.value === "main" ? null : Number(e.target.value))} aria-label="Send to">
            <option value="main">Main chat</option>
            {threadId !== null && <option value={String(threadId)}>{`T-${threadId} ${threadTitle && target === threadId ? threadTitle : (chat?.threads.find((t) => t.id === threadId)?.title ?? "")}`.slice(0, 60)}</option>}
          </select>
        </label>
        {draft.pick}
        <div className="chf-bar-field" data-interim={speech.interim ? "" : undefined}>
          <textarea
            ref={box}
            className="chf-bar-input"
            rows={Math.min(5, Math.max(1, text.split("\n").length))}
            value={text}
            maxLength={CHAT_LIMITS.body}
            placeholder={speech.listening ? "Listening… speak, then Enter sends" : target === null ? "Message the chief…" : "Reply in this thread…"}
            aria-label={target === null ? "Message to the main chat" : `Message to thread T-${target}`}
            disabled={!chat}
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
        <DictateButton speech={speech} disabled={!chat} onPress={dict.press} />
        <Button className="chf-bar-send" disabled={busy || draft.busy || !(text.trim() || speech.interim || draft.ids.length) || !chat} onClick={() => void send()} aria-label="Send">
          <Send /> <span className="chf-hide-phone">{busy ? "Sending…" : "Send"}</span>
        </Button>
      </div>
      <p className="chf-bar-meta">
        <DictationLine speech={speech} />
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
