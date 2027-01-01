// A thread's timeline on the Chief of Staff page (the open thread's "What happened"), pure (timeline-core.test.ts) and
// safe in the browser: one chronological list built only from what the server already records. The thread itself
// (opened, by whom, from which main-chat message; "where it stands" last updated; its close), its own lines (chat-core's
// EVENT_LINE: each staffer's state changes, the chief's state changes, closes and reopenings, with their times), its
// staff rows (chief_thread_workers: a staffer with no line of its own, from its start and its last report) and its
// decisions' events (asked, asked again, questions, put off, answered, outcomes, withdrawn). See AGENTS.md "Chief of
// Staff page, step 2" for what it can't show.

import { elapsed, EVENT_LINE, GENERAL, STATE_WORDS, THREAD_STATES, WORKER_STATES, type ThreadState, type WorkerState } from "./chat-core";
import { plainLine } from "./light-text";

// ─── The thread's own lines, read back ──────────────────────────────────────

/** One of the server's own lines in a thread, as what it says happened. */
export type EventLine =
  | { t: "state"; state: ThreadState }
  | { t: "closed"; how: "auto" | "chief" | "admin"; by: string | null; why: string | null }
  | { t: "reopened"; by: string; wrote: boolean; state: ThreadState | null }
  | { t: "staff"; name: string; state: WorkerState; note: string | null }
  | { t: "asked"; number: number }
  | { t: "project"; by: string; from: string | null; to: string | null };

const STATE_OF = new Map(THREAD_STATES.map((s) => [STATE_WORDS[s], s]));
const STATE_ALT = THREAD_STATES.map((s) => STATE_WORDS[s]).join("|");
const STAFF_REST = new RegExp(`^(${WORKER_STATES.join("|")})(?: · ([\\s\\S]*))?\\.$`);

/**
 * What one of a thread's own lines says (EVENT_LINE's sentences read back), or null for anything else. A staffer's
 * name is matched against the thread's staff (`names`, the longest first: a name may hold ": "), else up to the first
 * ": <state>".
 */
export function parseEventLine(body: string, names: readonly string[] = []): EventLine | null {
  if (body === EVENT_LINE.closedAuto()) return { t: "closed", how: "auto", by: null, why: null };
  if (body === EVENT_LINE.closedByChief(null)) return { t: "closed", how: "chief", by: null, why: null };
  if (body.startsWith("Closed by the chief: ")) return { t: "closed", how: "chief", by: null, why: body.slice("Closed by the chief: ".length) || null };
  let m = /^Closed by ([\s\S]+)\.$/.exec(body);
  if (m) return { t: "closed", how: "admin", by: m[1], why: null };
  m = new RegExp(`^Opened again by the chief, as (${STATE_ALT})\\.$`).exec(body);
  if (m) return { t: "reopened", by: "the chief", wrote: false, state: STATE_OF.get(m[1]) ?? null };
  m = /^Opened again: ([\s\S]+) wrote in it\.$/.exec(body);
  if (m) return { t: "reopened", by: m[1], wrote: true, state: null };
  m = /^Opened again by ([\s\S]+)\.$/.exec(body);
  if (m) return { t: "reopened", by: m[1], wrote: false, state: null };
  m = new RegExp(`^The chief marked it (${STATE_ALT})\\.$`).exec(body);
  if (m) return { t: "state", state: STATE_OF.get(m[1])! };
  m = /^(?!Staff )([\s\S]+?) moved this thread from (no project|\S+) to (no project|\S+)\.$/.exec(body);
  if (m) return { t: "project", by: m[1], from: m[2] === "no project" ? null : m[2], to: m[3] === "no project" ? null : m[3] };
  m = /^Decision D-(\d{1,9}) asked: /.exec(body);
  if (m) return { t: "asked", number: Number(m[1]) };
  if (body.startsWith("Staff ")) {
    for (const name of [...names].sort((a, b) => b.length - a.length)) {
      const head = `Staff ${name}: `;
      const r = body.startsWith(head) ? STAFF_REST.exec(body.slice(head.length)) : null;
      if (r) return { t: "staff", name, state: r[1] as WorkerState, note: r[2] || null };
    }
    const r = new RegExp(`^Staff ([\\s\\S]+?): (${WORKER_STATES.join("|")})(?: · ([\\s\\S]*))?\\.$`).exec(body);
    if (r) return { t: "staff", name: r[1], state: r[2] as WorkerState, note: r[3] || null };
  }
  return null;
}

// ─── The timeline ───────────────────────────────────────────────────────────

export type TimelineKind = "opened" | "asked" | "asked_again" | "question" | "later" | "answered" | "outcome" | "withdrawn" | "staff" | "summary" | "state" | "closed" | "reopened" | "project";

/** A row's mark, in the pills' tones: need (red), work (amber), done (green), idle (grey), chief (indigo). */
export type TimelineTone = "need" | "work" | "done" | "idle" | "chief";

export type TimelineItem = {
  /** stable across reads */
  key: string;
  at: string;
  kind: TimelineKind;
  tone: TimelineTone;
  /** the short sentence, plain text (names and titles neutralised) */
  text: string;
  /** a second line: the message it came from, a staffer's note, an answer's comment, an outcome's text, a reason */
  detail: string | null;
  /** the decision it is about (its card opens from the row) */
  decision: number | null;
  /** an outcome's ref (a commit, a release) */
  ref: string | null;
  /** put off until */
  until: string | null;
  /** a staff row's staffer, by the name the thread has it under (its details open from the row); absent for any other row */
  staff?: string;
};

export type TimelineInput = {
  thread: {
    createdAt: string;
    origin: string;
    /** a person's name, for one opened on the page */
    createdBy: string | null;
    summaryAt: string | null;
    closedAt: string | null;
    closedHow: "auto" | "admin" | "chief" | null;
    closedBy: string | null;
  };
  /** the message of General (the main chat) it was made from */
  from: { id: number; by: string | null; author: string; text: string } | null;
  /** its own lines, any order */
  lines: readonly { id: number; at: string; body: string }[];
  workers: readonly { name: string; state: WorkerState; note: string | null; startedAt: string; updatedAt: string }[];
  decisions: readonly { number: number; title: string; askedAt: string; answer: { option: string; by: string; at: string; comment?: string | null } | null }[];
  /** its decisions' events (others are left out) */
  events: readonly { id: number; number: number; type: string; option: string | null; body: string | null; outcome: string | null; ref: string | null; until: string | null; by: string | null; at: string }[];
};

/** At the same moment (one transaction writes several), what came first. */
const RANK: Record<TimelineKind, number> = { opened: 0, asked: 1, asked_again: 2, question: 3, later: 4, answered: 5, outcome: 6, withdrawn: 7, staff: 8, summary: 9, state: 10, closed: 11, reopened: 12, project: 13 };

const OUTCOME_TONE: Record<string, TimelineTone> = { started: "work", failed: "need", note: "idle" };
const STATE_TONE: Record<ThreadState, TimelineTone> = { working: "work", waiting: "idle", needs_you: "need", done: "done" };
const STAFF_TONE: Record<WorkerState, TimelineTone> = { running: "work", waiting: "idle", finished: "done", failed: "need" };

const name = (s: string | null | undefined) => plainLine(s ?? "", 60) || "someone";
const text = (s: string | null | undefined, max = 2000) => (s ? plainLine(s, max) || null : null);
const ms = (iso: string) => new Date(iso).getTime();

/** How long a staffer took, as its row says it: "after 38 min", "in under a minute". */
function took(fromIso: string | undefined, toIso: string): string {
  if (!fromIso) return "";
  return ms(toIso) - ms(fromIso) < 60_000 ? " in under a minute" : ` after ${elapsed(fromIso, ms(toIso))}`;
}

/**
 * The thread's timeline, oldest first. At the same moment the order is RANK's (it was opened before its "where it
 * stands" was written, in the same transaction), then the records' own order. A thread with nothing else has one row:
 * its opening.
 */
export function buildTimeline(input: TimelineInput): TimelineItem[] {
  // (each with its record's own order: a line's or an event's id)
  const out: { x: TimelineItem; seq: number }[] = [];
  const add = ({ seq = 0, ...x }: Omit<TimelineItem, "detail" | "decision" | "ref" | "until"> & Partial<TimelineItem> & { seq?: number }) =>
    out.push({ x: { detail: null, decision: null, ref: null, until: null, ...x }, seq });
  const th = input.thread;

  // opened, by whom, from which message
  const by = th.origin === "chief" ? "Opened by the chief" : th.origin === "user" ? `Opened by ${name(th.createdBy)}` : th.origin === "ticket" ? "Opened from a ticket" : th.origin === "mail" ? "Opened from a mail" : th.origin === "peer" ? "Opened by a peer" : "Opened";
  const f = input.from;
  // (what it said, when it said anything: a message of attachments alone has no words)
  const quote = f ? plainLine(f.text, 300) : "";
  add({
    key: "opened",
    at: th.createdAt,
    kind: "opened",
    tone: "idle",
    text: f ? `${by} from M-${f.id} in ${GENERAL.name}` : by,
    detail: f && quote ? `${f.by ? name(f.by) : f.author === "chief" ? "the chief" : "someone"}: ${quote}` : null,
  });

  if (th.summaryAt) add({ key: "summary", at: th.summaryAt, kind: "summary", tone: "chief", text: "Where it stands last updated" });

  // its own lines: staff, states, closes, reopenings
  const names = input.workers.map((w) => w.name);
  const lastStart = new Map<string, string>();
  const lastState = new Map<string, WorkerState>();
  for (const l of [...input.lines].sort((a, b) => ms(a.at) - ms(b.at) || a.id - b.id)) {
    const e = parseEventLine(l.body, names);
    if (!e) continue;
    const key = `l${l.id}`;
    if (e.t === "state") add({ key, at: l.at, seq: l.id, kind: "state", tone: STATE_TONE[e.state], text: `The chief marked it ${STATE_WORDS[e.state]}` });
    else if (e.t === "closed")
      add({
        key,
        at: l.at,
        seq: l.id,
        kind: "closed",
        tone: "idle",
        text: e.how === "auto" ? "Closed by itself, 30 min after its last outcome" : e.how === "chief" ? "Closed by the chief" : `Closed by ${name(e.by)}`,
        detail: text(e.why, 1000),
      });
    else if (e.t === "reopened")
      add({ key, at: l.at, seq: l.id, kind: "reopened", tone: "idle", text: e.wrote ? `Opened again: ${name(e.by)} wrote in it` : e.state ? `Opened again by the chief, as ${STATE_WORDS[e.state]}` : `Opened again by ${name(e.by)}` });
    else if (e.t === "project") add({ key, at: l.at, seq: l.id, kind: "project", tone: "idle", text: `${name(e.by)} moved this thread from ${e.from ?? "no project"} to ${e.to ?? "no project"}` });
    else if (e.t === "staff") {
      const before = lastState.get(e.name);
      let words: string;
      if (e.state === "running") {
        words = !before ? "started" : before === "waiting" ? "running again" : "started again";
        lastStart.set(e.name, l.at);
      } else if (e.state === "waiting") {
        words = "waiting";
        if (!before || before === "finished" || before === "failed") lastStart.set(e.name, l.at);
      } else words = `${e.state}${took(lastStart.get(e.name), l.at)}`;
      lastState.set(e.name, e.state);
      add({ key, at: l.at, seq: l.id, kind: "staff", tone: STAFF_TONE[e.state], text: `Staff ${name(e.name)} ${words}`, detail: text(e.note, 300), staff: e.name });
    }
    // (a decision asked: its own events say it, at the time it was asked)
  }

  // a staffer with no line of its own: its start and, once it stopped or waits, its last report
  for (const w of input.workers) {
    if (lastState.has(w.name)) continue;
    add({ key: `w${w.name}:start`, at: w.startedAt, kind: "staff", tone: "work", text: `Staff ${name(w.name)} started`, detail: w.state === "running" ? text(w.note, 300) : null, staff: w.name });
    if (w.state !== "running")
      add({ key: `w${w.name}:${w.state}`, at: w.updatedAt, kind: "staff", tone: STAFF_TONE[w.state], text: `Staff ${name(w.name)} ${w.state === "waiting" ? "waiting" : `${w.state}${took(w.startedAt, w.updatedAt)}`}`, detail: text(w.note, 300), staff: w.name });
  }

  // its decisions
  const titles = new Map(input.decisions.map((d) => [d.number, plainLine(d.title, 160)]));
  const seen = new Set<string>();
  for (const e of [...input.events].sort((a, b) => a.id - b.id)) {
    if (!titles.has(e.number)) continue;
    const n = e.number;
    const base = { key: `e${e.id}`, at: e.at, seq: e.id, decision: n };
    seen.add(`${n}:${e.type}`);
    if (e.type === "opened") add({ ...base, kind: "asked", tone: "need", text: `D-${n} asked: ${titles.get(n)}` });
    else if (e.type === "merged") add({ ...base, kind: "asked_again", tone: "need", text: `D-${n} asked again` });
    else if (e.type === "question") add({ ...base, kind: "question", tone: "chief", text: `${name(e.by)} asked about D-${n}`, detail: text(e.body) });
    else if (e.type === "later") add({ ...base, kind: "later", tone: "idle", text: `${name(e.by)} put D-${n} off`, until: e.until, detail: text(e.body) });
    else if (e.type === "answer") add({ ...base, kind: "answered", tone: "chief", text: `${name(e.by)} answered D-${n}: ${plainLine(e.option ?? "", 60)}`, detail: text(e.body) });
    else if (e.type === "outcome") add({ ...base, kind: "outcome", tone: OUTCOME_TONE[e.outcome ?? "note"] ?? "done", text: `D-${n} ${e.outcome ?? "note"}`, detail: text(e.body), ref: text(e.ref, 200) });
    else if (e.type === "withdrawn") add({ ...base, kind: "withdrawn", tone: "idle", text: `D-${n} withdrawn`, detail: text(e.body, 1000) });
  }
  for (const d of input.decisions) {
    if (!seen.has(`${d.number}:opened`)) add({ key: `d${d.number}:asked`, at: d.askedAt, kind: "asked", tone: "need", text: `D-${d.number} asked: ${titles.get(d.number)}`, decision: d.number });
    if (d.answer && !seen.has(`${d.number}:answer`))
      add({ key: `d${d.number}:answer`, at: d.answer.at, kind: "answered", tone: "chief", text: `${name(d.answer.by)} answered D-${d.number}: ${plainLine(d.answer.option, 60)}`, detail: text(d.answer.comment), decision: d.number });
  }

  // its close, when no line says it (the lines of a long thread are its latest 500)
  if (th.closedAt && !out.some(({ x }) => x.kind === "closed" && Math.abs(ms(x.at) - ms(th.closedAt!)) < 2_000))
    add({
      key: "closed",
      at: th.closedAt,
      kind: "closed",
      tone: "idle",
      text: th.closedHow === "auto" ? "Closed by itself, 30 min after its last outcome" : th.closedHow === "chief" ? "Closed by the chief" : `Closed by ${th.closedBy ? name(th.closedBy) : "an admin"}`,
    });

  return out
    .sort((a, b) => ms(a.x.at) - ms(b.x.at) || RANK[a.x.kind] - RANK[b.x.kind] || a.seq - b.seq || (a.x.key < b.x.key ? -1 : a.x.key > b.x.key ? 1 : 0))
    .map((o) => o.x);
}

/**
 * Which of a thread's own lines its timeline already says, so the thread's chat leaves them out: a line read into a row
 * (`l<id>`), and a decision's "asked" line once the timeline has that decision asked. Any other line stays in the chat
 * (one past the latest 500 the timeline reads, a sentence it doesn't know), so nothing is lost.
 */
export function linesInTimeline(items: readonly TimelineItem[]): (line: { id: number; body: string }) => boolean {
  const keys = new Set(items.map((x) => x.key));
  const asked = new Set(items.flatMap((x) => (x.kind === "asked" && x.decision ? [x.decision] : [])));
  return (line) => {
    if (keys.has(`l${line.id}`)) return true;
    const e = parseEventLine(line.body);
    return e?.t === "asked" && asked.has(e.number);
  };
}

/** How many of the latest rows show while the timeline is folded. */
export const TIMELINE_SHOWN = 6;

/** The rows shown: all, or the latest `shown` and how many earlier ones are folded away. */
export function foldTimeline<T>(items: readonly T[], all: boolean, shown = TIMELINE_SHOWN): { items: T[]; hidden: number } {
  if (all || items.length <= shown) return { items: [...items], hidden: 0 };
  return { items: items.slice(-shown), hidden: items.length - shown };
}
