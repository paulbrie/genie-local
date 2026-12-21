// The Chief of Staff page's API (api.test.ts): what the page shows, and answers. Every signed-in user sees the
// decisions; only the server's admins answer, ask about or put off one, checked here on every request (the page's
// read-only view is only a view). The routes in src/app/api/chief give it the app's database, session and terminals
// (./index.ts); the tests their own. The proxy has already let only a valid session (and this origin) through.

import { NextResponse } from "next/server";

import { cappedText } from "../peers/api";
import {
  canAnswer,
  firstAnswerWords,
  isOneByOne,
  isYesNo,
  itemRefusal,
  KIND_LABEL,
  LATER_CHOICES,
  laterUntil,
  LIMITS,
  viewState,
  type AnswerItem,
  type AnswerVia,
  type DecisionKind,
  type DecisionState,
  type LaterChoice,
  type OutcomeKind,
  type ViewState,
} from "./core";
import { ChiefNotReady, type AnswerResult, type Decision, type DecisionEvent, type DeliveryState, type Who } from "./store";

/** Who is looking: their name as shown, and whether they may answer (an admin of the server). */
export type Viewer = Who & { admin: boolean };

export type ChiefApiStore = {
  pageDecisions(): Promise<Decision[]>;
  eventsOf(numbers: number[]): Promise<DecisionEvent[]>;
  recentOutcomes(limit: number): Promise<(DecisionEvent & { title: string; kind: DecisionKind; state: DecisionState })[]>;
  countWaiting(): Promise<number>;
  getDecision(number: number): Promise<Decision | null>;
  answerDecision(number: number, a: { option: string; comment?: string | null }, who: Who): Promise<AnswerResult>;
  askAbout(number: number, question: string, who: Who): Promise<AnswerResult>;
  snooze(number: number, until: Date, who: Who, comment?: string | null): Promise<AnswerResult>;
  deliveryState(): Promise<DeliveryState>;
  /** the chief's chat answers to this person they haven't looked at (step 2; absent or not ready: 0) */
  unseenAnswers?(subject: string): Promise<number>;
};

/** The chief's terminal now: its name (null: none), what its pane shows (terminals.ts' TermStatus; null: gone). */
export type ChiefNow = { defaultCodexAccess?: boolean; fullAccess?: boolean; defaultModel?: string | null; selectedModel?: string | null; name: string | null; status: string | null };

export type ChiefApiDeps = {
  store: ChiefApiStore;
  who(req: Request): Promise<Viewer | null>;
  chief(): Promise<ChiefNow>;
  /** answers or questions were recorded: tell the chief soon (the sweeper, where it runs) */
  answered?: () => void;
  now?: () => Date;
};

// ─── What the page gets ─────────────────────────────────────────────────────

export type EventView = {
  id: number;
  type: DecisionEvent["type"];
  option: string | null;
  body: string | null;
  outcome: OutcomeKind | null;
  ref: string | null;
  until: string | null;
  by: string | null;
  at: string;
};

/** For an answered decision: the chief wasn't told yet (waiting), was told and hasn't read it (told), has read it (read). */
export type Delivery = "waiting" | "told" | "read";

export type DecisionView = {
  number: number;
  kind: DecisionKind;
  kindLabel: string;
  oneByOne: boolean;
  title: string;
  context: string | null;
  ifYes: string | null;
  ifNo: string | null;
  checked: string | null;
  notChecked: string | null;
  risk: string | null;
  waitingOn: string | null;
  project: string | null;
  ticket: number | null;
  subject: string | null;
  /** its own, or [] for Yes and No */
  options: string[];
  state: ViewState;
  snoozedUntil: string | null;
  askedAt: string;
  lastAskedAt: string;
  timesAsked: number;
  answer: { option: string; comment: string | null; by: string; at: string; delivery: Delivery } | null;
  /** questions asked about it not read by the chief yet */
  questionsWaiting: number;
  withdrawnWhy: string | null;
  closedAt: string | null;
  events: EventView[];
  /** the thread it belongs to, or null */
  threadId: number | null;
};

export type OutcomeView = { number: number; title: string; kind: DecisionKind; outcome: OutcomeKind; text: string; ref: string | null; at: string; state: DecisionState };

export type ChiefView = ChiefNow & { model?: string | null; problem: string | null };

export type PageData =
  | {
      ready: true;
      now: string;
      me: { name: string; admin: boolean };
      decisions: DecisionView[];
      outcomes: OutcomeView[];
      chief: ChiefView;
      /** answers and questions recorded that the chief wasn't told of yet, and why not */
      delivery: { waiting: number; error: string | null; since: string | null };
    }
  | { ready: false; now: string; me: { name: string; admin: boolean }; message: string };

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function eventView(e: DecisionEvent): EventView {
  return { id: e.id, type: e.type, option: e.option, body: e.body, outcome: e.outcome, ref: e.ref, until: iso(e.until), by: e.byName ?? e.bySubject, at: e.createdAt.toISOString() };
}

export function decisionView(d: Decision, events: readonly DecisionEvent[], now: Date): DecisionView {
  const own = events.filter((e) => e.number === d.number);
  const answer = [...own].reverse().find((e) => e.type === "answer");
  return {
    number: d.number,
    kind: d.kind,
    kindLabel: KIND_LABEL[d.kind],
    oneByOne: isOneByOne(d.kind),
    title: d.title,
    context: d.context,
    ifYes: d.ifYes,
    ifNo: d.ifNo,
    checked: d.checked,
    notChecked: d.notChecked,
    risk: d.risk,
    waitingOn: d.waitingOn,
    project: d.project,
    ticket: d.ticket,
    subject: d.subject,
    options: d.options,
    state: viewState(d.state, d.snoozedUntil, now),
    snoozedUntil: d.state === "open" && d.snoozedUntil && d.snoozedUntil > now ? d.snoozedUntil.toISOString() : null,
    askedAt: d.askedAt.toISOString(),
    lastAskedAt: d.lastAskedAt.toISOString(),
    timesAsked: d.timesAsked,
    answer:
      d.answerOption && d.answeredAt
        ? {
            option: d.answerOption,
            comment: d.answerComment,
            by: d.answeredByName ?? "someone",
            at: d.answeredAt.toISOString(),
            delivery: answer?.ackedAt ? "read" : answer?.toldAt ? "told" : "waiting",
          }
        : null,
    questionsWaiting: own.filter((e) => e.type === "question" && !e.ackedAt).length,
    withdrawnWhy: d.withdrawnWhy,
    closedAt: iso(d.closedAt),
    events: own.filter((e) => e.type !== "opened").map(eventView),
    threadId: d.threadId,
  };
}

/** What stands between an answer and the chief, in words, or null. */
export function chiefProblem(c: ChiefNow, delivery: DeliveryState): string | null {
  if (!c.name) return "There's no Chief of Staff terminal now. Answers are kept and reach it once there is one.";
  if (!c.status) return `The Chief of Staff's terminal ("${c.name}") can't be read now. Answers are kept and reach it when it answers again.`;
  if (c.status === "codex-input") return "Check the Chief’s Codex terminal for a draft or a prompt. Messages wait until it is ready.";
  if (c.status === "codex-working") return null;
  if (!c.status.startsWith("claude") && c.status !== "codex-idle") return `Claude isn't running in the Chief of Staff's terminal ("${c.name}"). Answers are kept and reach it once it runs again.`;
  if (c.status === "claude-input") return "The Chief of Staff's terminal shows a prompt (a permission or a choice). Answers wait until it's answered there.";
  if (delivery.error) return `The last answer couldn't be passed on: ${delivery.error}. It's tried again every few seconds.`;
  return null;
}

// ─── The answers' JSON ──────────────────────────────────────────────────────

const VIAS: readonly AnswerVia[] = ["card", "batch", "all"];

/** A POST's JSON, checked: `{ via, items: [{number, act, option?, comment?, later?}], tzOffset? }`. */
export function parseAnswers(json: unknown): { ok: true; via: AnswerVia; items: AnswerItem[]; tzOffset: number } | { ok: false; message: string } {
  if (!json || typeof json !== "object" || Array.isArray(json)) return { ok: false, message: "Send JSON: {via, items}." };
  const { via, items, tzOffset } = json as { via?: unknown; items?: unknown; tzOffset?: unknown };
  if (typeof via !== "string" || !VIAS.includes(via as AnswerVia)) return { ok: false, message: '"via" is card, batch or all.' };
  if (!Array.isArray(items) || !items.length || items.length > 50) return { ok: false, message: '"items": 1 to 50 answers.' };
  if (via === "card" && items.length !== 1) return { ok: false, message: "A card answers one decision." };
  const offset = typeof tzOffset === "number" && Number.isInteger(tzOffset) && Math.abs(tzOffset) <= 14 * 60 ? tzOffset : 0;
  const out: AnswerItem[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") return { ok: false, message: "An item is an object." };
    const { number, act, option, comment, later } = raw as Record<string, unknown>;
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) return { ok: false, message: "An item's number is a decision's." };
    if (comment !== undefined && comment !== null && (typeof comment !== "string" || comment.length > LIMITS.comment)) return { ok: false, message: `A comment is text, ${LIMITS.comment} characters at most.` };
    const c = typeof comment === "string" && comment.trim() ? comment : undefined;
    if (act === "answer") {
      if (typeof option !== "string" || !option || option.length > LIMITS.option) return { ok: false, message: "An answer names its option." };
      out.push({ number, act, option, ...(c ? { comment: c } : {}) });
    } else if (act === "ask") {
      if (!c) return { ok: false, message: "Asking needs the question." };
      out.push({ number, act, comment: c });
    } else if (act === "later") {
      if (typeof later !== "string" || !LATER_CHOICES.includes(later as LaterChoice)) return { ok: false, message: "Later is 1h, 4h or tomorrow." };
      out.push({ number, act, later: later as LaterChoice, ...(c ? { comment: c } : {}) });
    } else return { ok: false, message: "An item's act is answer, ask or later." };
  }
  if (via === "all" && out.some((i) => i.act !== "answer" || i.option !== "Yes")) return { ok: false, message: '"Yes to all" answers Yes.' };
  return { ok: true, via: via as AnswerVia, items: out, tzOffset: offset };
}

export type ItemResult = { number: number; ok: boolean; message?: string; conflict?: boolean };

// ─── The handlers ───────────────────────────────────────────────────────────

const NO_STORE = { "cache-control": "no-store" };
const json = (status: number, body: unknown) => NextResponse.json(body, { status, headers: NO_STORE });
const fail = (status: number, message: string) => json(status, { error: message });

export const NOT_ADMIN = "Only this server's admins answer the Chief of Staff's decisions. You can see them, not answer them.";

export function chiefApi(d: ChiefApiDeps) {
  const now = () => d.now?.() ?? new Date();

  return {
    /** GET: everything the page shows. */
    async page(req: Request): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      const t = now();
      const meView = { name: me.name, admin: me.admin };
      try {
        const [decisions, outcomes, delivery, chief] = await Promise.all([d.store.pageDecisions(), d.store.recentOutcomes(8), d.store.deliveryState(), d.chief().catch(() => ({ name: null, status: null }))]);
        const events = await d.store.eventsOf(decisions.map((x) => x.number));
        const views = decisions.map((x) => decisionView(x, events, t));
        const waiting = events.filter((e) => (e.type === "answer" || e.type === "question") && !e.toldAt && !e.ackedAt && decisions.find((x) => x.number === e.number)?.state !== "withdrawn").length;
        const body: PageData = {
          ready: true,
          now: t.toISOString(),
          me: meView,
          decisions: views,
          outcomes: outcomes.map((o) => ({ number: o.number, title: o.title, kind: o.kind, outcome: o.outcome ?? "note", text: o.body ?? "", ref: o.ref, at: o.createdAt.toISOString(), state: o.state })),
          chief: { ...chief, problem: chiefProblem(chief, delivery) },
          delivery: { waiting, error: delivery.error, since: iso(delivery.errorSince) },
        };
        return json(200, body);
      } catch (e) {
        if (e instanceof ChiefNotReady) return json(200, { ready: false, now: t.toISOString(), me: meView, message: e.message } satisfies PageData);
        throw e;
      }
    },

    /**
     * GET: how many decisions wait (open, not put off), for the sidebar; and for the browser tab's count (title-badge.ts)
     * the chief's chat answers to this person not looked at, and whether they're an admin (whose count has the
     * decisions in it).
     */
    async count(req: Request): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      const answers = d.store.unseenAnswers ? await d.store.unseenAnswers(me.subject).catch(() => 0) : 0;
      try {
        return json(200, { waiting: await d.store.countWaiting(), answers, admin: me.admin });
      } catch (e) {
        if (e instanceof ChiefNotReady) return json(200, { waiting: 0, answers, admin: me.admin, ready: false });
        throw e;
      }
    },

    /**
     * POST: answers, questions and "later"s, each applied alone (first answer wins, per decision). An admin's only:
     * anyone else gets 403 and nothing is recorded. A batch or "Yes to all" never answers a one-by-one kind.
     */
    async answer(req: Request): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      if (!me.admin) return fail(403, NOT_ADMIN);
      const text = await cappedText(req, 64 * 1024);
      if (text === null) return fail(413, "Too much at once.");
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return fail(400, "Send JSON.");
      }
      const parsed = parseAnswers(body);
      if (!parsed.ok) return fail(400, parsed.message);
      const who: Who = { subject: me.subject, userId: me.userId, name: me.name };
      const results: ItemResult[] = [];
      let told = false;
      try {
        const seen = new Set<number>();
        for (const item of parsed.items) {
          if (seen.has(item.number)) {
            results.push({ number: item.number, ok: false, message: `D-${item.number} twice: the first was taken` });
            continue;
          }
          seen.add(item.number);
          const dec = await d.store.getDecision(item.number);
          const answerable = dec ? { number: dec.number, kind: dec.kind, title: dec.title, options: dec.options, state: dec.state } : undefined;
          const why = itemRefusal(item, answerable, parsed.via);
          if (why) {
            results.push({ number: item.number, ok: false, message: dec && !canAnswer(dec.state) ? firstAnswerWords(dec) : why, ...(dec && !canAnswer(dec.state) ? { conflict: true } : {}) });
            continue;
          }
          if (parsed.via === "all" && !isYesNo(dec!.options)) {
            results.push({ number: item.number, ok: false, message: `D-${item.number} is a choice: answer it on its card` });
            continue;
          }
          const r =
            item.act === "answer"
              ? await d.store.answerDecision(item.number, { option: item.option, comment: item.comment ?? null }, who)
              : item.act === "ask"
                ? await d.store.askAbout(item.number, item.comment, who)
                : await d.store.snooze(item.number, laterUntil(item.later, now(), parsed.tzOffset), who, item.comment ?? null);
          if (r.ok) {
            if (item.act !== "later") told = true;
            results.push({ number: item.number, ok: true });
          } else results.push({ number: item.number, ok: false, conflict: true, message: r.decision ? firstAnswerWords(r.decision) : `D-${item.number} isn't there any more` });
        }
      } catch (e) {
        if (e instanceof ChiefNotReady) return fail(503, e.message);
        throw e;
      } finally {
        if (told) d.answered?.();
      }
      // why what was just recorded can't reach the chief now (null: it's being told), for the page's words
      let waitsFor: string | null = null;
      if (told) {
        const [chief, delivery] = await Promise.all([d.chief().catch(() => ({ name: null, status: null })), d.store.deliveryState().catch(() => null)]);
        waitsFor = delivery ? chiefProblem(chief, delivery) : null;
      }
      return json(200, { results, waitsFor });
    },
  };
}

export type ChiefApi = ReturnType<typeof chiefApi>;
