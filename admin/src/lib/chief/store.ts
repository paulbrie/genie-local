// The Chief of Staff's decisions, the database (store.test.ts runs it on a throwaway Postgres). No "server-only" import
// and the db handed in, so the tests and the CLI (scripts/cos.mts) give their own; the app's is in ./index.ts. SQL, not
// Drizzle's selects, as peers' store: none of it is declared in schema.ts, and everything throws ChiefNotReady while
// migration 0044 hasn't run (a build live before it), which the page and the API say in words.

import { sql, type SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import type * as schema from "../../db/schema";
import { DELIVERY, kept, type DecisionKind, type DecisionState, type OutcomeKind, type Told } from "./core";

export type Db = NodePgDatabase<typeof schema>;

/** The migration hasn't run: the tables (or admin_users.role) aren't there. */
export class ChiefNotReady extends Error {
  constructor() {
    super("The Chief of Staff's decisions aren't ready on this server: its database change (migration 0044) hasn't run yet.");
  }
}

/** Something asked of the store that can't be done, in words. */
export class ChiefError extends Error {}

function pgCode(e: unknown): string | undefined {
  let x = e as { code?: unknown; cause?: unknown } | undefined;
  for (let i = 0; i < 4 && x; i++) {
    if (typeof x.code === "string" && /^[0-9A-Z]{5}$/.test(x.code)) return x.code;
    x = x.cause as typeof x;
  }
  return undefined;
}

async function ready<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    // undefined_table, undefined_column
    if (["42P01", "42703"].includes(pgCode(e) ?? "")) throw new ChiefNotReady();
    throw e;
  }
}

async function rows<T>(db: Db, q: SQL): Promise<T[]> {
  return ((await db.execute(q)) as unknown as { rows: T[] }).rows;
}

/** A text[] value (drizzle's template would spread a JS array into a list of parameters). */
const textArray = (list: readonly string[]) => (list.length ? sql`array[${sql.join(list.map((x) => sql`${x}`), sql`, `)}]::text[]` : sql`'{}'::text[]`);

const date = (v: unknown): Date | null => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(String(v)));
const tx = <T>(db: Db, f: (t: Db) => Promise<T>) => db.transaction((t) => f(t as unknown as Db));

/** Who did something: a session's subject (`user:<email>`, `admin`, `cli:<user>`), the user's id when one, the name shown. */
export type Who = { subject: string; userId: number | null; name: string };

// ─── Decisions ──────────────────────────────────────────────────────────────

export type Decision = {
  number: number;
  dedupeKey: string;
  kind: DecisionKind;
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
  options: string[];
  state: DecisionState;
  snoozedUntil: Date | null;
  askedAt: Date;
  lastAskedAt: Date;
  timesAsked: number;
  askedBy: string | null;
  answerOption: string | null;
  answerComment: string | null;
  answeredByUserId: number | null;
  answeredByName: string | null;
  answeredBySubject: string | null;
  answeredAt: Date | null;
  closedAt: Date | null;
  withdrawnWhy: string | null;
  updatedAt: Date;
  /** the thread it belongs to (migration 0047; null before it, or none) */
  threadId: number | null;
};

type DecisionRow = {
  id: number;
  dedupe_key: string;
  kind: DecisionKind;
  title: string;
  context: string | null;
  if_yes: string | null;
  if_no: string | null;
  checked: string | null;
  not_checked: string | null;
  risk: string | null;
  waiting_on: string | null;
  project: string | null;
  ticket: number | null;
  subject: string | null;
  options: string[] | null;
  state: DecisionState;
  snoozed_until: Date | null;
  asked_at: Date;
  last_asked_at: Date;
  times_asked: number;
  asked_by: string | null;
  answer_option: string | null;
  answer_comment: string | null;
  answered_by_user_id: number | null;
  answered_by_name: string | null;
  answered_by_subject: string | null;
  answered_at: Date | null;
  closed_at: Date | null;
  withdrawn_why: string | null;
  updated_at: Date;
  thread_id?: number | string | null;
};

// thread_id (0047) through to_jsonb: null on a database before it, so this build runs on either
const D_COLUMNS = sql.raw(
  "d.id, d.dedupe_key, d.kind, d.title, d.context, d.if_yes, d.if_no, d.checked, d.not_checked, d.risk, d.waiting_on, d.project, d.ticket, d.subject, d.options, d.state, d.snoozed_until, d.asked_at, d.last_asked_at, d.times_asked, d.asked_by, d.answer_option, d.answer_comment, d.answered_by_user_id, d.answered_by_name, d.answered_by_subject, d.answered_at, d.closed_at, d.withdrawn_why, d.updated_at, (to_jsonb(d)->>'thread_id')::int as thread_id",
);

const decisionOf = (r: DecisionRow): Decision => ({
  number: r.id,
  dedupeKey: r.dedupe_key,
  kind: r.kind,
  title: r.title,
  context: r.context,
  ifYes: r.if_yes,
  ifNo: r.if_no,
  checked: r.checked,
  notChecked: r.not_checked,
  risk: r.risk,
  waitingOn: r.waiting_on,
  project: r.project,
  ticket: r.ticket,
  subject: r.subject,
  options: r.options ?? [],
  state: r.state,
  snoozedUntil: date(r.snoozed_until),
  askedAt: date(r.asked_at)!,
  lastAskedAt: date(r.last_asked_at)!,
  timesAsked: r.times_asked,
  askedBy: r.asked_by,
  answerOption: r.answer_option,
  answerComment: r.answer_comment,
  answeredByUserId: r.answered_by_user_id,
  answeredByName: r.answered_by_name,
  answeredBySubject: r.answered_by_subject,
  answeredAt: date(r.answered_at),
  closedAt: date(r.closed_at),
  withdrawnWhy: r.withdrawn_why,
  updatedAt: date(r.updated_at)!,
  threadId: r.thread_id === null || r.thread_id === undefined ? null : Number(r.thread_id),
});

/** What the chief gives when it asks (checked by the caller: core's titleRefusal, checkOptions, the limits). */
export type OpenInput = {
  kind: DecisionKind;
  title: string;
  dedupeKey: string;
  context?: string | null;
  ifYes?: string | null;
  ifNo?: string | null;
  checked?: string | null;
  notChecked?: string | null;
  risk?: string | null;
  waitingOn?: string | null;
  project?: string | null;
  ticket?: number | null;
  subject?: string | null;
  options?: string[];
  askedBy?: string | null;
};

export type OpenResult =
  | { kind: "opened"; decision: Decision }
  | { kind: "merged"; decision: Decision; titleBefore: string }
  | { kind: "answered"; decision: Decision };

const textOrNull = (v: string | null | undefined) => (v === undefined || v === null ? null : kept(v) || null);

/**
 * Ask for a decision. One with the same key still open takes the new wording (each field given replaces its own; one
 * not given stays), counts the ask and keeps its number; one with the same key answered but not done yet is returned
 * as it is (the chief has an answer waiting); otherwise a new one. Under a lock per key, so two asks at once are one.
 */
export async function openDecision(db: Db, input: OpenInput): Promise<OpenResult> {
  return ready(() =>
    tx(db, async (t) => {
      await t.execute(sql`select pg_advisory_xact_lock(hashtext('chief_decisions'), hashtext(${input.dedupeKey}))`);
      const [live] = await rows<DecisionRow>(t, sql`select ${D_COLUMNS} from chief_decisions d where d.dedupe_key = ${input.dedupeKey} and d.state in ('open', 'answered') order by d.id limit 1`);
      if (live?.state === "answered") return { kind: "answered" as const, decision: decisionOf(live) };
      const fields = {
        context: textOrNull(input.context),
        if_yes: textOrNull(input.ifYes),
        if_no: textOrNull(input.ifNo),
        checked: textOrNull(input.checked),
        not_checked: textOrNull(input.notChecked),
        risk: textOrNull(input.risk),
        waiting_on: textOrNull(input.waitingOn),
        project: textOrNull(input.project),
        subject: textOrNull(input.subject),
      };
      if (live) {
        const given = (k: keyof OpenInput) => input[k] !== undefined && input[k] !== null;
        const set = (col: string, k: keyof OpenInput, v: unknown) => (given(k) ? sql`${sql.raw(col)} = ${v}` : sql`${sql.raw(col)} = ${sql.raw(`d.${col}`)}`);
        const [r] = await rows<DecisionRow>(
          t,
          sql`update chief_decisions d set
                title = ${kept(input.title)},
                ${set("context", "context", fields.context)}, ${set("if_yes", "ifYes", fields.if_yes)}, ${set("if_no", "ifNo", fields.if_no)},
                ${set("checked", "checked", fields.checked)}, ${set("not_checked", "notChecked", fields.not_checked)}, ${set("risk", "risk", fields.risk)},
                ${set("waiting_on", "waitingOn", fields.waiting_on)}, ${set("project", "project", fields.project)}, ${set("ticket", "ticket", input.ticket ?? null)},
                ${set("subject", "subject", fields.subject)},
                options = ${input.options?.length ? textArray(input.options) : sql`d.options`},
                times_asked = d.times_asked + 1, last_asked_at = now(), updated_at = now()
              where d.id = ${live.id} returning ${D_COLUMNS}`,
        );
        await t.execute(
          sql`insert into chief_decision_events (decision_id, type, body, by_subject) values (${live.id}, 'merged', ${live.title !== r.title ? live.title : null}, ${input.askedBy ?? null})`,
        );
        return { kind: "merged" as const, decision: decisionOf(r), titleBefore: live.title };
      }
      const [r] = await rows<DecisionRow>(
        t,
        sql`insert into chief_decisions as d (dedupe_key, kind, title, context, if_yes, if_no, checked, not_checked, risk, waiting_on, project, ticket, subject, options, asked_by)
            values (${input.dedupeKey}, ${input.kind}, ${kept(input.title)}, ${fields.context}, ${fields.if_yes}, ${fields.if_no}, ${fields.checked}, ${fields.not_checked},
                    ${fields.risk}, ${fields.waiting_on}, ${fields.project}, ${input.ticket ?? null}, ${fields.subject}, ${textArray(input.options ?? [])}, ${input.askedBy ?? null})
            returning ${D_COLUMNS}`,
      );
      await t.execute(sql`insert into chief_decision_events (decision_id, type, by_subject) values (${r.id}, 'opened', ${input.askedBy ?? null})`);
      return { kind: "opened" as const, decision: decisionOf(r) };
    }),
  );
}

export async function getDecision(db: Db, number: number): Promise<Decision | null> {
  return ready(async () => {
    const [r] = await rows<DecisionRow>(db, sql`select ${D_COLUMNS} from chief_decisions d where d.id = ${number}`);
    return r ? decisionOf(r) : null;
  });
}

/** Decisions in some states, oldest first (by number), at most `limit`. */
export async function listDecisions(db: Db, states: readonly DecisionState[], limit = 200): Promise<Decision[]> {
  return ready(async () => {
    if (!states.length) return [];
    const list = await rows<DecisionRow>(
      db,
      sql`select ${D_COLUMNS} from chief_decisions d where d.state in (${sql.join(states.map((s) => sql`${s}`), sql`, `)}) order by d.id limit ${limit}`,
    );
    return list.map(decisionOf);
  });
}

/**
 * What the page shows: every open one (snoozed too) and answered one, and those closed (done, failed, withdrawn) in
 * the last `closedHours`, at most 40 of those, newest first. Oldest first overall.
 */
export async function pageDecisions(db: Db, closedHours = 48): Promise<Decision[]> {
  return ready(async () => {
    const list = await rows<DecisionRow>(
      db,
      sql`(select ${D_COLUMNS} from chief_decisions d where d.state in ('open', 'answered') order by d.id limit 300)
          union all
          (select ${D_COLUMNS} from chief_decisions d where d.state in ('done', 'failed', 'withdrawn')
             and d.closed_at > now() - ${`${closedHours} hours`}::interval order by d.closed_at desc limit 40)`,
    );
    return list.map(decisionOf).sort((a, b) => a.number - b.number);
  });
}

/** Open and not put off: the sidebar's count. */
export async function countWaiting(db: Db): Promise<number> {
  return ready(async () => {
    const [r] = await rows<{ n: number }>(db, sql`select count(*)::int as n from chief_decisions where state = 'open' and (snoozed_until is null or snoozed_until <= now())`);
    return r.n;
  });
}

// ─── Events ─────────────────────────────────────────────────────────────────

export type EventType = "opened" | "merged" | "answer" | "question" | "later" | "outcome" | "withdrawn";

export type DecisionEvent = {
  id: number;
  number: number;
  type: EventType;
  option: string | null;
  body: string | null;
  outcome: OutcomeKind | null;
  ref: string | null;
  until: Date | null;
  bySubject: string | null;
  byUserId: number | null;
  byName: string | null;
  toldAt: Date | null;
  ackedAt: Date | null;
  createdAt: Date;
};

type EventRow = {
  id: number;
  decision_id: number;
  type: EventType;
  option: string | null;
  body: string | null;
  outcome: OutcomeKind | null;
  ref: string | null;
  until: Date | null;
  by_subject: string | null;
  by_user_id: number | null;
  by_name: string | null;
  told_at: Date | null;
  acked_at: Date | null;
  created_at: Date;
};

const E_COLUMNS = sql.raw("e.id, e.decision_id, e.type, e.option, e.body, e.outcome, e.ref, e.until, e.by_subject, e.by_user_id, e.by_name, e.told_at, e.acked_at, e.created_at");

const eventOf = (r: EventRow): DecisionEvent => ({
  id: r.id,
  number: r.decision_id,
  type: r.type,
  option: r.option,
  body: r.body,
  outcome: r.outcome,
  ref: r.ref,
  until: date(r.until),
  bySubject: r.by_subject,
  byUserId: r.by_user_id,
  byName: r.by_name,
  toldAt: date(r.told_at),
  ackedAt: date(r.acked_at),
  createdAt: date(r.created_at)!,
});

/** Every event of these decisions, in order. */
export async function eventsOf(db: Db, numbers: readonly number[]): Promise<DecisionEvent[]> {
  return ready(async () => {
    if (!numbers.length) return [];
    const list = await rows<EventRow>(db, sql`select ${E_COLUMNS} from chief_decision_events e where e.decision_id in (${sql.join(numbers.map((n) => sql`${n}`), sql`, `)}) order by e.id`);
    return list.map(eventOf);
  });
}

/** The latest outcomes, newest first, each with its decision's title and kind. */
export async function recentOutcomes(db: Db, limit = 8): Promise<(DecisionEvent & { title: string; kind: DecisionKind; state: DecisionState })[]> {
  return ready(async () => {
    const list = await rows<EventRow & { title: string; kind: DecisionKind; state: DecisionState }>(
      db,
      sql`select ${E_COLUMNS}, d.title, d.kind, d.state from chief_decision_events e join chief_decisions d on d.id = e.decision_id
          where e.type = 'outcome' order by e.created_at desc, e.id desc limit ${limit}`,
    );
    return list.map((r) => ({ ...eventOf(r), title: r.title, kind: r.kind, state: r.state }));
  });
}

// ─── Answers (the page) ─────────────────────────────────────────────────────

export type AnswerResult = { ok: true; decision: Decision } | { ok: false; decision: Decision | null };

/**
 * An answer: recorded only while the decision is open and the option is one of its own, in one conditional update, so
 * the first answer wins and a second (another admin, another tab) gets the decision as it is now instead.
 */
export async function answerDecision(db: Db, number: number, a: { option: string; comment?: string | null }, who: Who): Promise<AnswerResult> {
  return ready(() =>
    tx(db, async (t) => {
      const comment = a.comment ? kept(a.comment) || null : null;
      const [r] = await rows<DecisionRow>(
        t,
        sql`update chief_decisions d set state = 'answered', answer_option = ${a.option}, answer_comment = ${comment},
              answered_by_user_id = ${who.userId}, answered_by_name = ${who.name}, answered_by_subject = ${who.subject},
              answered_at = now(), snoozed_until = null, updated_at = now()
            where d.id = ${number} and d.state = 'open'
              and (case when cardinality(d.options) = 0 then ${a.option} in ('Yes', 'No') else ${a.option} = any(d.options) end)
            returning ${D_COLUMNS}`,
      );
      if (!r) {
        const [now] = await rows<DecisionRow>(t, sql`select ${D_COLUMNS} from chief_decisions d where d.id = ${number}`);
        return { ok: false as const, decision: now ? decisionOf(now) : null };
      }
      await t.execute(
        sql`insert into chief_decision_events (decision_id, type, option, body, by_subject, by_user_id, by_name) values (${number}, 'answer', ${a.option}, ${comment}, ${who.subject}, ${who.userId}, ${who.name})`,
      );
      return { ok: true as const, decision: decisionOf(r) };
    }),
  );
}

/** A question about an open decision: it stays open, the chief is told and reads it with `decide answers`. */
export async function askAbout(db: Db, number: number, question: string, who: Who): Promise<AnswerResult> {
  return ready(() =>
    tx(db, async (t) => {
      const [r] = await rows<DecisionRow>(t, sql`update chief_decisions d set updated_at = now() where d.id = ${number} and d.state = 'open' returning ${D_COLUMNS}`);
      if (!r) return { ok: false as const, decision: await getDecision(t, number) };
      await t.execute(
        sql`insert into chief_decision_events (decision_id, type, body, by_subject, by_user_id, by_name) values (${number}, 'question', ${kept(question)}, ${who.subject}, ${who.userId}, ${who.name})`,
      );
      return { ok: true as const, decision: decisionOf(r) };
    }),
  );
}

/** Put an open decision off until then: it leaves the queue (and the count) until that time, and the chief isn't told. */
export async function snooze(db: Db, number: number, until: Date, who: Who, comment?: string | null): Promise<AnswerResult> {
  return ready(() =>
    tx(db, async (t) => {
      const [r] = await rows<DecisionRow>(t, sql`update chief_decisions d set snoozed_until = ${until}, updated_at = now() where d.id = ${number} and d.state = 'open' returning ${D_COLUMNS}`);
      if (!r) return { ok: false as const, decision: await getDecision(t, number) };
      await t.execute(
        sql`insert into chief_decision_events (decision_id, type, body, until, by_subject, by_user_id, by_name) values (${number}, 'later', ${comment ? kept(comment) || null : null}, ${until}, ${who.subject}, ${who.userId}, ${who.name})`,
      );
      return { ok: true as const, decision: decisionOf(r) };
    }),
  );
}

// ─── The chief's side (the CLI) ─────────────────────────────────────────────

/** Answers and questions the chief hasn't acknowledged, oldest first, each with its decision. */
export async function unacknowledged(db: Db): Promise<{ event: DecisionEvent; decision: Decision }[]> {
  return ready(async () => {
    const list = await rows<EventRow & { d: DecisionRow }>(
      db,
      sql`select ${E_COLUMNS}, to_jsonb(d) as d from chief_decision_events e join chief_decisions d on d.id = e.decision_id
          where e.type in ('answer', 'question') and e.acked_at is null and d.state <> 'withdrawn' order by e.id limit 200`,
    );
    return list.map((r) => ({ event: eventOf(r), decision: decisionOf(r.d) }));
  });
}

/** The chief has read these decisions' answers and questions. Returns how many were acknowledged. */
export async function acknowledge(db: Db, numbers: readonly number[]): Promise<number> {
  return ready(async () => {
    if (!numbers.length) return 0;
    const done = await rows(
      db,
      sql`update chief_decision_events set acked_at = now(), told_at = coalesce(told_at, now())
          where type in ('answer', 'question') and acked_at is null and decision_id in (${sql.join(numbers.map((n) => sql`${n}`), sql`, `)}) returning id`,
    );
    return done.length;
  });
}

/**
 * What came of a decision: a step on the way or a note (any time before it closes), or, with `close`, what finished it
 * (done or failed, answered ones only). Checked by the caller (core's outcomeRefusal); the update is conditional too.
 */
export async function recordOutcome(
  db: Db,
  number: number,
  o: { outcome: OutcomeKind; text: string; ref?: string | null; close?: "done" | "failed" | null },
  by: string,
): Promise<{ ok: true; decision: Decision } | { ok: false; decision: Decision | null }> {
  return ready(() =>
    tx(db, async (t) => {
      const [r] = o.close
        ? await rows<DecisionRow>(t, sql`update chief_decisions d set state = ${o.close}, closed_at = now(), updated_at = now() where d.id = ${number} and d.state = 'answered' returning ${D_COLUMNS}`)
        : await rows<DecisionRow>(t, sql`update chief_decisions d set updated_at = now() where d.id = ${number} and d.state in ('open', 'answered') returning ${D_COLUMNS}`);
      if (!r) return { ok: false as const, decision: await getDecision(t, number) };
      await t.execute(
        sql`insert into chief_decision_events (decision_id, type, outcome, body, ref, by_subject) values (${number}, 'outcome', ${o.outcome}, ${kept(o.text)}, ${o.ref ? kept(o.ref) : null}, ${by})`,
      );
      return { ok: true as const, decision: decisionOf(r) };
    }),
  );
}

/** The chief takes a decision back (open or answered), saying why: off the queue, its key free again. */
export async function withdraw(db: Db, number: number, why: string | null, by: string): Promise<{ ok: true; decision: Decision } | { ok: false; decision: Decision | null }> {
  return ready(() =>
    tx(db, async (t) => {
      const w = why ? kept(why) || null : null;
      const [r] = await rows<DecisionRow>(
        t,
        sql`update chief_decisions d set state = 'withdrawn', withdrawn_why = ${w}, closed_at = now(), snoozed_until = null, updated_at = now()
            where d.id = ${number} and d.state in ('open', 'answered') returning ${D_COLUMNS}`,
      );
      if (!r) return { ok: false as const, decision: await getDecision(t, number) };
      await t.execute(sql`insert into chief_decision_events (decision_id, type, body, by_subject) values (${number}, 'withdrawn', ${w}, ${by})`);
      return { ok: true as const, decision: decisionOf(r) };
    }),
  );
}

// ─── Telling the chief ──────────────────────────────────────────────────────

const CHANNEL = "decisions";

/** Answers and questions the chief wasn't told of (a withdrawn decision's aren't), oldest first. */
export async function untold(db: Db): Promise<(Told & { eventId: number })[]> {
  return ready(async () => {
    const list = await rows<{ id: number; decision_id: number; type: "answer" | "question"; by_name: string | null }>(
      db,
      sql`select e.id, e.decision_id, e.type, e.by_name from chief_decision_events e join chief_decisions d on d.id = e.decision_id
          where e.type in ('answer', 'question') and e.told_at is null and e.acked_at is null and d.state <> 'withdrawn' order by e.id limit 100`,
    );
    return list.map((r) => ({ eventId: r.id, number: r.decision_id, act: r.type, by: r.by_name ?? "a user" }));
  });
}

/**
 * Claim typing the line: nobody else is typing it (a claim of 60 s, by the database's clock, so two admins on one
 * database never both type it) and the last line is 20 s old or more.
 */
export async function claimDelivery(db: Db): Promise<boolean> {
  return ready(
    async () =>
      (
        await rows(
          db,
          sql`update chief_delivery set nudge_until = now() + ${`${DELIVERY.claimMs} milliseconds`}::interval
              where channel = ${CHANNEL} and (nudge_until is null or nudge_until < now())
                and (nudged_at is null or nudged_at <= now() - ${`${DELIVERY.everyMs} milliseconds`}::interval)
              returning channel`,
        )
      ).length > 0,
  );
}

/** The line was typed: those events are told, the next line waits 20 s. */
export async function deliveryDone(db: Db, eventIds: readonly number[]): Promise<void> {
  await ready(() =>
    tx(db, async (t) => {
      if (eventIds.length) await t.execute(sql`update chief_decision_events set told_at = now() where told_at is null and id in (${sql.join(eventIds.map((id) => sql`${id}`), sql`, `)})`);
      await t.execute(sql`update chief_delivery set nudged_at = now(), nudge_until = null, nudge_error = null, error_at = null where channel = ${CHANNEL}`);
    }),
  );
}

/** It couldn't be typed (no chief, a prompt on its screen): free to try again at the next sweep, the reason kept. */
export async function deliveryFailed(db: Db, why: string): Promise<void> {
  await ready(() => db.execute(sql`update chief_delivery set nudge_until = null, nudge_error = ${why.slice(0, 300)}, error_at = coalesce(error_at, now()) where channel = ${CHANNEL}`));
}

export type DeliveryState = { nudgedAt: Date | null; error: string | null; errorSince: Date | null };

export async function deliveryState(db: Db): Promise<DeliveryState> {
  return ready(async () => {
    const [r] = await rows<{ nudged_at: Date | null; nudge_error: string | null; error_at: Date | null }>(db, sql`select nudged_at, nudge_error, error_at from chief_delivery where channel = ${CHANNEL}`);
    return { nudgedAt: date(r?.nudged_at), error: r?.nudge_error ?? null, errorSince: date(r?.error_at) };
  });
}

// ─── Who may answer ─────────────────────────────────────────────────────────

export const ROLES = ["admin", "member"] as const;
export type Role = (typeof ROLES)[number];

/**
 * A signed-in user's row: their name, enabled, and their role (admin_users.role, 0044: not declared in schema.ts, so a
 * build before it reads the table as it did). Without the column, everyone is an admin, as before roles. Null for no
 * such user.
 */
export async function userByEmail(db: Db, email: string): Promise<{ id: number; name: string; enabled: boolean; role: Role } | null> {
  const plain = async () => {
    const [r] = await rows<{ id: number; name: string; enabled: boolean }>(db, sql`select id, name, enabled from admin_users where email = ${email}`);
    return r ? { ...r, role: "admin" as Role } : null;
  };
  try {
    const [r] = await rows<{ id: number; name: string; enabled: boolean; role: string }>(db, sql`select id, name, enabled, "role" from admin_users where email = ${email}`);
    return r ? { id: r.id, name: r.name, enabled: r.enabled, role: r.role === "member" ? "member" : "admin" } : null;
  } catch (e) {
    if (pgCode(e) === "42703") return plain();
    throw e;
  }
}

/** Every user's role by id (the Users page), or null before migration 0044. */
export async function usersRoles(db: Db): Promise<Map<number, Role> | null> {
  try {
    const list = await rows<{ id: number; role: string }>(db, sql`select id, "role" from admin_users`);
    return new Map(list.map((r) => [r.id, r.role === "member" ? "member" : "admin"]));
  } catch (e) {
    if (pgCode(e) === "42703") return null;
    throw e;
  }
}

/** Set a user's role. False when there's no such user; ChiefNotReady before 0044. */
export async function setUserRole(db: Db, id: number, role: Role): Promise<boolean> {
  return ready(async () => (await rows(db, sql`update admin_users set "role" = ${role} where id = ${id} returning id`)).length > 0);
}
