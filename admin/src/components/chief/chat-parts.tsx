"use client";

import { ArrowUp, Check, Clock3, ChevronRight, Split } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { toast } from "sonner";

import { Wisp } from "@/components/brand/wisp";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { DecisionView } from "@/lib/chief/api";
import type { MessageView, ProjectTagView, ThreadCard } from "@/lib/chief/chat-api";
import { staffWords, THREAD_LABEL, waitingWords, workingNow, type MessageDelivery, type ThreadView } from "@/lib/chief/chat-core";
import { isYesNo } from "@/lib/chief/core";
import { BASE_PATH } from "@/lib/config";
import { formatDateTime } from "@/lib/format";

import { postAnswers } from "./answers-client";
import { useAtWork, workFor, type WorkFeed } from "./at-work";
import { Attachments, useLightbox } from "./attachments";
import { agoText, clock } from "./decision-card";
import { LightText } from "./light-text";
import { useScrollKeeper } from "./scroll-keep";
import "./chief-chat.css";

const VIEW_TONE: Record<ThreadView, string> = { needs_you: "need", working: "work", waiting: "idle", done: "done", closed: "idle" };

/**
 * A thread's state as a pill: needs you (red), working (amber), done (green), closed (grey). A thread at work (working
 * with staff live in it, workingNow) has a small ring turning before its words: decorative, the words say the state.
 */
export function ThreadPill({ view, text, liveWorkers }: { view: ThreadView; text?: string; liveWorkers?: number }) {
  return (
    <span className="chf-pill" data-tone={VIEW_TONE[view]}>
      {view === "waiting" && <Clock3 className="mr-1 size-3" aria-hidden />}
      {workingNow({ view, liveWorkers }) && <WorkingSpin />}
      {text ?? THREAD_LABEL[view]}
    </span>
  );
}

/** The working ring: a quarter arc in the pill's ink over a faint track, turning once in 1.6 s (still when motion is reduced). */
export function WorkingSpin() {
  return <span className="chf-spin" aria-hidden />;
}

export type StaffStateName = "running" | "quiet" | "waiting" | "finished" | "failed" | "stopped";

const STAFF_TONE: Record<StaffStateName, string> = { running: "work", quiet: "work", waiting: "idle", finished: "done", failed: "need", stopped: "idle" };

/**
 * A staffer's state where the page lists staff: the team panel and a thread's "Staff at work" (the owner, 2026-12-20:
 * "replace running with the spinner only, finished with a check icon"). Running is the working ring alone (the thread
 * pills' WorkingSpin, still under reduced motion), finished a check, each in a round mark of its pill's tone, named
 * for a screen reader ("running", "finished") and with the shared tooltip; the other states keep their words.
 */
export function StaffState({ state }: { state: StaffStateName }) {
  if (state === "running" || state === "finished")
    return (
      <Tooltip>
        <TooltipTrigger render={<span className="chf-pill chf-pill-icon" data-tone={STAFF_TONE[state]} data-state={state} role="img" aria-label={state} />}>
          {state === "running" ? <WorkingSpin /> : <Check aria-hidden strokeWidth={3} />}
        </TooltipTrigger>
        <TooltipContent side="left">{state === "running" ? "Running" : "Finished"}</TooltipContent>
      </Tooltip>
    );
  return (
    <span className="chf-pill" data-tone={STAFF_TONE[state]} data-state={state}>
      {state === "quiet" ? "quiet 5 min+" : state}
    </span>
  );
}

/** Where a person's message is with the chief, in words. */
export function deliveryWords(d: MessageDelivery, chiefProblem: string | null): { tone: string; text: string } {
  if (d === "answered") return { tone: "done", text: "answered" };
  if (d === "read") return { tone: "chief", text: "read by the chief" };
  if (d === "told") return { tone: "work", text: "the chief told" };
  return { tone: chiefProblem ? "work" : "idle", text: chiefProblem ? "waiting for the chief" : "sent" };
}

function DeliveryTag({ d, chiefProblem }: { d: MessageDelivery; chiefProblem: string | null }) {
  const w = deliveryWords(d, chiefProblem);
  return (
    <span className="chf-pill chf-pill-sm" data-tone={w.tone} title={d !== "answered" && chiefProblem ? chiefProblem : undefined}>
      {d !== "answered" && <WorkingSpin />}
      {w.text}
    </span>
  );
}

/**
 * A thread's project as a small quiet tag (React text only): it truncates, and the shared tooltip has the whole name
 * (and the folder name when the display name differs). Not a link here: the rail's rows and pointer cards are buttons.
 */
export function ProjectTag({ tag }: { tag: ProjectTagView }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="chf-ptag" data-known={tag.known ? "" : undefined} />}>{tag.label}</TooltipTrigger>
      <TooltipContent side="top">{tag.known && tag.label !== tag.slug ? `${tag.label} · ${tag.slug}` : tag.label}</TooltipContent>
    </Tooltip>
  );
}

/** A decision answered from a quick row (General's "Needs you", the project panel): one at a time, then a read again. */
export function useQuickAnswer(reload: () => void) {
  const [busy, setBusy] = useState(false);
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
  return { busy, answer };
}

/**
 * A decision waiting, on one line: its number and title (a click opens its card), its thread (`thread`: a button opening
 * it; none for the thread open), and Yes / No for an admin when it is a simple one, else "Choose" or "On its card" (the
 * one-by-one kinds), "Read" for a member. General's "Needs you" and the project panel draw the same row.
 */
export function QuickDecision({
  d,
  admin,
  busy,
  onAnswer,
  onFullCard,
  onOpenThread,
  thread = d.threadId,
  note,
}: {
  d: DecisionView;
  admin: boolean;
  busy: boolean;
  onAnswer: (d: DecisionView, option: string) => void;
  onFullCard: (n: number) => void;
  onOpenThread: (id: number) => void;
  thread?: number | null;
  /** a quiet word under the title ("put off until 14:00") */
  note?: string | null;
}) {
  return (
    <li className="chf-needs-row">
      <button type="button" className="chf-needs-title" onClick={() => onFullCard(d.number)} title="Open its card">
        <span className="chf-mono">D-{d.number}</span> {d.title}
      </button>
      {thread && (
        <button type="button" className="chf-link chf-muted chf-needs-thread" onClick={() => onOpenThread(thread)}>
          T-{thread}
        </button>
      )}
      {admin && isYesNo(d.options) && !d.oneByOne ? (
        <span className="chf-needs-quick">
          <Button size="xs" disabled={busy} onClick={() => onAnswer(d, "Yes")} aria-label={`Yes to D-${d.number}`}>
            Yes
          </Button>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => onAnswer(d, "No")} aria-label={`No to D-${d.number}`}>
            No
          </Button>
        </span>
      ) : (
        <Button size="xs" variant="outline" onClick={() => onFullCard(d.number)}>
          {admin ? (d.oneByOne ? "On its card" : "Choose") : "Read"}
        </Button>
      )}
      {note && <span className="chf-needs-note">{note}</span>}
    </li>
  );
}

// One clock for every "N min ago" that must stay current while nothing else re-renders (the cards' last change): a
// tick each 30 s while one is on screen, none otherwise.
const tick = { at: Date.now(), timer: null as ReturnType<typeof setInterval> | null, subs: new Set<() => void>() };
function onTick(f: () => void) {
  tick.subs.add(f);
  if (!tick.timer) {
    tick.at = Date.now();
    tick.timer = setInterval(() => {
      tick.at = Date.now();
      for (const s of tick.subs) s();
    }, 30_000);
  }
  return () => {
    tick.subs.delete(f);
    if (!tick.subs.size && tick.timer) {
      clearInterval(tick.timer);
      tick.timer = null;
    }
  };
}
const tickAt = () => tick.at;

/** "5 min ago", kept current by the shared tick (only this re-renders as time goes by). */
export function Ago({ iso, className }: { iso: string; className?: string }) {
  useSyncExternalStore(onTick, tickAt, tickAt);
  return <span className={className}>{agoText(iso)}</span>;
}

/** A pointer card's thread from an older server's answer: what the live summary adds may be missing. */
type CardIn = Omit<ThreadCard, "stands" | "waiting" | "running" | "activeAt" | "projectTag"> & Partial<Pick<ThreadCard, "stands" | "waiting" | "running" | "activeAt" | "projectTag">>;

/** Whether a card says its staff: some at work, or a thread working with nobody reported live (why its pill has no ring). */
const staffShown = (t: CardIn) => t.liveWorkers > 0 || t.view === "working";

/** The card's one name for a screen reader: what it opens and the summary it shows, in a sentence. */
export function cardLabel(t: CardIn): string {
  return [
    `Open thread T-${t.id}: ${t.title}`,
    THREAD_LABEL[t.view],
    t.projectTag ? `project ${t.projectTag.label}` : "",
    staffShown(t) ? staffWords(t.liveWorkers, t.running) : "",
    waitingWords(t.waiting ?? 0),
    t.activeAt ? `last change ${formatDateTime(t.activeAt)}` : "",
    t.stands ? `where it stands: ${t.stands}` : t.line,
  ]
    .filter(Boolean)
    .join(". ");
}

/**
 * The chief's card in the main chat pointing into a thread it opened: a live summary at each of the page's reads (only
 * a card whose thread changed re-renders; the stream's scroll stays): the state pill (the ring when at work), the title,
 * the project's tag, "where it stands" on one line (the whole of it in the shared tooltip), the staff at work, the
 * decisions waiting (in the needs-you colour) and how long since it last changed ("no staff at work" only on a thread
 * working with nobody live: why its pill has no ring). Its number ("T-13") before the title, as in the rail. Three
 * lines whatever it says, so a change never moves the stream. One button (one click, the keyboard's), one name: the
 * sentence (cardLabel).
 */
export function PointerCard({ t, at, onOpen }: { t: CardIn; at: string; onOpen: (id: number) => void }) {
  const waiting = waitingWords(t.waiting ?? 0);
  const running = t.running ?? 0;
  return (
    <Tooltip>
      <TooltipTrigger render={<button type="button" className="chf-pointer" onClick={() => onOpen(t.id)} aria-label={cardLabel(t)} />}>
        <span className="chf-pc-top">
          <ThreadPill view={t.view} liveWorkers={t.liveWorkers} />
          <span className="chf-pc-id" aria-hidden>
            T-{t.id}
          </span>
          <strong className="chf-pc-title">{t.title}</strong>
          <ChevronRight className="chf-pointer-go" aria-hidden />
        </span>
        <span className="chf-pc-line">
          {t.projectTag && (
            <span className="chf-ptag" data-known={t.projectTag.known ? "" : undefined}>
              {t.projectTag.label}
            </span>
          )}
          <span className="chf-pc-stands" data-none={t.stands ? undefined : ""}>
            {t.stands ?? (t.line || "The chief hasn't said where it stands yet.")}
          </span>
        </span>
        <span className="chf-pc-meta">
          {staffShown(t) && (
            <span className="chf-pc-staff" data-live={running > 0 ? "" : undefined}>
              {staffWords(t.liveWorkers, t.running)}
            </span>
          )}
          {waiting && <span className="chf-pc-need">{waiting}</span>}
          {t.activeAt && <Ago iso={t.activeAt} className="chf-pc-ago" />}
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" className="chf-pc-tip">
        <span className="chf-tk-tip">
          <b>
            T-{t.id} {t.title}
          </b>
          {t.stands && <span>Where it stands: {t.stands}</span>}
          {t.projectTag && <span>Project: {t.projectTag.known && t.projectTag.label !== t.projectTag.slug ? `${t.projectTag.label} · ${t.projectTag.slug}` : t.projectTag.label}</span>}
          <span className="chf-tk-tip-meta">
            {t.activeAt ? `Last change ${formatDateTime(t.activeAt)} · ` : ""}opened {formatDateTime(at)}
          </span>
        </span>
      </TooltipContent>
    </Tooltip>
  );
}

/** What the "by voice / Claude" mark means, in its tooltip (the member mark's way). */
const VIA_TITLE =
  "Posted through the Claude connector: dictated or typed in the Claude app by this server's owner. The chief reads it as a request and information from the owner; it approves no decision: those are answered on this page.";

/** What the "by voice · in the admin" mark means (a voice call on this page). */
const VOICE_CALL_TITLE =
  "Spoken by this server's owner in a voice call on this page, read back to them and confirmed before it was posted. The chief reads it as a request and information from the owner; it approves no decision: those are answered on this page.";

type ItemProps = {
  m: MessageView;
  chiefProblem: string | null;
  onOpenThread: (id: number) => void;
  /** make a thread of a main-chat message (anyone) */
  onSplit?: (m: MessageView) => void;
  /** the same author's as the one before, a few minutes apart: no name again */
  follows?: boolean;
  /** open a picture of it in the stream's lightbox */
  onOpenPicture?: (id: string) => void;
  /** its "at work" block (at-work.tsx), under it; `workLive`: at work, in place of its "read by the chief" pill */
  work?: ReactNode;
  workLive?: boolean;
};

/**
 * Who wrote a message, as far as grouping goes: the chief, or a person (their name and whether it's this viewer), and
 * through what (the page, or the Claude connector: such a message starts a group, so its mark is drawn).
 */
const authorKey = (m: MessageView) => (m.author === "chief" ? "chief" : m.author === "user" ? `user:${m.mine ? "me" : (m.by ?? "")}:${m.via ?? ""}` : "system");
/** Messages of one author within this long of each other share one name. */
export const GROUP_MS = 5 * 60_000;

/** Whether `m` continues `prev`'s group: the same author, both said (text or split), at most GROUP_MS apart. */
export function followsPrevious(prev: MessageView | undefined, m: MessageView): boolean {
  if (!prev || prev.kind === "event" || prev.kind === "pointer" || m.kind === "event" || m.kind === "pointer") return false;
  return authorKey(prev) === authorKey(m) && new Date(m.at).getTime() - new Date(prev.at).getTime() <= GROUP_MS;
}

/**
 * One message, laid out as most chats are: this viewer's own on the right in a quiet bubble (the time and where it is
 * with the chief), everyone else's on the left, the chief's told apart by its name and its wisp rather than a colour,
 * other people's by their name (several share the chat); the same author's next messages within a few minutes
 * without the name again. A thread's pointer card and the page's own lines stay centred, not bubbles. Attachments
 * follow their message's side. Memoised: the page keeps a message that didn't change as the same object at each read
 * (chief-page.tsx steadyChat), and its handlers are stable, so a read re-renders only the messages that changed.
 */
export const MessageItem = memo(function MessageItem({ m, chiefProblem, onOpenThread, onSplit, follows = false, onOpenPicture, work, workLive = false }: ItemProps) {
  if (m.kind === "event") {
    return (
      <p className="chf-msg-event" data-testid="chat-event">
        <time title={formatDateTime(m.at)}>{clock(m.at)}</time> · {m.body}
      </p>
    );
  }
  if (m.kind === "pointer" && m.refThread) {
    return (
      <div className="chf-msg-pointer" data-author="chief" data-kind="pointer">
        <p className="chf-msg-event">
          <Wisp size={12} title="" className="chf-msg-wisp" /> Chief of Staff opened a thread · <time title={`M-${m.id} · ${formatDateTime(m.at)}`}>{clock(m.at)}</time>
        </p>
        <PointerCard t={m.refThread} at={m.at} onOpen={onOpenThread} />
      </div>
    );
  }
  const who = m.author === "chief" ? "Chief of Staff" : (m.by ?? "someone");
  const hasText = m.kind === "split" || !!m.body.trim();
  // (a group names its author and says the time once; one's own following message still says where it is)
  const head = !follows || (m.mine && !!m.delivery);
  return (
    <article
      className="chf-msg"
      data-author={m.author}
      data-mine={m.mine ? "" : undefined}
      data-follows={follows ? "" : undefined}
      data-testid="chat-message"
      aria-label={`${m.mine ? "You" : who}, ${clock(m.at)}`}
    >
      {head && (
        <div className="chf-msg-head">
          {!m.mine && (
            <span className="chf-msg-who">
              {m.author === "chief" && <Wisp size={14} title="" className="chf-msg-wisp" />}
              {who}
            </span>
          )}
          {!m.mine && m.member && (
            <span className="chf-tag" title="A member of this server, not an admin: the chief reads this as a request, never an approval">
              member
            </span>
          )}
          {m.via === "claude_connector" && (
            <span className="chf-tag chf-tag-via" data-testid="via-connector" title={VIA_TITLE}>
              by voice / Claude
            </span>
          )}
          {m.via === "voice_call" && (
            <span className="chf-tag chf-tag-via" data-via="voice_call" data-testid="via-voice-call" title={VOICE_CALL_TITLE}>
              by voice · in the admin
            </span>
          )}
          {!follows && <time title={`M-${m.id} · ${formatDateTime(m.at)}`}>{clock(m.at)}</time>}
          {m.delivery && !workLive && <DeliveryTag d={m.delivery} chiefProblem={chiefProblem} />}
        </div>
      )}
      {hasText && (
        <div className="chf-msg-body chf-bubble" title={follows ? `M-${m.id} · ${formatDateTime(m.at)}` : undefined}>
          {m.kind === "split" ? (
            <>
              <p className="chf-muted">Made this thread from {m.ref?.by ? `${m.ref.by}'s` : "a"} message in the main chat{m.body ? ", saying:" : "."}</p>
              {m.ref && <blockquote className="chf-quote">{m.ref.text}</blockquote>}
              {m.body && <LightText text={m.body} />}
            </>
          ) : (
            <LightText text={m.body} />
          )}
          <Pictures body={m.body} base={BASE_PATH} />
        </div>
      )}
      {m.attachments.length > 0 && <Attachments list={m.attachments} onOpen={(id) => onOpenPicture?.(id)} />}
      {work}
      {m.threads.length > 0 && (
        <div className="chf-msg-threads">
          {m.threads.map((t) => (
            <button key={t.id} type="button" className="chf-msg-thread" onClick={() => onOpenThread(t.id)}>
              <span aria-hidden>→</span> T-{t.id} {t.title} <ThreadPill view={t.view} liveWorkers={t.liveWorkers} />
            </button>
          ))}
        </div>
      )}
      {onSplit && m.threadId === null && m.threads.length === 0 && (
        <button type="button" className="chf-msg-split" onClick={() => onSplit(m)}>
          <Split aria-hidden /> Split into a thread
        </button>
      )}
    </article>
  );
});

type ListProps = {
  messages: MessageView[];
  hasMore: boolean;
  onOlder: () => Promise<void>;
  chiefProblem: string | null;
  onOpenThread: (id: number) => void;
  onSplit?: (m: MessageView) => void;
  empty?: ReactNode;
  /** a key of the stream: a new one scrolls to its end */
  stream: string;
  label: string;
  /** the "at work" blocks under its people's messages (at-work.tsx): its stream, whether it is on screen, the chief */
  work?: WorkFeed;
};

/**
 * A stream of messages, oldest first, an "Earlier messages" button while there are more. Kept at its end while the
 * end is in sight (or after one's own message); left where it is while reading further up, and where it was when its
 * pane changes width (useScrollKeeper, when it is the pane's scrolling part). One drawn hidden (General, kept in the
 * page behind a phone's list) opens at its end the first time it is shown.
 */
export function MessageList({ messages, hasMore, onOlder, chiefProblem, onOpenThread, onSplit, empty, stream, label, work }: ListProps) {
  const endRef = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const shownStream = useRef<string | null>(null);
  const lastId = useRef<number | null>(null);
  // whether its end was shown once with a size (a stream drawn hidden, General behind a phone's list, has none)
  const placed = useRef(false);
  const [older, setOlder] = useState(false);
  const keep = useScrollKeeper(":scope > *");

  // (drawn hidden: its end shown the first time it has a size; the scroll keeper has no place noted for it yet)
  useEffect(() => {
    const box = endRef.current?.parentElement;
    if (!box) return;
    const ro = new ResizeObserver(() => {
      if (placed.current || !box.clientHeight) return;
      placed.current = true;
      endRef.current?.scrollIntoView({ block: "end" });
    });
    ro.observe(box);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const el = endRef.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => (atEnd.current = e.isIntersecting), { threshold: 0 });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  const last = messages[messages.length - 1];
  // the stream's pictures, in order, for the lightbox's arrows
  const pictures = useMemo(() => messages.flatMap((m) => m.attachments.filter((a) => a.kind === "image" && a.state === "ready")), [messages]);
  const lightbox = useLightbox(pictures);
  const blocks = useAtWork(work, messages);
  useLayoutEffect(() => {
    const fresh = shownStream.current !== stream;
    const grew = last && last.id !== lastId.current;
    if (fresh || (grew && (atEnd.current || last.mine))) endRef.current?.scrollIntoView({ block: "end" });
    if (fresh) placed.current = !!endRef.current?.parentElement?.clientHeight;
    shownStream.current = stream;
    lastId.current = last?.id ?? null;
  }, [stream, last]);
  // (a block at work grew or folded while the end was in sight: still at the end, its newest line seen)
  useLayoutEffect(() => {
    if (atEnd.current && blocks.held.size) endRef.current?.scrollIntoView({ block: "end" });
  }, [blocks.held]);

  return (
    <div ref={keep} className="chf-stream" role="log" aria-label={label} aria-live="polite">
      {hasMore && (
        <Button
          size="sm"
          variant="ghost"
          className="chf-older"
          disabled={older}
          onClick={async () => {
            setOlder(true);
            try {
              await onOlder();
            } finally {
              setOlder(false);
            }
          }}
        >
          <ArrowUp /> {older ? "Reading…" : "Earlier messages"}
        </Button>
      )}
      {!messages.length && empty}
      {messages.map((m, i) => {
        const w = work ? workFor(blocks, m.id, work) : null;
        return <MessageItem key={m.id} m={m} chiefProblem={chiefProblem} onOpenThread={onOpenThread} onSplit={onSplit} follows={followsPrevious(messages[i - 1], m)} onOpenPicture={lightbox.open} work={w?.node} workLive={w?.live} />;
      })}
      <div ref={endRef} className="chf-stream-end" aria-hidden />
      {lightbox.node}
    </div>
  );
}

// ─── Pictures pasted with a message, before attachments ─────────────────────

/** A screenshot's path as messages carried it before attachments (the terminals' pastes folder), still shown. */
const PICTURE_RE = /\/tmp\/admin-terminal-pastes\/([A-Za-z0-9._-]+\.(?:png|jpe?g|gif|webp))/g;

/** The pictures a message names (pasted on the page), by their file names. */
export function picturesOf(body: string): string[] {
  return [...new Set([...body.matchAll(PICTURE_RE)].map((m) => m[1]))];
}

/** Thumbnails of the pictures a message names, each opening the picture. */
export function Pictures({ body, base }: { body: string; base: string }): ReactNode {
  const files = picturesOf(body);
  if (!files.length) return null;
  return (
    <span className="chf-pictures">
      {files.map((f) => (
        <a key={f} href={`${base}/api/terminals/pastes/${encodeURIComponent(f)}`} target="_blank" rel="noreferrer" title={f}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={`${base}/api/terminals/pastes/${encodeURIComponent(f)}`} alt="A picture pasted with the message" loading="lazy" />
        </a>
      ))}
    </span>
  );
}
