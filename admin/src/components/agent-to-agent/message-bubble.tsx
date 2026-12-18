"use client";

import { AlertTriangle, BellRing, Clock, Download, Eye, Inbox, Reply, Send } from "lucide-react";
import { useState } from "react";

import {
  clockOf,
  foldedText,
  isLong,
  matchParts,
  stepsOf,
  whenOf,
  type AgentState,
  type MessageView,
  type Step,
} from "@/lib/peers/threads-view";

// One message of an outside agent's thread with the Chief of Staff (agent-to-agent.tsx; its look in
// agent-to-agent.css, which the page imports). The text was neutralised on the server (threads.ts) and is drawn here
// as plain text only: a React text node in a pre-wrap block, never HTML, markdown or a link. message-bubble.test.ts
// renders it with a hostile body.

const STEP_ICON: Record<string, typeof Inbox> = { received: Inbox, told: BellRing, read: Eye, answered: Reply, sent: Send, fetched: Download };

function StepLine({ s }: { s: Step }) {
  const Icon = s.done ? (STEP_ICON[s.key] ?? Inbox) : s.tone === "warn" ? AlertTriangle : Clock;
  return (
    <span className="a2a-step" data-done={s.done} data-tone={s.tone}>
      <Icon aria-hidden />
      {s.words}
    </span>
  );
}

const fmtNumber = (n: number) => n.toLocaleString("en-GB");

/**
 * A message: who wrote it to whom, when, the text (folded past 700 characters or 14 lines, "Show all"), its way as far
 * as the data knows it (received, the chief told, read, answered; or sent, fetched), and on demand its id, its size as
 * received and the idempotency key the peer sent. `q` marks a search's matches (and shows the whole text).
 */
export function MessageBubble({
  m,
  agent,
  now,
  q,
}: {
  m: MessageView;
  agent: { name: string; state: AgentState; waiting: string | null };
  now: Date;
  q?: string;
}) {
  const [open, setOpen] = useState(false);
  const searching = !!q?.trim();
  const long = !searching && isLong(m.text);
  const shown = long && !open ? foldedText(m.text) : m.text;
  const peer = m.author === "peer";
  const steps = stepsOf(m, agent, now);
  return (
    <article className="a2a-msg" data-author={m.author} aria-label={`${peer ? `${agent.name} to the Chief of Staff` : `The Chief of Staff to ${agent.name}`}, ${whenOf(m.at, now)}`}>
      <header className="a2a-msg-head">
        <span className="a2a-msg-who">{peer ? agent.name : "Chief of Staff"}</span>
        <span className="a2a-msg-dir">{peer ? "to the chief" : `to ${agent.name}`}</span>
        <time className="a2a-msg-time" dateTime={m.at} title={new Date(m.at).toString()}>
          {clockOf(m.at)}
        </time>
      </header>
      <div className="a2a-msg-text">{searching ? matchParts(shown, q!).map((p, i) => (p.hit ? <mark key={i}>{p.text}</mark> : p.text)) : shown}</div>
      {long && (
        <button type="button" className="a2a-fold" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? "Show less" : `Show all (${fmtNumber(m.chars)} characters)`}
        </button>
      )}
      <footer className="a2a-steps">
        {steps.map((s) => (
          <StepLine key={s.key} s={s} />
        ))}
      </footer>
      <details className="a2a-details">
        <summary title={`Message #${m.id}: ${fmtNumber(m.chars)} characters, ${fmtNumber(m.bytes)} bytes${m.idempotencyKey ? `, idempotency key ${m.idempotencyKey}` : ""}`}>
          #{m.id} · details
        </summary>
        <dl>
          <dt>message</dt>
          <dd>#{m.id}</dd>
          <dt>size</dt>
          <dd>
            {fmtNumber(m.chars)} characters, {fmtNumber(m.bytes)} bytes{peer ? " as received" : ""}
          </dd>
          {peer && (
            <>
              <dt>idempotency key</dt>
              <dd>{m.idempotencyKey ?? "none sent"}</dd>
            </>
          )}
          <dt>{peer ? "received" : "sent"}</dt>
          <dd>{m.at}</dd>
          {peer && (
            <>
              <dt>chief told</dt>
              <dd>{m.toldAt ?? "not yet"}</dd>
            </>
          )}
          <dt>{peer ? "read by the chief" : `fetched by ${agent.name}`}</dt>
          <dd>{m.readAt ?? "not yet"}</dd>
          {peer && (
            <>
              <dt>answered</dt>
              <dd>{m.answeredBy ? `#${m.answeredBy.id}, ${m.answeredBy.at}` : "not yet"}</dd>
            </>
          )}
        </dl>
      </details>
    </article>
  );
}
