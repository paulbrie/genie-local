"use client";

import { SquareTerminal } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { Wisp } from "@/components/brand/wisp";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { DecisionView, ItemResult, PageData } from "@/lib/chief/api";
import { describeItem, isYesNo, optionsOf, parseBatch, yesToAll, type AnswerItem, type AnswerVia, type LaterChoice, LATER_LABEL } from "@/lib/chief/core";
import { confirmDialog } from "@/lib/ask";
import { BASE_PATH } from "@/lib/config";
import { formatDateTime } from "@/lib/format";
import { useIsMobile } from "@/lib/use-is-mobile";
import { CHIEF_WAITING_EVENT } from "@/lib/use-nav-badges";
import { openTerminal } from "@/store/terminals";

import { ago, DecisionCard, DeliveryPill, KindChip, LastOutcomes } from "./decision-card";
import "./chief.css";

/** How often the page asks again while it's on screen (and at once after an answer, and when the tab comes back). */
const POLL_MS = 5_000;

type Ready = Extract<PageData, { ready: true }>;

/** The chief's state as its pill says it. */
function chiefPill(c: Ready["chief"]): { tone: string; text: string } {
  if (!c.name) return { tone: "need", text: "no chief" };
  if (!c.status) return { tone: "need", text: "not reachable" };
  if (c.status === "claude-working") return { tone: "work", text: "working" };
  if (c.status === "claude-background") return { tone: "work", text: "idle · work in the background" };
  if (c.status === "claude-input") return { tone: "need", text: "waiting on a prompt" };
  if (c.status === "claude-idle") return { tone: "idle", text: "idle" };
  return { tone: "need", text: "not running Claude" };
}

/**
 * The Chief of Staff page (/chief), step 1: the decisions it asks for. The queue (oldest first), the decision picked in
 * full with its answer buttons (an admin's; others see it read-only), the typed batch, "Yes to all" for the kinds a
 * batch may answer, what the last answers did. Asks /api/chief every 5 s while on screen. Answers are records the chief
 * is told of by one fixed line in its terminal; the page runs nothing (src/lib/chief).
 */
export function ChiefPage() {
  const [data, setData] = useState<PageData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [view, setView] = useState<"list" | "card">("list");
  const [comment, setComment] = useState("");
  const [asking, setAsking] = useState(false);
  const [batch, setBatch] = useState("");
  const [batchLeft, setBatchLeft] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // the decisions answered from this tab (so their change isn't said to be someone else's)
  const mine = useRef(new Set<number>());
  // what the last read showed, and the decision picked then (null: the first waiting one)
  const shown = useRef<{ data: PageData | null; selected: number | null }>({ data: null, selected: null });
  const commentRef = useRef<HTMLTextAreaElement>(null);
  // (one column below lg: the list, or the card)
  const mobile = useIsMobile("(max-width: 1023px)");
  const [tick, setTick] = useState(0);
  /** Read again now (after an answer). */
  const load = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let active = true;
    const run = async () => {
      let next: PageData;
      try {
        const res = await fetch(`${BASE_PATH}/api/chief`, { cache: "no-store" });
        if (!res.ok) {
          if (active) setError(res.status === 401 ? "Signed out: sign in again." : `The page couldn't be read (${res.status}).`);
          return;
        }
        next = (await res.json()) as PageData;
      } catch {
        if (active) setError("The admin can't be reached right now; trying again.");
        return;
      }
      if (!active) return;
      // Someone else answered the decision on screen while it was looked at: it stays on screen and says so (theirs
      // stands; an answer from here would be refused anyway).
      const was = shown.current;
      const before = was.data?.ready ? was.data.decisions : [];
      const onScreen = before.find((d) => d.number === was.selected) ?? before.find((d) => d.state === "open");
      const nowThere = onScreen && next.ready ? next.decisions.find((d) => d.number === onScreen.number) : undefined;
      let selectedNow = was.selected;
      if (onScreen && (onScreen.state === "open" || onScreen.state === "snoozed") && nowThere?.answer && !mine.current.has(nowThere.number)) {
        selectedNow = nowThere.number;
        setSelected(nowThere.number);
        setNotice(
          `${nowThere.answer.by} answered this while you were looking: ${nowThere.answer.option}, at ${new Date(nowThere.answer.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}. Theirs stands.`,
        );
      }
      shown.current = { data: next, selected: selectedNow };
      setData(next);
      setError(null);
      // the sidebar's count, at once rather than at its next poll
      if (next.ready) window.dispatchEvent(new CustomEvent(CHIEF_WAITING_EVENT, { detail: next.decisions.filter((d) => d.state === "open").length }));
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
  }, [tick]);

  const ready = data?.ready ? data : null;
  const decisions = useMemo(() => ready?.decisions ?? [], [ready]);
  const groups = useMemo(() => {
    const waiting = decisions.filter((d) => d.state === "open");
    const later = decisions.filter((d) => d.state === "snoozed");
    const withChief = decisions.filter((d) => d.state === "answered");
    const closed = decisions.filter((d) => d.state === "done" || d.state === "failed" || d.state === "withdrawn").sort((a, b) => (b.closedAt ?? "").localeCompare(a.closedAt ?? ""));
    return { waiting, later, withChief, closed, order: [...waiting, ...later, ...withChief, ...closed] };
  }, [decisions]);
  const current = groups.order.find((d) => d.number === selected) ?? groups.waiting[0] ?? groups.order[0] ?? null;
  const admin = !!data?.me.admin;
  const problem = ready?.chief.problem ?? null;

  /** Show a decision (in the card; on a phone, the card in place of the list). */
  const select = useCallback((n: number | null) => {
    setSelected(n);
    shown.current.selected = n;
    setComment("");
    setAsking(false);
    setNotice(null);
  }, []);
  const pick = useCallback(
    (n: number) => {
      select(n);
      setView("card");
    },
    [select],
  );

  const move = useCallback(
    (step: number) => {
      const list = groups.order;
      if (!list.length) return;
      const i = current ? list.findIndex((d) => d.number === current.number) : -1;
      const next = list[Math.min(list.length - 1, Math.max(0, i + step))];
      if (next) {
        pick(next.number);
        document.getElementById(`chf-row-${next.number}`)?.scrollIntoView({ block: "nearest" });
      }
    },
    [groups.order, current, pick],
  );

  /**
   * Send answers; the results come back per decision (first answer wins), with why the chief can't be told now (null:
   * it's being told).
   */
  const send = useCallback(
    async (via: AnswerVia, items: AnswerItem[]): Promise<{ results: ItemResult[]; waitsFor: string | null } | null> => {
      setBusy(true);
      try {
        const res = await fetch(`${BASE_PATH}/api/chief/answers`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ via, items, tzOffset: new Date().getTimezoneOffset() }),
        });
        const json = (await res.json().catch(() => ({}))) as { results?: ItemResult[]; waitsFor?: string | null; error?: string };
        if (!res.ok || !json.results) {
          toast.error(json.error ?? `Not recorded (${res.status}).`);
          return null;
        }
        for (const r of json.results) if (r.ok) mine.current.add(r.number);
        return { results: json.results, waitsFor: json.waitsFor ?? null };
      } catch {
        toast.error("Not sent: the admin can't be reached. Nothing was recorded.");
        return null;
      } finally {
        setBusy(false);
        load();
      }
    },
    [load],
  );

  const after = (d: DecisionView, sent: { results: ItemResult[] } | null, done: string) => {
    const r = sent?.results[0];
    if (!r) return;
    if (!r.ok) {
      toast.error(r.message ?? "Not recorded.");
      return;
    }
    toast.success(done);
    setComment("");
    setAsking(false);
    // on to the next one waiting
    const next = groups.waiting.find((x) => x.number > d.number) ?? groups.waiting.find((x) => x.number !== d.number);
    if (next) select(next.number);
  };

  const answer = async (d: DecisionView, option: string) => {
    const sent = await send("card", [{ number: d.number, act: "answer", option, ...(comment.trim() ? { comment: comment.trim() } : {}) }]);
    after(d, sent, `D-${d.number}: ${option}. Recorded${sent?.waitsFor ? "; it waits for the chief" : ", and the chief is told"}.`);
  };
  const ask = async (d: DecisionView) => {
    if (!comment.trim()) {
      setAsking(true);
      commentRef.current?.focus();
      return;
    }
    const sent = await send("card", [{ number: d.number, act: "ask", comment: comment.trim() }]);
    after(d, sent, `Your question on D-${d.number} ${sent?.waitsFor ? "waits for the chief" : "goes to the chief"}; the decision stays open.`);
  };
  const later = async (d: DecisionView, choice: LaterChoice) => {
    const sent = await send("card", [{ number: d.number, act: "later", later: choice }]);
    after(d, sent, `D-${d.number} put off (${LATER_LABEL[choice]}).`);
  };

  // The keyboard: j/k move, y/n answer Yes/No (1–9 a choice's options), a asks, l puts off an hour. Not while typing,
  // nor in a terminal or a dialog. A one-by-one kind's Yes by key asks first.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest?.("input, textarea, select, [contenteditable='true'], .xterm, [role='dialog'], [role='alertdialog']")) return;
      const key = e.key.toLowerCase();
      if (key === "j" || key === "arrowdown") {
        if (key === "arrowdown" && t?.closest?.(".chf-card-wrap")) return;
        e.preventDefault();
        move(1);
        return;
      }
      if (key === "k" || key === "arrowup") {
        if (key === "arrowup" && t?.closest?.(".chf-card-wrap")) return;
        e.preventDefault();
        move(-1);
        return;
      }
      const d = current;
      if (!d || !admin || busy || (d.state !== "open" && d.state !== "snoozed")) return;
      const options = optionsOf(d.options);
      let option: string | null = null;
      if (isYesNo(d.options) && (key === "y" || key === "n")) option = key === "y" ? "Yes" : "No";
      else if (!isYesNo(d.options) && /^[1-9]$/.test(key) && options[Number(key) - 1]) option = options[Number(key) - 1];
      if (option) {
        e.preventDefault();
        void (async () => {
          if (d.oneByOne && !(await confirmDialog(`${option} to D-${d.number}: "${d.title}"?`, { title: `Answer this ${d.kindLabel}?`, confirmLabel: option }))) return;
          await answer(d, option!);
        })();
      } else if (key === "a") {
        e.preventDefault();
        setAsking(true);
        setTimeout(() => commentRef.current?.focus(), 0);
      } else if (key === "l") {
        e.preventDefault();
        void later(d, "1h");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // The typed batch's preview: what each entry will do, and what's left out and why.
  const answerable = useMemo(
    () => decisions.map((d) => ({ number: d.number, kind: d.kind, title: d.title, options: d.options, state: d.state === "snoozed" ? ("open" as const) : d.state })),
    [decisions],
  );
  const plan = useMemo(() => (batch.trim() ? parseBatch(batch, answerable) : null), [batch, answerable]);
  const all = useMemo(() => yesToAll(answerable.map((a) => ({ ...a, snoozed: decisions.find((d) => d.number === a.number)?.state === "snoozed" }))), [answerable, decisions]);

  const sendBatch = async () => {
    if (!plan?.items.length) return;
    const sent = await send("batch", plan.items);
    if (!sent) return;
    const { results } = sent;
    const ok = results.filter((r) => r.ok).length;
    const refused = results.filter((r) => !r.ok);
    if (ok) toast.success(`${ok} answer${ok === 1 ? "" : "s"} recorded${sent.waitsFor ? "; they wait for the chief" : ", and the chief is told"}.`);
    setBatchLeft(refused.map((r) => r.message ?? `D-${r.number}: not recorded`));
    if (!refused.length) setBatch("");
  };

  const sendAll = async () => {
    if (!all.take.length) return;
    const lines = all.take.map((d) => `D-${d.number} ${d.title}`).join("\n");
    const leftOut = all.left.length ? `\n\nLeft out, answered one by one on their cards: ${all.left.map((d) => `D-${d.number}`).join(", ")}.` : "";
    if (!(await confirmDialog(`Yes to:\n${lines}${leftOut}`, { title: `Yes to all ${all.take.length}?`, confirmLabel: `Yes to ${all.take.length}` }))) return;
    const sent = await send(
      "all",
      all.take.map((d) => ({ number: d.number, act: "answer" as const, option: "Yes" })),
    );
    if (!sent) return;
    const { results } = sent;
    const ok = results.filter((r) => r.ok).length;
    toast.success(`Yes to ${ok}${results.length > ok ? `; ${results.length - ok} not recorded (answered meanwhile)` : ""}${sent.waitsFor ? "; they wait for the chief" : ""}.`);
  };

  const pill = ready ? chiefPill(ready.chief) : null;
  const chiefName = ready?.chief.name ?? null;

  if (!data) {
    return <main className="chf">{error ? <p className="chf-loading">{error}</p> : <p className="chf-loading">Reading the decisions…</p>}</main>;
  }

  const row = (d: DecisionView, dim = false) => (
    <li key={d.number}>
      <div
        id={`chf-row-${d.number}`}
        role="button"
        tabIndex={0}
        className="chf-row"
        data-selected={current?.number === d.number ? "" : undefined}
        data-dim={dim ? "" : undefined}
        aria-current={current?.number === d.number ? "true" : undefined}
        onClick={() => pick(d.number)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            pick(d.number);
          }
        }}
      >
        <span className="chf-num">{d.number}</span>
        <span className="chf-row-main">
          <span className="chf-row-title">{d.title}</span>
          <span className="chf-row-meta">
            <KindChip kind={d.kind} label={d.kindLabel} oneByOne={d.oneByOne} />
            {d.project && <span>{d.project}</span>}
            <span title={formatDateTime(d.askedAt)}>{ago(d.askedAt)}</span>
            {d.timesAsked > 1 && <span title={`Asked ${d.timesAsked} times: merged into one`}>· asked ×{d.timesAsked}</span>}
            {d.state === "snoozed" && d.snoozedUntil && <span>· until {new Date(d.snoozedUntil).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}</span>}
            {d.questionsWaiting > 0 && <span>· {d.questionsWaiting} question{d.questionsWaiting === 1 ? "" : "s"} for the chief</span>}
            {d.answer && (
              <>
                <span>
                  · {d.answer.option} by {d.answer.by}
                </span>
                <DeliveryPill d={d} chiefProblem={problem} />
              </>
            )}
            {!d.answer && d.state === "withdrawn" && <DeliveryPill d={d} chiefProblem={problem} />}
          </span>
        </span>
        {admin && d.state === "open" && isYesNo(d.options) && !d.oneByOne && (
          <span className="chf-row-quick" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
            <Button size="xs" variant="outline" disabled={busy} onClick={() => void answer(d, "Yes")} aria-label={`Yes to D-${d.number}`}>
              Yes
            </Button>
            <Button size="xs" variant="outline" disabled={busy} onClick={() => void answer(d, "No")} aria-label={`No to D-${d.number}`}>
              No
            </Button>
          </span>
        )}
      </div>
    </li>
  );

  return (
    <main className="chf" data-testid="chief-page">
      <header className="chf-head">
        <h1 className="chf-title">Chief of Staff</h1>
        {pill && (
          <span className="chf-pill" data-tone={pill.tone} title={chiefName ? `Its terminal: ${chiefName}` : undefined}>
            {pill.text}
          </span>
        )}
        <span className="chf-pill" data-tone={groups.waiting.length ? "need" : "idle"}>
          {groups.waiting.length} waiting
        </span>
        <span className="chf-head-note">Answers reach the chief as records, never as typed text</span>
        <span className="chf-head-actions">
          <Button size="sm" variant="outline" disabled={!chiefName} onClick={() => chiefName && openTerminal(chiefName)} title={chiefName ? `Open "${chiefName}" in the terminal dock` : "No Chief of Staff terminal"}>
            <SquareTerminal /> Open terminal
          </Button>
        </span>
      </header>

      <div className="chf-notes">
        {error && <p className="chf-banner" data-tone="warn">{error}</p>}
        {!data.ready && <p className="chf-banner" data-tone="warn">{data.message}</p>}
        {ready && (problem || ready.delivery.waiting > 0) && (problem || ready.delivery.error) && (
          <div className="chf-banner" data-tone="warn" role="status">
            <span className="chf-banner-text">
              {problem}
              {ready.delivery.waiting > 0 && ` ${ready.delivery.waiting} answer${ready.delivery.waiting === 1 ? "" : "s"} or question${ready.delivery.waiting === 1 ? "" : "s"} wait${ready.delivery.waiting === 1 ? "s" : ""} for it.`}
            </span>
            {chiefName && (
              <Button size="sm" variant="outline" onClick={() => openTerminal(chiefName)}>
                Open its terminal
              </Button>
            )}
          </div>
        )}
        {ready && !admin && (
          <p className="chf-banner" data-tone="info">
            You see the decisions as the admins do. Only this server&apos;s admins answer them.
          </p>
        )}
      </div>
      <p className="chf-promise">
        A Yes is recorded and passed to the chief, which carries it out and records what came of it. This page runs nothing and holds no credentials.
      </p>

      {ready && (
        <div className="chf-body">
          <section className="chf-queue" aria-label="Decisions" data-hide-phone={mobile && view === "card" && current ? "" : undefined}>
            <div className="chf-queue-scroll">
              <div className="chf-section-head">
                <h2 className="chf-h">Waiting for an answer · {groups.waiting.length}</h2>
                <span className="chf-section-note">oldest first</span>
              </div>
              {groups.waiting.length ? (
                <ul className="chf-list">{groups.waiting.map((d) => row(d))}</ul>
              ) : (
                <div className="chf-empty">
                  <Wisp size={44} title="" />
                  <div>
                    <p className="chf-empty-title">Nothing waits for you.</p>
                    <p className="chf-section-note">When the chief needs a yes (a push, a deploy, a mail, a key) or a choice, it shows here.</p>
                  </div>
                </div>
              )}
              {groups.later.length > 0 && (
                <>
                  <div className="chf-section-head">
                    <h2 className="chf-h">Put off · {groups.later.length}</h2>
                  </div>
                  <ul className="chf-list">{groups.later.map((d) => row(d, true))}</ul>
                </>
              )}
              {groups.withChief.length > 0 && (
                <>
                  <div className="chf-section-head">
                    <h2 className="chf-h">Answered, with the chief · {groups.withChief.length}</h2>
                  </div>
                  <ul className="chf-list">{groups.withChief.map((d) => row(d, true))}</ul>
                </>
              )}
              {groups.closed.length > 0 && (
                <>
                  <div className="chf-section-head">
                    <h2 className="chf-h">Closed lately · {groups.closed.length}</h2>
                    <span className="chf-section-note">last 48 h</span>
                  </div>
                  <ul className="chf-list">{groups.closed.map((d) => row(d, true))}</ul>
                </>
              )}
              {mobile && <LastOutcomesBlock ready={ready} onPick={pick} />}
            </div>

            {admin && (groups.waiting.length > 0 || groups.later.length > 0) && (
              <div className="chf-batch">
                <label htmlFor="chf-batch" className="chf-batch-label">
                  Answer several at once, by their numbers (deploys, mails, keys, deletes, settings and spending go one by one, on their cards)
                </label>
                <Input
                  id="chf-batch"
                  className="chf-batch-input"
                  value={batch}
                  onChange={(e) => {
                    setBatch(e.target.value);
                    setBatchLeft([]);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && plan?.items.length) void sendBatch();
                    if (e.key === "Escape") (e.target as HTMLInputElement).blur();
                  }}
                  placeholder={`${groups.waiting[0]?.number ?? 1} yes, ${groups.waiting[1]?.number ?? 2} no: not yet, ${groups.waiting[2]?.number ?? 3} later`}
                  autoComplete="off"
                  spellCheck={false}
                />
                {plan && (
                  <ul className="chf-preview" aria-label="What it will do">
                    {plan.items.map((i) => (
                      <li key={`i${i.number}`}>{describeItem(i, answerable.find((a) => a.number === i.number))}</li>
                    ))}
                    {plan.left.map((l, k) => (
                      <li key={`l${k}`} className="chf-preview-left">
                        Left out: {l.why}
                      </li>
                    ))}
                  </ul>
                )}
                {batchLeft.map((m, k) => (
                  <p key={k} className="chf-preview chf-preview-left">
                    {m}
                  </p>
                ))}
                <div className="chf-batch-row">
                  <Button size="sm" disabled={busy || !plan?.items.length} onClick={() => void sendBatch()}>
                    Send {plan?.items.length ? `${plan.items.length} answer${plan.items.length === 1 ? "" : "s"}` : "answers"}
                  </Button>
                  {all.take.length > 0 && (
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => void sendAll()} title={`Yes to ${all.take.map((d) => `D-${d.number}`).join(", ")}`}>
                      Yes to all {all.take.length}
                    </Button>
                  )}
                </div>
              </div>
            )}
          </section>

          <section className="chf-card-wrap" aria-label="The decision" data-hide-phone={mobile && (view === "list" || !current) ? "" : undefined}>
            {current ? (
              <DecisionCard
                ref={commentRef}
                d={current}
                admin={admin}
                busy={busy}
                chiefProblem={problem}
                notice={notice}
                comment={comment}
                onComment={setComment}
                asking={asking}
                onAsking={(v) => {
                  setAsking(v);
                  if (v) setTimeout(() => commentRef.current?.focus(), 0);
                }}
                onAnswer={(o) => void answer(current, o)}
                onAsk={() => void ask(current)}
                onLater={(c) => void later(current, c)}
                onBack={() => setView("list")}
                outcomes={ready.outcomes}
                onPick={pick}
              />
            ) : (
              <div className="chf-card">
                <LastOutcomes outcomes={ready.outcomes} onPick={pick} />
              </div>
            )}
          </section>
        </div>
      )}
    </main>
  );
}

function LastOutcomesBlock({ ready, onPick }: { ready: Ready; onPick: (n: number) => void }) {
  return (
    <div className="chf-card">
      <LastOutcomes outcomes={ready.outcomes} onPick={onPick} />
    </div>
  );
}
