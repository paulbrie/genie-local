// The Chief of Staff page's chat and threads, the database (chat-store.test.ts runs it on a throwaway Postgres). As
// store.ts: no "server-only" import and the db handed in (the CLI, scripts/cos.mts, gives its own), SQL rather than
// Drizzle's selects (nothing of it is declared in schema.ts), and ChatNotReady while migration 0047 hasn't run (a build
// live before it), which the page and the CLI say in words while the decisions go on working.

import { sql, type SQL } from "drizzle-orm";

import type { StoredFile } from "./attach-disk";
import { claimUploads, insertChiefAttachments } from "./attach-store";
import { autoCloseDue, CHAT_LIMITS, EVENT_LINE, keptText, liveWorker, parseRef, staffModelRefusal, standingOf, viaOf, type ChatPending, type CloseFacts, type MessageAuthor, type MessageKind, type MessageVia, type Standing, type ThreadOrigin, type ThreadState, type WorkerState } from "./chat-core";
import { ChiefNotReady, type Db, type Who } from "./store";

/** Migration 0047 hasn't run: the chat's tables aren't there. A ChiefNotReady, so step 1's catches hold. */
export class ChatNotReady extends ChiefNotReady {
  constructor() {
    super();
    this.message = "The Chief of Staff's chat and threads aren't ready on this server: their database change (migration 0047) hasn't run yet.";
  }
}

/** Something asked of the chat that can't be done, in words (the API says it as 400/404/409). */
export class ChatError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 429 = 400,
  ) {
    super(message);
  }
}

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
    if (["42P01", "42703"].includes(pgCode(e) ?? "")) throw new ChatNotReady();
    throw e;
  }
}

async function rows<T>(db: Db, q: SQL): Promise<T[]> {
  return ((await db.execute(q)) as unknown as { rows: T[] }).rows;
}

const tx = <T>(db: Db, f: (t: Db) => Promise<T>) => db.transaction((t) => f(t as unknown as Db));
const date = (v: unknown): Date | null => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(String(v)));
const ids = (list: readonly number[]) => sql.join(list.map((n) => sql`${n}`), sql`, `);
/** `thread_id = x`, or `thread_id is null` for the main chat */
const inStream = (threadId: number | null) => (threadId === null ? sql`m.thread_id is null` : sql`m.thread_id = ${threadId}`);

// ─── Messages ───────────────────────────────────────────────────────────────

export type ChatMessage = {
  id: number;
  threadId: number | null;
  author: MessageAuthor;
  kind: MessageKind;
  body: string;
  bySubject: string | null;
  byUserId: number | null;
  byName: string | null;
  byAdmin: boolean | null;
  refThreadId: number | null;
  refMessageId: number | null;
  toldAt: Date | null;
  readAt: Date | null;
  answeredAt: Date | null;
  answeredBy: number | null;
  createdAt: Date;
  /** where a person's message came from: null (the page) or the Claude connector (migration 0052; null before it) */
  via?: MessageVia | null;
};

type MessageRow = {
  id: number;
  thread_id: number | null;
  author: MessageAuthor;
  kind: MessageKind;
  body: string;
  by_subject: string | null;
  by_user_id: number | null;
  by_name: string | null;
  by_admin: boolean | null;
  ref_thread_id: number | null;
  ref_message_id: number | null;
  told_at: Date | null;
  read_at: Date | null;
  answered_at: Date | null;
  answered_by: number | null;
  created_at: Date;
  via?: string | null;
};

// (`via` is migration 0052's: read through to_jsonb, null on a database before it)
const M_COLUMNS = sql.raw(
  "m.id, m.thread_id, m.author, m.kind, m.body, m.by_subject, m.by_user_id, m.by_name, m.by_admin, m.ref_thread_id, m.ref_message_id, m.told_at, m.read_at, m.answered_at, m.answered_by, m.created_at, to_jsonb(m) ->> 'via' as via",
);

const messageOf = (r: MessageRow): ChatMessage => ({
  id: r.id,
  threadId: r.thread_id,
  author: r.author,
  kind: r.kind,
  body: r.body,
  bySubject: r.by_subject,
  byUserId: r.by_user_id,
  byName: r.by_name,
  byAdmin: r.by_admin,
  refThreadId: r.ref_thread_id,
  refMessageId: r.ref_message_id,
  toldAt: date(r.told_at),
  readAt: date(r.read_at),
  answeredAt: date(r.answered_at),
  answeredBy: r.answered_by,
  createdAt: date(r.created_at)!,
  via: viaOf(r.via),
});

/** Who writes on the page: a session's subject, user id and name (step 1's Who), and whether an admin now. */
export type Writer = Who & { admin: boolean };

async function systemLine(t: Db, threadId: number | null, body: string): Promise<void> {
  await t.execute(sql`insert into chief_messages (thread_id, author, kind, body) values (${threadId}, 'system', 'event', ${body})`);
}

async function touch(t: Db, threadId: number | null): Promise<void> {
  if (threadId !== null) await t.execute(sql`update chief_threads set changed_at = now() where id = ${threadId}`);
}

/** A closed thread someone writes in opens again (done goes back to working); the line says who. */
async function reopenOnWrite(t: Db, threadId: number, byName: string): Promise<boolean> {
  const r = await rows(
    t,
    sql`update chief_threads set closed_at = null, closed_how = null, closed_by_name = null,
          state = case when state = 'done' then 'working' else state end, state_at = now(), changed_at = now()
        where id = ${threadId} and closed_at is not null returning id`,
  );
  if (r.length) await systemLine(t, threadId, EVENT_LINE.reopenedOnWrite(byName));
  return r.length > 0;
}

async function threadExists(t: Db, threadId: number): Promise<boolean> {
  return (await rows(t, sql`select 1 from chief_threads where id = ${threadId}`)).length > 0;
}

/** How many messages this person wrote in the window (their limit is CHAT_LIMITS.perWindow). */
export async function sentRecently(db: Db, subject: string, windowMs: number = CHAT_LIMITS.windowMs): Promise<number> {
  return ready(async () => {
    const [r] = await rows<{ n: number }>(db, sql`select count(*)::int as n from chief_messages where author = 'user' and by_subject = ${subject} and created_at > now() - ${`${windowMs} milliseconds`}::interval`);
    return r.n;
  });
}

/**
 * A person's message, in the main chat (threadId null) or a thread. The same client key again is the first message
 * (a retried POST); a closed thread opens again. The text is checked by the caller (chat-core's limits). Its
 * attachments are their own uploads, ready (attach-store.ts claimUploads): one that isn't and nothing is kept. `via`
 * (the Claude connector's) is written only when given: a database before migration 0052 then says not ready.
 */
export async function postUserMessage(
  db: Db,
  input: { threadId: number | null; body: string; clientKey?: string | null; attachments?: readonly string[]; via?: MessageVia | null },
  w: Writer,
): Promise<{ message: ChatMessage; repeated: boolean; reopened: boolean }> {
  return ready(() =>
    tx(db, async (t) => {
      if (input.threadId !== null && !(await threadExists(t, input.threadId))) throw new ChatError(`There's no thread T-${input.threadId}.`, 404);
      const key = input.clientKey ?? null;
      const via = input.via ?? null;
      const [r] = await rows<MessageRow>(
        t,
        sql`insert into chief_messages as m (thread_id, author, kind, body, by_subject, by_user_id, by_name, by_admin, client_key${via ? sql`, via` : sql``})
            values (${input.threadId}, 'user', 'text', ${keptText(input.body)}, ${w.subject}, ${w.userId}, ${w.name}, ${w.admin}, ${key}${via ? sql`, ${via}` : sql``})
            on conflict (by_subject, client_key) where client_key is not null do nothing
            returning ${M_COLUMNS}`,
      );
      if (!r) {
        const [first] = await rows<MessageRow>(t, sql`select ${M_COLUMNS} from chief_messages m where m.by_subject = ${w.subject} and m.client_key = ${key}`);
        return { message: messageOf(first), repeated: true, reopened: false };
      }
      await claimUploads(t, r.id, input.attachments ?? [], w.subject);
      const reopened = input.threadId !== null ? await reopenOnWrite(t, input.threadId, w.name) : false;
      await touch(t, input.threadId);
      await t.execute(sql`insert into chief_thread_seen (subject, thread_id, seen_at) values (${w.subject}, ${input.threadId ?? 0}, now()) on conflict (subject, thread_id) do update set seen_at = now()`);
      return { message: messageOf(r), repeated: false, reopened };
    }),
  );
}

/**
 * The chief's message (the CLI's `chat post`): in the main chat or a thread. It answers the messages named in `re`, or
 * else every message of that stream the chief has read and not answered. A closed thread opens again. Its attachments
 * were copied into the store already (attach-disk.ts copyIn) and are recorded with it.
 */
export async function postChiefMessage(
  db: Db,
  input: { threadId: number | null; body: string; re?: readonly number[]; attachments?: readonly StoredFile[] },
): Promise<{ message: ChatMessage; answered: number[] }> {
  return ready(() =>
    tx(db, async (t) => {
      if (input.threadId !== null && !(await threadExists(t, input.threadId))) throw new ChatError(`There's no thread T-${input.threadId}.`, 404);
      const [r] = await rows<MessageRow>(t, sql`insert into chief_messages as m (thread_id, author, kind, body) values (${input.threadId}, 'chief', 'text', ${keptText(input.body)}) returning ${M_COLUMNS}`);
      if (input.attachments?.length) await insertChiefAttachments(t, r.id, input.attachments);
      if (input.threadId !== null) await reopenOnWrite(t, input.threadId, "the chief");
      await touch(t, input.threadId);
      const answered = await answer(t, r.id, input.threadId, input.re ?? []);
      return { message: messageOf(r), answered };
    }),
  );
}

async function answer(t: Db, by: number, threadId: number | null, re: readonly number[]): Promise<number[]> {
  const which = re.length
    ? sql`m.id in (${ids(re)})`
    : sql`${inStream(threadId)} and m.read_at is not null and m.id < ${by}`;
  const done = await rows<{ id: number }>(
    t,
    sql`update chief_messages m set answered_at = now(), answered_by = ${by}, read_at = coalesce(m.read_at, now()), told_at = coalesce(m.told_at, now())
        where m.author = 'user' and m.kind in ('text', 'split') and m.answered_at is null and ${which} returning m.id`,
  );
  return done.map((x) => x.id).sort((a, b) => a - b);
}

/** A stream's messages, oldest first: the last `limit` before `before` (null: the latest), and whether there are more. */
export async function listStream(db: Db, threadId: number | null, opts: { before?: number | null; limit?: number } = {}): Promise<{ messages: ChatMessage[]; hasMore: boolean }> {
  return ready(async () => {
    const limit = Math.max(1, Math.min(opts.limit ?? CHAT_LIMITS.page, 200));
    const list = await rows<MessageRow>(
      db,
      sql`select ${M_COLUMNS} from chief_messages m where ${inStream(threadId)} ${opts.before ? sql`and m.id < ${opts.before}` : sql``} order by m.id desc limit ${limit + 1}`,
    );
    return { messages: list.slice(0, limit).reverse().map(messageOf), hasMore: list.length > limit };
  });
}

/** This person's message kept under one of these client keys (a retried call), or null. */
export async function messageByClientKeys(db: Db, subject: string, keys: readonly string[]): Promise<ChatMessage | null> {
  return ready(async () => {
    if (!keys.length) return null;
    const [r] = await rows<MessageRow>(
      db,
      sql`select ${M_COLUMNS} from chief_messages m where m.by_subject = ${subject} and m.client_key in (${sql.join(
        keys.map((k) => sql`${k}`),
        sql`, `,
      )}) order by m.id limit 1`,
    );
    return r ? messageOf(r) : null;
  });
}

export async function messagesByIds(db: Db, list: readonly number[]): Promise<ChatMessage[]> {
  return ready(async () => {
    if (!list.length) return [];
    return (await rows<MessageRow>(db, sql`select ${M_COLUMNS} from chief_messages m where m.id in (${ids(list)}) order by m.id`)).map(messageOf);
  });
}

// ─── What the chief reads ───────────────────────────────────────────────────

/** A message as the chief reads it: its thread's title, its author's standing (then and now), the message it refers to. */
export type ReadMessage = ChatMessage & {
  threadTitle: string | null;
  standing: Standing | null;
  standingNote: string | null;
  ref: { id: number; byName: string | null; standing: Standing | null; body: string } | null;
};

type ReadRow = MessageRow & {
  thread_title: string | null;
  now_role: string | null;
  now_enabled: boolean | null;
  ref_id: number | null;
  ref_by_name: string | null;
  ref_by_admin: boolean | null;
  ref_by_subject: string | null;
  ref_by_user_id: number | null;
  ref_body: string | null;
  ref_now_role: string | null;
  ref_now_enabled: boolean | null;
};

const roleOf = (r: string | null): Standing | null => (r === "admin" || r === "member" ? r : null);

async function readRows(db: Db, where: SQL, order: SQL = sql`m.id`, limit = 200): Promise<ReadMessage[]> {
  const list = await rows<ReadRow>(
    db,
    sql`select ${M_COLUMNS}, t.title as thread_title, u."role" as now_role, u.enabled as now_enabled,
               r.id as ref_id, r.by_name as ref_by_name, r.by_admin as ref_by_admin, r.by_subject as ref_by_subject, r.by_user_id as ref_by_user_id,
               r.body as ref_body, ru."role" as ref_now_role, ru.enabled as ref_now_enabled
        from chief_messages m
        left join chief_threads t on t.id = m.thread_id
        left join admin_users u on u.id = m.by_user_id
        left join chief_messages r on r.id = m.ref_message_id
        left join admin_users ru on ru.id = r.by_user_id
        where ${where} order by ${order} limit ${limit}`,
  );
  return list.map((r) => {
    const m = messageOf(r);
    const st = m.author === "user" ? standingOf({ subject: m.bySubject, byAdmin: m.byAdmin, userId: m.byUserId }, r.now_role === null && r.now_enabled === null ? null : { role: roleOf(r.now_role), enabled: r.now_enabled }) : null;
    const refSt =
      r.ref_id !== null && r.ref_by_subject !== null
        ? standingOf({ subject: r.ref_by_subject, byAdmin: r.ref_by_admin, userId: r.ref_by_user_id }, r.ref_now_role === null && r.ref_now_enabled === null ? null : { role: roleOf(r.ref_now_role), enabled: r.ref_now_enabled }).standing
        : null;
    return {
      ...m,
      threadTitle: r.thread_title,
      standing: st?.standing ?? null,
      standingNote: st?.note ?? null,
      ref: r.ref_id !== null ? { id: r.ref_id, byName: r.ref_by_name, standing: refSt, body: r.ref_body ?? "" } : null,
    };
  });
}

/** People's messages the chief hasn't read, oldest first (at most 100 a time). */
export async function unreadForChief(db: Db, limit = 100): Promise<ReadMessage[]> {
  return ready(() => readRows(db, sql`m.author = 'user' and m.read_at is null`, sql`m.id`, limit));
}

/** These messages, as the chief reads them. */
export async function readByIds(db: Db, list: readonly number[]): Promise<ReadMessage[]> {
  return ready(async () => (list.length ? readRows(db, sql`m.id in (${ids(list)})`) : []));
}

/** A stream's last `limit` messages as the chief reads them, oldest first. */
export async function readStream(db: Db, threadId: number | null, limit = 30): Promise<ReadMessage[]> {
  return ready(async () => (await readRows(db, inStream(threadId), sql`m.id desc`, limit)).reverse());
}

/**
 * A stream's latest people's messages the chief was told of (or read), with when: the "at work" blocks under them
 * (at-work-api.ts, at-work-core.ts workBlocks). Among the stream's last 60 messages (its index, so an ask never walks
 * a long stream), those told in the last 3 days, the latest `limit`.
 */
export async function toldMessages(db: Db, threadId: number | null, limit = 20): Promise<{ id: number; threadId: number | null; toldAt: Date | null; readAt: Date | null; answeredAt: Date | null }[]> {
  return ready(async () => {
    const list = await rows<{ id: number; thread_id: number | null; told_at: unknown; read_at: unknown; answered_at: unknown }>(
      db,
      sql`select x.id, x.thread_id, x.told_at, x.read_at, x.answered_at
          from (select m.id, m.thread_id, m.author, m.kind, m.told_at, m.read_at, m.answered_at from chief_messages m where ${inStream(threadId)} order by m.id desc limit 60) x
          where x.author = 'user' and x.kind in ('text', 'split') and coalesce(x.told_at, x.read_at) > now() - interval '3 days'
          order by x.id desc limit ${Math.max(1, Math.min(limit, 50))}`,
    );
    return list.map((r) => ({ id: Number(r.id), threadId: r.thread_id === null ? null : Number(r.thread_id), toldAt: date(r.told_at), readAt: date(r.read_at), answeredAt: date(r.answered_at) }));
  });
}

/** The chief read them: read, and told (it knows of them), whatever the line did. */
export async function markRead(db: Db, list: readonly number[]): Promise<number> {
  return ready(async () => {
    if (!list.length) return 0;
    return (await rows(db, sql`update chief_messages set read_at = now(), told_at = coalesce(told_at, now()) where author = 'user' and read_at is null and id in (${ids(list)}) returning id`)).length;
  });
}

// ─── Telling the chief (delivery.ts) ────────────────────────────────────────

/** People's messages the chief wasn't told of and hasn't read, oldest first. */
export async function untoldChat(db: Db): Promise<ChatPending[]> {
  return ready(async () => {
    const list = await rows<{ id: number; thread_id: number | null; by_name: string | null }>(
      db,
      sql`select id, thread_id, by_name from chief_messages where author = 'user' and told_at is null and read_at is null order by id limit 200`,
    );
    return list.map((r) => ({ id: r.id, threadId: r.thread_id, by: r.by_name ?? "a user" }));
  });
}

export async function chatToldDone(db: Db, list: readonly number[]): Promise<void> {
  if (!list.length) return;
  await ready(() => db.execute(sql`update chief_messages set told_at = now() where told_at is null and id in (${ids(list)})`));
}

/** How many of people's messages wait to be told (the page's banner). */
export async function untoldCount(db: Db): Promise<number> {
  return ready(async () => (await rows<{ n: number }>(db, sql`select count(*)::int as n from chief_messages where author = 'user' and told_at is null and read_at is null`))[0].n);
}

// ─── Threads ────────────────────────────────────────────────────────────────

export type Thread = {
  id: number;
  title: string;
  project: string | null;
  ticket: number | null;
  summary: string | null;
  summaryAt: Date | null;
  state: ThreadState;
  stateAt: Date;
  origin: ThreadOrigin;
  fromMessageId: number | null;
  createdBySubject: string | null;
  createdByName: string | null;
  createdAt: Date;
  changedAt: Date;
  closedAt: Date | null;
  closedHow: "auto" | "admin" | "chief" | null;
  closedByName: string | null;
};

/** A thread with what the rail, the panel and auto-closing need to know of its decisions, workers and messages. */
export type ActiveWorker = Pick<Worker, "name" | "model" | "state">;

export type ThreadFacts = Thread & {
  openDecisions: number;
  waitingDecisions: number;
  answeredDecisions: number;
  liveWorkers: number;
  /** of them, the ones running (the rest wait) */
  runningWorkers: number;
  chiefActiveAt?: Date | null;
  activeWorkers?: ActiveWorker[];
  /** when the earliest live worker started */
  startedLive: Date | null;
  unanswered: number;
  messages: number;
  lastOutcomeAt: Date | null;
  lastOutcome: string | null;
  lastActivityAt: Date | null;
  /** its last change of any kind (decisions and workers included): the rail's "changed since you looked" */
  lastChangeAt: Date;
};

type ThreadRow = {
  id: number;
  title: string;
  project: string | null;
  ticket: number | null;
  summary: string | null;
  summary_at: Date | null;
  state: ThreadState;
  state_at: Date;
  origin: ThreadOrigin;
  from_message_id: number | null;
  created_by_subject: string | null;
  created_by_name: string | null;
  created_at: Date;
  changed_at: Date;
  closed_at: Date | null;
  closed_how: "auto" | "admin" | "chief" | null;
  closed_by_name: string | null;
};

type FactsRow = ThreadRow & {
  open_decisions: number;
  waiting_decisions: number;
  answered_decisions: number;
  decisions_changed: Date | null;
  last_outcome_at: Date | null;
  last_outcome: string | null;
  live_workers: number;
  running_workers: number;
  chief_read_at: Date | null;
  chief_post_at: Date | null;
  active_workers: ActiveWorker[] | null;
  started_live: Date | null;
  workers_changed: Date | null;
  unanswered: number;
  messages: number;
  last_message_at: Date | null;
};

const T_COLUMNS = sql.raw(
  "t.id, t.title, t.project, t.ticket, t.summary, t.summary_at, t.state, t.state_at, t.origin, t.from_message_id, t.created_by_subject, t.created_by_name, t.created_at, t.changed_at, t.closed_at, t.closed_how, t.closed_by_name",
);

const threadOf = (r: ThreadRow): Thread => ({
  id: r.id,
  title: r.title,
  project: r.project,
  ticket: r.ticket,
  summary: r.summary,
  summaryAt: date(r.summary_at),
  state: r.state,
  stateAt: date(r.state_at)!,
  origin: r.origin,
  fromMessageId: r.from_message_id,
  createdBySubject: r.created_by_subject,
  createdByName: r.created_by_name,
  createdAt: date(r.created_at)!,
  changedAt: date(r.changed_at)!,
  closedAt: date(r.closed_at),
  closedHow: r.closed_how,
  closedByName: r.closed_by_name,
});

const latest = (...ds: (Date | null)[]): Date | null => ds.reduce<Date | null>((a, d) => (d && (!a || d > a) ? d : a), null);

const factsOf = (r: FactsRow): ThreadFacts => {
  const t = threadOf(r);
  const lastOutcomeAt = latest(date(r.last_outcome_at), t.state === "done" ? t.stateAt : null);
  return {
    ...t,
    openDecisions: r.open_decisions,
    waitingDecisions: r.waiting_decisions,
    answeredDecisions: r.answered_decisions,
    liveWorkers: r.live_workers,
    runningWorkers: r.running_workers,
    chiefActiveAt: latest(date(r.chief_read_at),
      t.stateAt > t.createdAt && t.stateAt > (date(r.chief_post_at) ?? t.createdAt) ? t.stateAt : null),
    activeWorkers: r.active_workers ?? [],
    startedLive: date(r.started_live),
    unanswered: r.unanswered,
    messages: r.messages,
    lastOutcomeAt,
    lastOutcome: r.last_outcome ?? (t.state === "done" ? "done" : null),
    lastActivityAt: latest(date(r.last_message_at), t.summaryAt),
    lastChangeAt: latest(t.changedAt, date(r.decisions_changed), date(r.workers_changed))!,
  };
};

/** What auto-closing looks at, from a thread's facts. */
export const closeFactsOf = (f: ThreadFacts): CloseFacts => ({
  closedAt: f.closedAt,
  state: f.state,
  openDecisions: f.openDecisions,
  answeredDecisions: f.answeredDecisions,
  liveWorkers: f.liveWorkers,
  unanswered: f.unanswered,
  lastOutcomeAt: f.lastOutcomeAt,
  lastActivityAt: f.lastActivityAt,
});

async function facts(db: Db, where: SQL, order: SQL = sql`t.id`, limit = 500): Promise<ThreadFacts[]> {
  const list = await rows<FactsRow>(
    db,
    sql`select ${T_COLUMNS},
          coalesce(dc.open, 0)::int as open_decisions, coalesce(dc.waiting, 0)::int as waiting_decisions, coalesce(dc.answered, 0)::int as answered_decisions, dc.changed as decisions_changed,
          oc.created_at as last_outcome_at, oc.outcome as last_outcome,
          coalesce(wc.live, 0)::int as live_workers, coalesce(wc.running, 0)::int as running_workers, wc.active_workers, wc.started_live, wc.changed as workers_changed,
          mc.chief_read_at, mc.chief_post_at, coalesce(mc.unanswered, 0)::int as unanswered, coalesce(mc.n, 0)::int as messages, mc.last_at as last_message_at
        from chief_threads t
        left join lateral (
          select count(*) filter (where d.state = 'open') as open,
                 count(*) filter (where d.state = 'open' and (d.snoozed_until is null or d.snoozed_until <= now())) as waiting,
                 count(*) filter (where d.state = 'answered') as answered, max(d.updated_at) as changed
          from chief_decisions d where d.thread_id = t.id) dc on true
        left join lateral (
          select e.created_at, e.outcome from chief_decision_events e join chief_decisions d on d.id = e.decision_id
          where d.thread_id = t.id and e.type = 'outcome' order by e.created_at desc, e.id desc limit 1) oc on true
        left join lateral (
          select count(*) filter (where w.state in ('running', 'waiting')) as live, count(*) filter (where w.state = 'running') as running,
                 json_agg(json_build_object('name', w.name, 'state', w.state, 'model',
                   coalesce(nullif(to_jsonb(w)->>'model', ''), case when w.agent_id like 'muse-%' then 'Muse'
                     when w.agent_id like 'codex-%' then 'Codex' end)) order by w.started_at, w.id)
                   filter (where w.state in ('running', 'waiting')) as active_workers,
                 min(w.started_at) filter (where w.state in ('running', 'waiting')) as started_live, max(w.updated_at) as changed
          from chief_thread_workers w where w.thread_id = t.id) wc on true
        left join lateral (
          select max(m.read_at) filter (where m.author = 'user' and m.answered_at is null) as chief_read_at,
                 max(m.created_at) filter (where m.author = 'chief') as chief_post_at,
                 count(*) filter (where m.author = 'user' and m.kind in ('text', 'split') and m.answered_at is null) as unanswered,
                 count(*) filter (where m.kind <> 'event') as n, max(m.created_at) filter (where m.kind <> 'event') as last_at
          from chief_messages m where m.thread_id = t.id) mc on true
        where ${where} order by ${order} limit ${limit}`,
  );
  return list.map(factsOf);
}

/** Every open thread, and those closed or done in the last `recentDays` (at most `recentLimit`, the latest first). */
export async function listThreads(db: Db, opts: { recentDays?: number; recentLimit?: number } = {}): Promise<ThreadFacts[]> {
  return ready(async () => {
    const days = `${opts.recentDays ?? 3} days`;
    const open = await facts(db, sql`t.closed_at is null`);
    const recent = await facts(db, sql`t.closed_at is not null and t.closed_at > now() - ${days}::interval`, sql`t.closed_at desc`, opts.recentLimit ?? 30);
    return [...open, ...recent];
  });
}

export async function threadsByIds(db: Db, list: readonly number[]): Promise<ThreadFacts[]> {
  return ready(async () => (list.length ? facts(db, sql`t.id in (${ids(list)})`) : []));
}

export async function getThread(db: Db, id: number): Promise<ThreadFacts | null> {
  return (await threadsByIds(db, [id]))[0] ?? null;
}

/** Threads whose title (or "where it stands") has these words, the latest first, closed ones too. */
export async function searchThreads(db: Db, q: string, limit = 30): Promise<ThreadFacts[]> {
  return ready(async () => {
    const words = q.trim().split(/\s+/).filter(Boolean).slice(0, 6);
    if (!words.length) return [];
    const like = (w: string) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    // (also the project's folder name, and its display name when the server knows one; and its number: "T-13", "t13",
    // "#13" or "13" finds T-13, as the page's threadMatches)
    const where = sql.join(
      words.map((w) => {
        const n = parseRef(w, "T");
        return sql`(${n !== null ? sql`t.id = ${n} or ` : sql``}t.title ilike ${like(w)} or coalesce(t.summary, '') ilike ${like(w)} or coalesce(t.project, '') ilike ${like(w)}
        or exists (select 1 from projects p where p.slug = t.project and coalesce(p.name, '') ilike ${like(w)}))`;
      }),
      sql` and `,
    );
    return facts(db, where, sql`t.changed_at desc`, limit);
  });
}

/** How many closed in the last `days`. */
export async function closedSince(db: Db, days = 7): Promise<number> {
  return ready(async () => (await rows<{ n: number }>(db, sql`select count(*)::int as n from chief_threads where closed_at > now() - ${`${days} days`}::interval`))[0].n);
}

/** The threads made from these main-chat messages (split, or opened by the chief from them). */
export async function threadsFrom(db: Db, messageIds: readonly number[]): Promise<{ messageId: number; threadId: number }[]> {
  return ready(async () => {
    if (!messageIds.length) return [];
    const list = await rows<{ id: number; from_message_id: number }>(db, sql`select id, from_message_id from chief_threads where from_message_id in (${ids(messageIds)}) order by id`);
    return list.map((r) => ({ messageId: r.from_message_id, threadId: r.id }));
  });
}

export type OpenThreadInput = {
  title: string;
  origin: ThreadOrigin;
  project?: string | null;
  ticket?: number | null;
  summary?: string | null;
  /** a main-chat message it comes from */
  fromMessageId?: number | null;
  /** a person's first message in it (New thread on the page) */
  firstBody?: string | null;
  /** a person's note on a split */
  note?: string | null;
  /** the person, for a thread opened on the page; none for the chief's */
  by?: Writer | null;
  /**
   * The first message's client key: a call made again with it is the thread opened the first time (`repeated`), never
   * a second one (an advisory lock on the key, so two at once wait for each other).
   */
  firstClientKey?: string | null;
  /** where the first message came from (the Claude connector's; migration 0052) */
  firstVia?: MessageVia | null;
  /** the first message's attachments: the person's own uploads, ready (claimUploads, as a message's); the page's New request box */
  firstAttachments?: readonly string[];
  /** more to write in the same transaction once the thread is there (the connector's mcp_tasks row) */
  inTx?: (t: Db, threadId: number) => Promise<void>;
};

/**
 * A new thread. The chief's (`thread open`) from a main-chat message posts a pointer card in the main chat, which
 * answers that message. A person's from a main-chat message (split) starts with a `split` message naming it, which
 * the chief is told of; a person's new request (the rail's box) starts with their first message and its attachments,
 * all in one transaction: an upload that isn't theirs and ready, and there is no thread.
 */
export async function openThread(db: Db, input: OpenThreadInput): Promise<{ thread: ThreadFacts; messages: ChatMessage[]; repeated: boolean }> {
  return ready(async () => {
    let repeated = false;
    const id = await tx(db, async (t) => {
      const key = input.firstBody && input.by ? (input.firstClientKey ?? null) : null;
      if (key && input.by) {
        await t.execute(sql`select pg_advisory_xact_lock(hashtext(${`chief-thread:${input.by.subject}:${key}`}))`);
        const [first] = await rows<{ thread_id: number | null }>(t, sql`select thread_id from chief_messages where by_subject = ${input.by.subject} and client_key = ${key}`);
        if (first?.thread_id) {
          repeated = true;
          return first.thread_id;
        }
      }
      let from: MessageRow | undefined;
      if (input.fromMessageId) {
        [from] = await rows<MessageRow>(t, sql`select ${M_COLUMNS} from chief_messages m where m.id = ${input.fromMessageId}`);
        if (!from) throw new ChatError(`There's no message M-${input.fromMessageId}.`, 404);
        if (from.thread_id !== null) throw new ChatError(`M-${input.fromMessageId} is in thread T-${from.thread_id}, not in General (the main chat): only a message of General becomes a thread.`, 409);
        if (from.author === "system") throw new ChatError("A line of the page's own doesn't become a thread.", 409);
      }
      const by = input.by ?? null;
      const [r] = await rows<{ id: number }>(
        t,
        sql`insert into chief_threads (title, project, ticket, summary, summary_at, origin, from_message_id, created_by_subject, created_by_name)
            values (${keptText(input.title)}, ${input.project ?? null}, ${input.ticket ?? null}, ${input.summary ? keptText(input.summary) : null}, ${input.summary ? sql`now()` : null},
                    ${input.origin}, ${from?.id ?? null}, ${by?.subject ?? null}, ${by?.name ?? null})
            returning id`,
      );
      const tid = r.id;
      if (from && input.origin === "chief") {
        const [card] = await rows<{ id: number }>(
          t,
          sql`insert into chief_messages (thread_id, author, kind, body, ref_thread_id, ref_message_id) values (null, 'chief', 'pointer', '', ${tid}, ${from.id}) returning id`,
        );
        if (from.author === "user") await answer(t, card.id, null, [from.id]);
      } else if (from && by) {
        await t.execute(
          sql`insert into chief_messages (thread_id, author, kind, body, by_subject, by_user_id, by_name, by_admin, ref_message_id)
              values (${tid}, 'user', 'split', ${input.note ? keptText(input.note) : ""}, ${by.subject}, ${by.userId}, ${by.name}, ${by.admin}, ${from.id})`,
        );
      }
      if (input.firstBody && by) {
        const via = input.firstVia ?? null;
        const [first] = await rows<{ id: number }>(
          t,
          sql`insert into chief_messages (thread_id, author, kind, body, by_subject, by_user_id, by_name, by_admin, client_key${via ? sql`, via` : sql``})
              values (${tid}, 'user', 'text', ${keptText(input.firstBody)}, ${by.subject}, ${by.userId}, ${by.name}, ${by.admin}, ${key}${via ? sql`, ${via}` : sql``})
              returning id`,
        );
        if (input.firstAttachments?.length) await claimUploads(t, first.id, input.firstAttachments, by.subject);
      }
      if (by) await t.execute(sql`insert into chief_thread_seen (subject, thread_id, seen_at) values (${by.subject}, ${tid}, now()) on conflict (subject, thread_id) do update set seen_at = now()`);
      if (input.inTx) await input.inTx(t, tid);
      return tid;
    });
    return { thread: (await getThread(db, id))!, messages: (await listStream(db, id)).messages, repeated };
  });
}

/** "Where it stands", replaced in place. */
export async function setSummary(db: Db, id: number, text: string): Promise<ThreadFacts> {
  return ready(async () => {
    const done = await rows(db, sql`update chief_threads set summary = ${keptText(text) || null}, summary_at = now(), changed_at = now() where id = ${id} returning id`);
    if (!done.length) throw new ChatError(`There's no thread T-${id}.`, 404);
    return (await getThread(db, id))!;
  });
}

/**
 * A thread's project set (a folder name) or cleared (null), afterwards; `by` is who moved it ("the chief" for the CLI's
 * `thread project`). A change writes a line in the thread ("Paul moved this thread from chetani to cluj-twin.", its
 * timeline's row, which the chief reads with the thread) and nothing else: its own change, not news to anyone's rail
 * dot, and no message the chief's terminal is told of. The same project again changes nothing.
 */
export async function setThreadProject(db: Db, id: number, project: string | null, by = "the chief"): Promise<ThreadFacts> {
  return ready(async () => {
    await tx(db, async (t) => {
      const [before] = await rows<{ project: string | null }>(t, sql`select project from chief_threads where id = ${id} for update`);
      if (!before) throw new ChatError(`There's no thread T-${id}.`, 404);
      if ((before.project ?? null) === project) return;
      await t.execute(sql`update chief_threads set project = ${project} where id = ${id}`);
      await systemLine(t, id, EVENT_LINE.projectMoved(keptText(by).slice(0, 60) || "someone", before.project, project));
    });
    return (await getThread(db, id))!;
  });
}

/** The project a ticket (a task's number) belongs to, by folder name: null for a number no project has. */
export async function ticketProject(db: Db, ticket: number): Promise<string | null> {
  try {
    const [r] = await rows<{ slug: string }>(db, sql`select p.slug from tasks t join projects p on p.id = t.project_id where t.id = ${ticket}`);
    return r?.slug ?? null;
  } catch (e) {
    const code = (e as { code?: string; cause?: { code?: string } })?.code ?? (e as { cause?: { code?: string } })?.cause?.code;
    if (code === "42P01" || code === "42703") return null;
    throw e;
  }
}

/** The server's projects (not archived) for naming and choosing: none where the table isn't there. */
export async function projectChoices(db: Db): Promise<{ slug: string; name: string | null }[]> {
  try {
    return await rows<{ slug: string; name: string | null }>(db, sql`select slug, name from projects where not archived order by slug`);
  } catch (e) {
    const code = (e as { code?: string; cause?: { code?: string } })?.code ?? (e as { cause?: { code?: string } })?.cause?.code;
    if (code === "42P01" || code === "42703") return [];
    throw e;
  }
}

/** The chief sets a thread's state; a closed thread set to a state opens again. A line says so when it changes. */
export async function setThreadState(db: Db, id: number, state: ThreadState): Promise<ThreadFacts> {
  return ready(async () => {
    await tx(db, async (t) => {
      const [before] = await rows<{ state: ThreadState; closed_at: Date | null }>(t, sql`select state, closed_at from chief_threads where id = ${id} for update`);
      if (!before) throw new ChatError(`There's no thread T-${id}.`, 404);
      if (before.state === state && !before.closed_at) {
        if (state === "working") await t.execute(sql`update chief_threads set state_at = now() where id = ${id}`);
        return;
      }
      await t.execute(sql`update chief_threads set state = ${state}, state_at = now(), changed_at = now(), closed_at = null, closed_how = null, closed_by_name = null where id = ${id}`);
      await systemLine(t, id, before.closed_at ? EVENT_LINE.reopenedByChief(state) : EVENT_LINE.marked(state));
    });
    return (await getThread(db, id))!;
  });
}

/** Close a thread (an admin on the page, the chief, or the sweep's auto-close). False when it was closed already. */
export async function closeThread(db: Db, id: number, how: "auto" | "admin" | "chief", byName: string | null, why?: string | null): Promise<boolean> {
  return ready(() =>
    tx(db, async (t) => {
      const r = await rows(t, sql`update chief_threads set closed_at = now(), closed_how = ${how}, closed_by_name = ${byName}, changed_at = now() where id = ${id} and closed_at is null returning id`);
      if (!r.length) {
        if (!(await threadExists(t, id))) throw new ChatError(`There's no thread T-${id}.`, 404);
        return false;
      }
      const words = how === "auto" ? EVENT_LINE.closedAuto() : how === "chief" ? EVENT_LINE.closedByChief(why ? keptText(why) : null) : EVENT_LINE.closedBy(byName);
      await systemLine(t, id, words);
      return true;
    }),
  );
}

/** Open a closed thread again (an admin on the page). False when it wasn't closed. */
export async function reopenThread(db: Db, id: number, byName: string): Promise<boolean> {
  return ready(() =>
    tx(db, async (t) => {
      const r = await rows(
        t,
        sql`update chief_threads set closed_at = null, closed_how = null, closed_by_name = null, state = case when state = 'done' then 'working' else state end, state_at = now(), changed_at = now()
            where id = ${id} and closed_at is not null returning id`,
      );
      if (!r.length) {
        if (!(await threadExists(t, id))) throw new ChatError(`There's no thread T-${id}.`, 404);
        return false;
      }
      await systemLine(t, id, EVENT_LINE.reopenedBy(byName));
      return true;
    }),
  );
}

/** The threads that close themselves now (autoCloseDue), closed. Returns their ids. */
export async function closeDue(db: Db, now = new Date()): Promise<number[]> {
  const open = await ready(() => facts(db, sql`t.closed_at is null`));
  const due = open.filter((f) => autoCloseDue(closeFactsOf(f), now)).map((f) => f.id);
  const closed: number[] = [];
  for (const id of due) if (await closeThread(db, id, "auto", null)) closed.push(id);
  return closed;
}

// ─── Workers ────────────────────────────────────────────────────────────────

export type Worker = { id: number; threadId: number; name: string; state: WorkerState; note: string | null; agentId: string | null; model: string | null; startedAt: Date; updatedAt: Date };

// (`model` is migration 0054's: absent from `select *` on a database before it, so null there)
type WorkerRow = { id: number; thread_id: number; name: string; state: WorkerState; note: string | null; agent_id: string | null; model?: string | null; started_at: Date; updated_at: Date };
const workerOf = (r: WorkerRow): Worker => ({
  id: r.id,
  threadId: r.thread_id,
  name: r.name,
  state: r.state,
  note: r.note,
  // External usage references cannot open a Claude agent in the team overlay.
  agentId: /^(?:muse|codex)-/.test(r.agent_id ?? "") ? null : r.agent_id ?? null,
  model: r.model ?? null,
  startedAt: date(r.started_at)!,
  updatedAt: date(r.updated_at)!,
});

/** A sub-agent's id as the Agent tool gives it (agent-team's AGENT_ID_RE). */
export const AGENT_ID = /^[0-9A-Za-z][0-9A-Za-z_-]{3,80}$/;

/** Migration 0054 ran (chief_thread_workers.model): asked only when a model is given. */
async function workerModelReady(db: Db): Promise<boolean> {
  const r = await rows(db, sql`select 1 from information_schema.columns where table_schema = current_schema() and table_name = 'chief_thread_workers' and column_name = 'model'`);
  return r.length > 0;
}

/**
 * The chief reports a worker of a thread (by its name in that thread): its state, a note and the model it runs on,
 * updated in place (a note or a model not given is kept; given empty, cleared). A line in the thread when it starts or
 * its state changes, never for a note alone (no message per battle). The model is written only when given, so a
 * report without one works on a database before migration 0054; one with it there is refused in words.
 */
export async function reportWorker(db: Db, threadId: number, w: { name: string; state: WorkerState; note?: string | null; agentId?: string | null; model?: string | null }): Promise<Worker> {
  if (w.agentId && !AGENT_ID.test(w.agentId)) throw new ChatError("--agent is the id the Agent tool gave the sub-agent (letters, digits, - and _).", 400);
  const modelRefused = w.model ? staffModelRefusal(w.model) : null;
  if (modelRefused) throw new ChatError(`--model ${modelRefused}.`, 400);
  return ready(() =>
    tx(db, async (t) => {
      if (!(await threadExists(t, threadId))) throw new ChatError(`There's no thread T-${threadId}.`, 404);
      const withModel = w.model !== undefined;
      if (withModel && !(await workerModelReady(t))) throw new ChatError("--model needs the database change of migration 0054 (npm run db:migrate in the admin); report it without --model until then.", 409);
      const [before] = await rows<WorkerRow>(t, sql`select * from chief_thread_workers where thread_id = ${threadId} and name = ${w.name} for update`);
      const note = w.note === undefined ? (before?.note ?? null) : w.note ? keptText(w.note) : null;
      const agentId = w.agentId === undefined ? (before?.agent_id ?? null) : w.agentId || null;
      const model = w.model ? w.model : null;
      const [r] = before
        ? await rows<WorkerRow>(
            t,
            sql`update chief_thread_workers set state = ${w.state}, note = ${note}, agent_id = ${agentId}${withModel ? sql`, model = ${model}` : sql``}, updated_at = now(),
                  started_at = case when ${liveWorker(w.state)}::boolean and state not in ('running', 'waiting') then now() else started_at end
                where id = ${before.id} returning *`,
          )
        : await rows<WorkerRow>(
            t,
            sql`insert into chief_thread_workers (thread_id, name, state, note, agent_id${withModel ? sql`, model` : sql``})
                values (${threadId}, ${w.name}, ${w.state}, ${note}, ${agentId}${withModel ? sql`, ${model}` : sql``}) returning *`,
          );
      if (!before || before.state !== w.state) {
        await systemLine(t, threadId, EVENT_LINE.staff(w.name, w.state, note));
        await touch(t, threadId);
      }
      return workerOf(r);
    }),
  );
}

/**
 * A thread's own lines (what happened in it: staff, states, closes; chat-core's EVENT_LINE), oldest first, the latest
 * 500 at most: the timeline reads them, whatever page of the stream is shown.
 */
export async function threadLines(db: Db, threadId: number, limit = 500): Promise<{ id: number; at: Date; body: string }[]> {
  return ready(async () =>
    (
      await rows<{ id: number; body: string; created_at: Date }>(
        db,
        sql`select id, body, created_at from chief_messages where thread_id = ${threadId} and author = 'system' and kind = 'event' order by id desc limit ${limit}`,
      )
    )
      .reverse()
      .map((r) => ({ id: r.id, at: date(r.created_at)!, body: r.body })),
  );
}

export async function workersOf(db: Db, threadId: number): Promise<Worker[]> {
  return ready(async () =>
    (await rows<WorkerRow>(db, sql`select * from chief_thread_workers where thread_id = ${threadId} order by case when state in ('running', 'waiting') then 0 else 1 end, started_at, id`)).map(workerOf),
  );
}

// ─── Decisions in threads ───────────────────────────────────────────────────

/** A decision belongs to a thread (decide open --thread): its thread changes, and a line in the thread says it was asked. */
export async function attachDecision(db: Db, number: number, threadId: number, title: string): Promise<boolean> {
  return ready(() =>
    tx(db, async (t) => {
      if (!(await threadExists(t, threadId))) throw new ChatError(`There's no thread T-${threadId}.`, 404);
      const r = await rows(t, sql`update chief_decisions set thread_id = ${threadId} where id = ${number} and thread_id is distinct from ${threadId} returning id`);
      if (!r.length) return false;
      await systemLine(t, threadId, EVENT_LINE.decisionAsked(number, title));
      await touch(t, threadId);
      return true;
    }),
  );
}

/** Every thread's workers live now or ended in the last hour, with their threads' titles (the page's team). */
export async function teamWorkers(db: Db): Promise<(Worker & { threadTitle: string })[]> {
  return ready(async () =>
    (
      await rows<WorkerRow & { title: string }>(
        db,
        sql`select w.*, t.title from chief_thread_workers w join chief_threads t on t.id = w.thread_id
            where w.state in ('running', 'waiting') or w.updated_at > now() - interval '1 hour' order by w.started_at, w.id`,
      )
    ).map((r) => ({ ...workerOf(r), threadTitle: r.title })),
  );
}

/** A thread's decisions, by number. */
export async function decisionsOfThread(db: Db, threadId: number): Promise<number[]> {
  return ready(async () => (await rows<{ id: number }>(db, sql`select id from chief_decisions where thread_id = ${threadId} order by id`)).map((r) => r.id));
}

// ─── Who looked when ────────────────────────────────────────────────────────

/** This person looked at a thread (0: the main chat) now. */
export async function markSeen(db: Db, subject: string, threadId: number): Promise<void> {
  await ready(() => db.execute(sql`insert into chief_thread_seen (subject, thread_id, seen_at) values (${subject}, ${threadId}, now()) on conflict (subject, thread_id) do update set seen_at = now()`));
}

export async function seenBy(db: Db, subject: string): Promise<Map<number, Date>> {
  return ready(async () => new Map((await rows<{ thread_id: number; seen_at: Date }>(db, sql`select thread_id, seen_at from chief_thread_seen where subject = ${subject}`)).map((r) => [r.thread_id, date(r.seen_at)!])));
}

/**
 * The chief's answers to this person they haven't looked at: the chief's messages that answered one of theirs (a
 * reply, a pointer card into a thread made of it), posted after their last look at that stream. The browser tab's
 * count (with the decisions waiting, for an admin).
 */
export async function unseenAnswers(db: Db, subject: string): Promise<number> {
  return ready(async () => {
    const [r] = await rows<{ n: number }>(
      db,
      sql`select count(distinct c.id)::int as n from chief_messages u
          join chief_messages c on c.id = u.answered_by and c.author = 'chief'
          left join chief_thread_seen s on s.subject = ${subject} and s.thread_id = coalesce(c.thread_id, 0)
          where u.by_subject = ${subject} and u.author = 'user' and (s.seen_at is null or c.created_at > s.seen_at)`,
    );
    return r?.n ?? 0;
  });
}

/** When the main chat last had a message (people's and the chief's, not the page's lines). */
export async function mainChangedAt(db: Db): Promise<Date | null> {
  return ready(async () => date((await rows<{ at: Date | null }>(db, sql`select max(created_at) as at from chief_messages where thread_id is null and kind <> 'event'`))[0]?.at));
}
