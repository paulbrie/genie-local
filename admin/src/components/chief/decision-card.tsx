"use client";

import {
  ArrowLeft, Ban, CheckCheck, CircleCheck, CircleEllipsis, CircleX, Clock3, CreditCard,
  GitCommitHorizontal, KeyRound, Mail, MessageSquareText, Pencil,
  Rocket, Send, ServerCog, TicketCheck, Trash2, Upload, UserPlus, type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { forwardRef } from "react";

import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Textarea } from "@/components/ui/textarea";
import type { DecisionView, EventView, OutcomeView } from "@/lib/chief/api";
import { isYesNo, LATER_CHOICES, LATER_LABEL, optionsOf, YES_VERB, type DecisionKind, type LaterChoice, type OutcomeKind } from "@/lib/chief/core";
import { formatDateTime } from "@/lib/format";

import "./chief.css";

/** "14 min", "2 h 10", "3 days": how long ago, short. */
export function ago(iso: string, now = Date.now()): string {
  const m = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60_000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h} h ${m % 60}` : `${h} h`;
  return `${Math.floor(h / 24)} days`;
}

/** "5 min ago", or "just now" (never "just now ago"). */
export function agoText(iso: string, now = Date.now()): string {
  const a = ago(iso, now);
  return a === "just now" ? a : `${a} ago`;
}

/** "17:44", or "Dec 17, 17:44" when it isn't today, in the viewer's time. */
export function clock(iso: string): string {
  const d = new Date(iso);
  const today = new Date().toDateString() === d.toDateString();
  return today
    ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

const KIND_ICON: Record<DecisionKind, LucideIcon> = {
  push: Upload,
  deploy: Rocket,
  send_email: Mail,
  key: KeyRound,
  delete: Trash2,
  server_setting: ServerCog,
  spend: CreditCard,
  start_worker: UserPlus,
  close_ticket: TicketCheck,
  other: CircleEllipsis,
};

const OUTCOME_ICON: Record<OutcomeKind, LucideIcon> = {
  committed: GitCommitHorizontal,
  pushed: Upload,
  deployed: Rocket,
  sent: Send,
  started: UserPlus,
  closed: TicketCheck,
  deleted: Trash2,
  changed: Pencil,
  done: CircleCheck,
  failed: CircleX,
  note: MessageSquareText,
};

function DecisionIcon({ icon: Icon, label, emphasis = false, action = false }: {
  icon: LucideIcon; label: string; emphasis?: boolean; action?: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger render={
        <span className="chf-decision-icon" role="img" aria-label={label}
          data-action={action ? "" : undefined} data-emphasis={emphasis ? "" : undefined} />
      }>
        <Icon aria-hidden />
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

export function KindChip({ kind, label, oneByOne }: { kind: DecisionKind; label: string; oneByOne: boolean }) {
  return <DecisionIcon icon={KIND_ICON[kind]} label={label} action emphasis={oneByOne} />;
}

export function OutcomePill({ outcome }: { outcome: OutcomeKind }) {
  return <DecisionIcon icon={OUTCOME_ICON[outcome]} label={outcome} emphasis={outcome === "failed"} />;
}

function deliveryMark(d: DecisionView, problem: string | null) {
  if (d.state === "done") return { icon: CircleCheck, label: "done" };
  if (d.state === "failed") return { icon: CircleX, label: "failed" };
  if (d.state === "withdrawn") return { icon: Ban, label: "withdrawn" };
  if (!d.answer) return { icon: Clock3, label: d.state };
  if (d.answer.delivery === "waiting") return { icon: Clock3, label: problem ? "waiting for the chief" : "being passed on" };
  if (d.answer.delivery === "told") return { icon: Send, label: "told the chief, not read yet" };
  return { icon: CheckCheck, label: "the chief has it" };
}

export function hasChiefIt(d: DecisionView, chiefProblem: string | null): boolean {
  return deliveryMark(d, chiefProblem).label === "the chief has it";
}

export function DeliveryPill({ d, chiefProblem }: { d: DecisionView; chiefProblem: string | null }) {
  return <DecisionIcon {...deliveryMark(d, chiefProblem)} emphasis={d.state === "failed"} />;
}

function Section({ label, text }: { label: string; text: string | null }) {
  if (!text) return null;
  return (
    <div className="chf-plain">
      <h3 className="chf-h">{label}</h3>
      <p className="chf-text">{text}</p>
    </div>
  );
}

function historyLine(e: EventView): { what: string; text?: string | null } | null {
  switch (e.type) {
    case "question":
      return { what: `${e.by ?? "Someone"} asked`, text: e.body };
    case "later":
      return { what: `${e.by ?? "Someone"} put it off until ${e.until ? formatDateTime(e.until) : "later"}`, text: e.body };
    case "merged":
      return { what: "Asked again", text: e.body ? `It was: ${e.body}` : null };
    case "outcome":
      return { what: `${e.outcome ?? "note"}${e.ref ? ` · ${e.ref}` : ""}`, text: e.body };
    case "withdrawn":
      return { what: "Withdrawn by the chief", text: e.body };
    case "answer":
      return { what: `${e.by ?? "Someone"} answered ${e.option ?? ""}`, text: e.body };
    default:
      return null;
  }
}

export type CardProps = {
  d: DecisionView;
  admin: boolean;
  busy: boolean;
  chiefProblem: string | null;
  /** someone else's answer came while this was on screen */
  notice: string | null;
  comment: string;
  onComment: (v: string) => void;
  asking: boolean;
  onAsking: (v: boolean) => void;
  onAnswer: (option: string) => void;
  onAsk: () => void;
  onLater: (choice: LaterChoice) => void;
  onBack: () => void;
  outcomes: OutcomeView[];
  onPick: (n: number) => void;
  /** open the thread it belongs to (the chat tab) */
  onOpenThread?: (id: number) => void;
};

/** A decision in full, its answer buttons (an admin's), what became of it, and what the last answers did. */
export const DecisionCard = forwardRef<HTMLTextAreaElement, CardProps>(function DecisionCard(p, commentRef) {
  const { d } = p;
  const options = optionsOf(d.options);
  const yesNo = isYesNo(d.options);
  const open = d.state === "open" || d.state === "snoozed";
  const history = d.events.filter((e) => e.type !== "answer").map((e) => ({ e, line: historyLine(e) })).filter((x) => x.line);

  return (
    <article className="chf-card" aria-label={`Decision D-${d.number}`}>
      <Button variant="ghost" size="sm" className="chf-back" onClick={p.onBack}>
        <ArrowLeft /> All decisions
      </Button>
      <div className="chf-card-top">
        <span className="chf-mono">D-{d.number}</span>
        <KindChip kind={d.kind} label={d.kindLabel} oneByOne={d.oneByOne} />
        {d.project && (
          <Link className="chf-link chf-muted" href={d.ticket ? `/projects/${encodeURIComponent(d.project)}/tasks?task=${d.ticket}` : `/projects/${encodeURIComponent(d.project)}`}>
            {d.project}
            {d.ticket ? ` · #${d.ticket}` : ""}
          </Link>
        )}
        {!d.project && d.ticket ? <span className="chf-muted">ticket #{d.ticket}</span> : null}
        {d.subject && <span className="chf-muted">· {d.subject}</span>}
        {d.threadId && p.onOpenThread && (
          <button type="button" className="chf-link chf-muted" onClick={() => p.onOpenThread?.(d.threadId!)}>
            in thread T-{d.threadId}
          </button>
        )}
        <span className="chf-card-age" title={formatDateTime(d.askedAt)}>
          asked {agoText(d.askedAt)}
        </span>
      </div>
      <h2 className="chf-card-title">{d.title}</h2>
      {p.notice && <p className="chf-notice">{p.notice}</p>}
      {d.context && <p className="chf-text">{d.context}</p>}
      {(d.ifYes || d.ifNo) && (
        <div className="chf-pair">
          <div className="chf-box">
            <Section label={yesNo ? "If yes" : `If ${options[0]}`} text={d.ifYes ?? "—"} />
          </div>
          <div className="chf-box">
            <Section label={yesNo ? "If no" : "Otherwise"} text={d.ifNo ?? "—"} />
          </div>
        </div>
      )}
      {(d.checked || d.notChecked) && (
        <div className="chf-pair">
          <Section label="Checked" text={d.checked ?? "—"} />
          <Section label="Not checked" text={d.notChecked ?? "—"} />
        </div>
      )}
      <div className="chf-facts">
        {d.risk && (
          <span>
            <span className="chf-fact-label">Risk</span> {d.risk}
          </span>
        )}
        {d.waitingOn && (
          <span>
            <span className="chf-fact-label">Waiting on it</span> {d.waitingOn}
          </span>
        )}
        {d.timesAsked > 1 && (
          <span className="chf-muted">
            Asked {d.timesAsked} times, last at {clock(d.lastAskedAt)}: merged here, one decision.
          </span>
        )}
        {d.state === "snoozed" && d.snoozedUntil && <span className="chf-muted">Put off until {formatDateTime(d.snoozedUntil)}; it can be answered now all the same.</span>}
      </div>

      {d.answer && (
        <div className="chf-answered">
          <div className="chf-answered-line">
            <strong>{d.answer.option}</strong>
            <span className="chf-muted">
              by {d.answer.by}, {clock(d.answer.at)}
            </span>
            <DeliveryPill d={d} chiefProblem={p.chiefProblem} />
          </div>
          {d.answer.comment && <p className="chf-quote">{d.answer.comment}</p>}
          {d.state === "answered" && (
            <span className="chf-muted">
              {d.answer.delivery === "waiting"
                ? `Recorded. ${p.chiefProblem ?? "It's being passed to the chief."}`
                : "Recorded and passed to the chief, which carries it out and records what came of it below."}
            </span>
          )}
          {d.withdrawnWhy && <span className="chf-muted">Withdrawn: {d.withdrawnWhy}</span>}
        </div>
      )}
      {!d.answer && d.state === "withdrawn" && <p className="chf-readonly">Withdrawn by the chief{d.withdrawnWhy ? `: ${d.withdrawnWhy}` : "."}</p>}

      {/* the buttons, sticky at the foot of the screen on a phone (last in the card there), and the comment */}
      {open &&
        (p.admin ? (
          <>
            <div className="chf-answer">
              <div className="chf-actions">
                {options.map((o, i) => (
                  <Button
                    key={o}
                    className="chf-actions-big"
                    variant={yesNo && i === 0 ? "default" : "outline"}
                    disabled={p.busy}
                    onClick={() => p.onAnswer(o)}
                  >
                    {yesNo && i === 0 ? `Yes, ${YES_VERB[d.kind]}` : o}
                    {yesNo && <kbd className="chf-kbd">{i === 0 ? "Y" : "N"}</kbd>}
                    {!yesNo && i < 9 && <kbd className="chf-kbd">{i + 1}</kbd>}
                  </Button>
                ))}
                <Button className="chf-actions-big" variant={p.asking ? "secondary" : "outline"} disabled={p.busy} onClick={() => p.onAsking(!p.asking)} aria-pressed={p.asking}>
                  Ask <kbd className="chf-kbd">A</kbd>
                </Button>
                <span className="chf-later" role="group" aria-label="Later">
                  <span className="chf-later-label">Later</span>
                  {LATER_CHOICES.map((c) => (
                    <Button key={c} size="sm" variant="ghost" disabled={p.busy} onClick={() => p.onLater(c)}>
                      {LATER_LABEL[c]}
                      {c === "1h" && <kbd className="chf-kbd">L</kbd>}
                    </Button>
                  ))}
                </span>
                <span className="chf-keys">
                  <kbd className="chf-kbd">J</kbd>
                  <kbd className="chf-kbd">K</kbd> move
                </span>
              </div>
            </div>
            <div className="chf-comment">
              <label htmlFor="chf-comment" className="chf-comment-label">
                {p.asking ? "Your question for the chief (the decision stays open)" : "Answer with a comment (optional; it goes to the chief with the answer)"}
              </label>
              <Textarea
                id="chf-comment"
                ref={commentRef}
                rows={2}
                value={p.comment}
                maxLength={2000}
                onChange={(e) => p.onComment(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") (e.target as HTMLTextAreaElement).blur();
                  if (p.asking && e.key === "Enter" && (e.metaKey || e.ctrlKey)) p.onAsk();
                }}
                placeholder={p.asking ? "Why now? What would a No cost?" : yesNo ? "Yes, but squash it into one commit" : ""}
              />
              {p.asking && (
                <div>
                  <Button size="sm" disabled={p.busy || !p.comment.trim()} onClick={p.onAsk}>
                    Send the question
                  </Button>
                </div>
              )}
            </div>
          </>
        ) : (
          <p className="chf-readonly">Only this server&apos;s admins answer decisions. You see it as they do; the answer buttons are theirs.</p>
        ))}

      {history.length > 0 && (
        <div className="chf-facts">
          <h3 className="chf-h">What happened to it</h3>
          <ul className="chf-history">
            {history.map(({ e, line }) => (
              <li key={e.id} className="chf-history-item">
                <span className="chf-history-when" title={formatDateTime(e.at)}>
                  {clock(e.at)}
                </span>
                {e.type === "outcome" && e.outcome ? <OutcomePill outcome={e.outcome} /> : null}
                <span>{e.type === "outcome" ? (e.ref ? <span className="chf-mono">{e.ref}</span> : null) : line!.what}</span>
                {line!.text && <span className={e.type === "outcome" ? "" : "chf-quote"}>{line!.text}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      <LastOutcomes outcomes={p.outcomes} onPick={p.onPick} />
    </article>
  );
});

/** "What your last answers did": the latest outcomes the chief recorded, newest first. */
export function LastOutcomes({ outcomes, onPick }: { outcomes: OutcomeView[]; onPick: (n: number) => void }) {
  return (
    <section className="chf-outcomes" aria-label="What your last answers did">
      <h3 className="chf-h">What your last answers did</h3>
      {outcomes.length === 0 ? (
        <p className="chf-none">Nothing recorded yet. The chief records each outcome (pushed, deployed, sent, failed) once it has acted.</p>
      ) : (
        outcomes.map((o, i) => (
          <div key={`${o.number}-${i}`} className="chf-outcome">
            <OutcomePill outcome={o.outcome} />
            <button type="button" className="chf-outcome-text" onClick={() => onPick(o.number)} title={o.title}>
              {o.text || o.title}
              <span className="chf-muted"> · D-{o.number}</span>
            </button>
            <span className="chf-outcome-ref" title={formatDateTime(o.at)}>
              {o.ref ? `${o.ref} · ` : ""}
              {clock(o.at)}
            </span>
          </div>
        ))
      )}
    </section>
  );
}
