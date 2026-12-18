"use client";

import { ArrowUp, ChevronRight, Split } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import type { MessageView, ThreadLink } from "@/lib/chief/chat-api";
import { THREAD_LABEL, type MessageDelivery, type ThreadView } from "@/lib/chief/chat-core";
import { BASE_PATH } from "@/lib/config";
import { formatDateTime } from "@/lib/format";

import { clock } from "./decision-card";
import { LightText } from "./light-text";
import "./chief-chat.css";

const VIEW_TONE: Record<ThreadView, string> = { needs_you: "need", working: "work", done: "done", closed: "idle" };

/** A thread's state as a pill: needs you (red), working (amber), done (green), closed (grey). */
export function ThreadPill({ view, text }: { view: ThreadView; text?: string }) {
  return (
    <span className="chf-pill" data-tone={VIEW_TONE[view]}>
      {text ?? THREAD_LABEL[view]}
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
    <span className="chf-pill chf-pill-sm" data-tone={w.tone}>
      {w.text}
    </span>
  );
}

/** The chief's card in the main chat pointing into a thread it opened, with the thread's state now. */
export function PointerCard({ t, at, onOpen }: { t: ThreadLink & { line: string; badge: string }; at: string; onOpen: (id: number) => void }) {
  return (
    <button type="button" className="chf-pointer" onClick={() => onOpen(t.id)} title={`Thread T-${t.id}, opened ${formatDateTime(at)}`}>
      <ThreadPill view={t.view} />
      <span className="chf-pointer-text">
        <strong>{t.title}</strong>
        {t.line && <span className="chf-muted"> · {t.line}</span>}
      </span>
      <ChevronRight className="chf-pointer-go" aria-hidden />
    </button>
  );
}

type ItemProps = {
  m: MessageView;
  chiefProblem: string | null;
  onOpenThread: (id: number) => void;
  /** make a thread of a main-chat message (anyone) */
  onSplit?: (m: MessageView) => void;
};

/** One message: who and when, where it is with the chief, its text in markdown-light, the threads made of it. */
export function MessageItem({ m, chiefProblem, onOpenThread, onSplit }: ItemProps) {
  if (m.kind === "event") {
    return (
      <p className="chf-msg-event" data-testid="chat-event">
        <time title={formatDateTime(m.at)}>{clock(m.at)}</time> · {m.body}
      </p>
    );
  }
  if (m.kind === "pointer" && m.refThread) {
    return (
      <div className="chf-msg" data-author="chief" data-kind="pointer">
        <div className="chf-msg-head">
          <span className="chf-msg-who">Chief of Staff</span>
          <span className="chf-muted">opened a thread</span>
          <time title={`M-${m.id} · ${formatDateTime(m.at)}`}>{clock(m.at)}</time>
        </div>
        <PointerCard t={m.refThread} at={m.at} onOpen={onOpenThread} />
      </div>
    );
  }
  const who = m.author === "chief" ? "Chief of Staff" : (m.by ?? "someone");
  return (
    <article className="chf-msg" data-author={m.author} data-mine={m.mine ? "" : undefined} data-testid="chat-message" aria-label={`${who}, ${clock(m.at)}`}>
      <div className="chf-msg-head">
        <span className="chf-msg-who">{m.mine ? `${who} (you)` : who}</span>
        {m.member && (
          <span className="chf-tag" title="A member of this server, not an admin: the chief reads this as a request, never an approval">
            member
          </span>
        )}
        <time title={`M-${m.id} · ${formatDateTime(m.at)}`}>{clock(m.at)}</time>
        {m.delivery && <DeliveryTag d={m.delivery} chiefProblem={chiefProblem} />}
      </div>
      <div className="chf-msg-body">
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
      {m.threads.length > 0 && (
        <div className="chf-msg-threads">
          {m.threads.map((t) => (
            <button key={t.id} type="button" className="chf-msg-thread" onClick={() => onOpenThread(t.id)}>
              <span aria-hidden>→</span> T-{t.id} {t.title} <ThreadPill view={t.view} />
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
}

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
};

/**
 * A stream of messages, oldest first, an "Earlier messages" button while there are more. Kept at its end while the
 * end is in sight (or after one's own message); left where it is while reading further up.
 */
export function MessageList({ messages, hasMore, onOlder, chiefProblem, onOpenThread, onSplit, empty, stream, label }: ListProps) {
  const endRef = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const shownStream = useRef<string | null>(null);
  const lastId = useRef<number | null>(null);
  const [older, setOlder] = useState(false);

  useEffect(() => {
    const el = endRef.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => (atEnd.current = e.isIntersecting), { threshold: 0 });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  const last = messages[messages.length - 1];
  useLayoutEffect(() => {
    const fresh = shownStream.current !== stream;
    const grew = last && last.id !== lastId.current;
    if (fresh || (grew && (atEnd.current || last.mine))) endRef.current?.scrollIntoView({ block: "end" });
    shownStream.current = stream;
    lastId.current = last?.id ?? null;
  }, [stream, last]);

  return (
    <div className="chf-stream" role="log" aria-label={label} aria-live="polite">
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
      {messages.map((m) => (
        <MessageItem key={m.id} m={m} chiefProblem={chiefProblem} onOpenThread={onOpenThread} onSplit={onSplit} />
      ))}
      <div ref={endRef} className="chf-stream-end" aria-hidden />
    </div>
  );
}

// ─── Pictures pasted with a message ─────────────────────────────────────────

/** A screenshot's path as a message carries it (keepPicture's folder). */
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
