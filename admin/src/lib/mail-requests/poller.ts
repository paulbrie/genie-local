// Requests by email, the reader (poller.test.ts, against a fake manager): while reading is on, it asks the manager's
// mail_inbox for what arrived after its cursor, decides what each mail does (core.ts) and logs it, the rows and the
// new cursor in one transaction. While Settings → Email says "only log", that's all (a trial: "would"); once it says
// "create requests and answer", mail received from then on gets its work in the same transaction (act-core.ts
// planOf), which the worker (work.ts) does after reading, in the same round and under the same lease. One reader at
// a time across the admins sharing the database (a lease); at most a few pages a minute; backing off on errors. Off
// means no call to the manager at all. No "server-only" import: the store, the manager and the worker are handed in
// (./index.ts wires the app's).

import { ACT_OFF, acting, planOf, type ActMode, type WorkPlan } from "./act-core";
import {
  backoffMs,
  cleanLine,
  decide,
  errorWords,
  keptVerdict,
  logFields,
  MAIL_LIMITS,
  normalizeAddress,
  parseInboxPage,
  STRANGER_KINDS,
  type DecideContext,
  type Decision,
  type InboxErrorKind,
  type InboxMessage,
  type InboxPage,
  type Person,
  type ProjectRef,
} from "./core";
import {
  claimLease,
  loadPeople,
  loadProjects,
  MailNotReady,
  noteError,
  purgeLog,
  readMode,
  readSettings,
  recentCounts,
  savePage,
  startCursor,
  threadAsks,
  threadTickets,
  type Db,
  type NewMailRequest,
} from "./store";

/** A failure of the manager's call, with what kind it is (words: core.ts errorWords). */
export class InboxError extends Error {
  constructor(
    public kind: InboxErrorKind,
    /** A few words more for the owner (an HTTP status, the tool's refusal), or "". */
    public detail = "",
  ) {
    super(detail ? `${kind}: ${detail}` : kind);
  }
}

/** mail_inbox: its structuredContent, or an InboxError. */
export type InboxCaller = (args: { after?: string; start_now?: boolean; limit?: number }) => Promise<unknown>;

type Counts = { requestsHour: number; requestsDay: number; commentsHour: number };

/** What the reader needs of the database (pgPollerStore below; an in-memory one in the tests). */
export interface PollerStore {
  settings(): Promise<{ enabled: boolean; cursor: string | null; enabledAt: Date | null }>;
  /** Only log, or act on mail from when (ACT_OFF before migration 0041). */
  mode(): Promise<ActMode>;
  claimLease(holder: string): Promise<{ cursor: string | null; enabledAt: Date | null } | null>;
  startCursor(holder: string, next: string, mailbox: string): Promise<boolean>;
  context(
    page: InboxPage,
    now: Date,
  ): Promise<{
    people: Person[];
    projects: ProjectRef[];
    threadTickets: Map<string, { taskId: number; projectId: number }>;
    threadAsks?: Map<string, { requestId: number; fromAddress: string }>;
    per: Map<string, Counts>;
    serverHour: number;
    strangersToday: number;
  }>;
  savePage(
    holder: string,
    page: { prev: string; next: string; mailbox: string; rows: NewMailRequest[]; strangersDropped: number; day: string; work?: { managerMessageId: string; plan: WorkPlan }[] },
  ): Promise<{ saved: boolean; inserted: number }>;
  noteError(holder: string, words: string): Promise<void>;
  purge(): Promise<void>;
}

export type TickResult =
  | { status: "env_off" | "off" | "not_ready" | "busy" | "backoff" }
  | { status: "started"; next: string }
  | { status: "ok"; pages: number; logged: number; more: boolean; worked?: number }
  | { status: "lost"; pages: number; logged: number }
  | { status: "error"; error: string; failures: number };

/** Mail asked for at a time, and pages read at most each round: 100 mails a minute at most. */
export const PAGE_LIMIT = 25;
export const MAX_PAGES = 4;
export const EVERY_MS = 60_000;

export class MailPoller {
  private failures = 0;
  private retryAt = 0;
  private purgedAt = 0;
  private running = false;

  constructor(
    private d: {
      store: PollerStore;
      inbox: InboxCaller;
      holder: string;
      now?: () => Date;
      /** MAIL_REQUESTS=off in the environment: never reads, whatever the database says. */
      envOff?: () => boolean;
      log?: (line: string) => void;
      /** Acting's worker (work.ts MailWorker.run): called after reading while acting is on; `renew` keeps the lease. */
      work?: (renew: () => Promise<boolean>) => Promise<number>;
    },
  ) {}

  private now() {
    return this.d.now ? this.d.now() : new Date();
  }

  /** How long to wait after a round with this result. */
  delayAfter(r: TickResult): number {
    if (r.status === "not_ready" || r.status === "env_off") return 10 * 60_000;
    if (r.status === "error") return backoffMs(this.failures);
    if (r.status === "backoff") return Math.max(1000, this.retryAt - this.now().getTime());
    if (r.status === "ok" && r.more) return 5_000;
    return EVERY_MS;
  }

  /** One round. Never throws: a failure is noted (in words, in the settings row) and waited out. */
  async tick(): Promise<TickResult> {
    if (this.running) return { status: "busy" };
    this.running = true;
    try {
      return await this.round();
    } finally {
      this.running = false;
    }
  }

  private async round(): Promise<TickResult> {
    if (this.d.envOff?.()) return { status: "env_off" };
    const { store, holder } = this.d;
    let s;
    let mode: ActMode = ACT_OFF;
    try {
      s = await store.settings();
      mode = await store.mode();
      if (Date.now() - this.purgedAt > 3_600_000) {
        this.purgedAt = Date.now();
        await store.purge();
      }
    } catch (e) {
      if (e instanceof MailNotReady) return { status: "not_ready" };
      this.d.log?.(`[mail-requests] settings: ${e instanceof Error ? e.message : String(e)}`);
      return { status: "error", error: errorWords("database"), failures: ++this.failures };
    }
    if (!s.enabled) {
      this.failures = 0;
      this.retryAt = 0;
      return { status: "off" };
    }
    if (this.now().getTime() < this.retryAt) return { status: "backoff" };

    let lease;
    try {
      lease = await store.claimLease(holder);
    } catch (e) {
      if (e instanceof MailNotReady) return { status: "not_ready" };
      return this.failed("database", e);
    }
    if (!lease) return { status: "busy" };

    try {
      if (!lease.cursor) {
        // switched on without a starting point: from now on, never the mail already there
        const page = this.parse(await this.d.inbox({ start_now: true }));
        await store.startCursor(holder, page.next, page.mailbox);
        this.ok();
        return { status: "started", next: page.next };
      }
      let cursor = lease.cursor;
      let pages = 0;
      let logged = 0;
      let more = false;
      while (pages < MAX_PAGES) {
        const page = this.parse(await this.d.inbox({ after: cursor, limit: PAGE_LIMIT }));
        const { rows, dropped, work } = await this.decidePage(page, lease.enabledAt, mode);
        const saved = await store.savePage(holder, { prev: cursor, next: page.next, mailbox: page.mailbox, rows, strangersDropped: dropped, day: this.now().toISOString().slice(0, 10), work });
        if (!saved.saved) return { status: "lost", pages, logged };
        pages++;
        logged += saved.inserted;
        cursor = page.next;
        more = page.more;
        if (!page.more) break;
      }
      this.ok();
      // what acting has to do, now that the pages are saved: under the same lease, renewed before each mail
      let worked: number | undefined;
      if (mode.act && mode.ready && this.d.work) {
        worked = await this.d.work(async () => !!(await store.claimLease(holder).catch(() => null))).catch((e) => {
          this.d.log?.(`[mail-requests] acting: ${e instanceof Error ? e.message : String(e)}`);
          return 0;
        });
      }
      return { status: "ok", pages, logged, more, ...(worked !== undefined ? { worked } : {}) };
    } catch (e) {
      if (e instanceof MailNotReady) return { status: "not_ready" };
      if (e instanceof InboxError) return this.failed(e.kind, e);
      return this.failed("database", e);
    }
  }

  private parse(structured: unknown): InboxPage {
    const page = parseInboxPage(structured);
    if (!page) throw new InboxError("unreadable");
    return page;
  }

  private ok() {
    this.failures = 0;
    this.retryAt = 0;
  }

  private async failed(kind: InboxErrorKind, e: unknown): Promise<TickResult> {
    this.failures++;
    this.retryAt = this.now().getTime() + backoffMs(this.failures);
    const detail = e instanceof InboxError ? e.detail : kind === "database" ? "see the admin's log" : "";
    const words = errorWords(kind, detail);
    this.d.log?.(`[mail-requests] ${words}${kind === "database" ? ` ${e instanceof Error ? e.message : String(e)}` : ""}`);
    await this.d.store.noteError(this.d.holder, words).catch(() => {});
    return { status: "error", error: words, failures: this.failures };
  }

  /**
   * The rows for a page: each mail decided (core.ts), strangers past the day's cap only counted; and, for mail acted
   * on (received since acting was switched on), the work it gets (act-core.ts planOf).
   */
  private async decidePage(page: InboxPage, enabledAt: Date | null, mode: ActMode = ACT_OFF): Promise<{ rows: NewMailRequest[]; dropped: number; work: { managerMessageId: string; plan: WorkPlan }[] }> {
    const now = this.now();
    const ctx = await this.d.store.context(page, now);
    const per = new Map([...ctx.per].map(([k, v]) => [k, { ...v }]));
    let serverHour = ctx.serverHour;
    let strangers = ctx.strangersToday;
    let dropped = 0;
    const rows: NewMailRequest[] = [];
    const work: { managerMessageId: string; plan: WorkPlan }[] = [];
    const room = () => {
      if (strangers >= MAIL_LIMITS.strangersPerDay) {
        dropped++;
        return false;
      }
      strangers++;
      return true;
    };
    for (const u of page.unreadable) {
      if (!u.id || !room()) continue;
      rows.push({ managerMessageId: u.id, kind: "unreadable", state: "ignored", reason: "unreadable", trial: true, receivedAt: now, details: null });
    }
    for (const m of page.messages) {
      const address = normalizeAddress(m.verdict?.from ?? null) ?? "";
      const counts = per.get(address) ?? { requestsHour: 0, requestsDay: 0, commentsHour: 0 };
      const act = acting(mode, m.receivedAt);
      const dctx: DecideContext = {
        mailbox: page.mailbox,
        enabledAt,
        now,
        people: ctx.people,
        projects: ctx.projects,
        threadTicket: m.thread_id ? (ctx.threadTickets.get(m.thread_id) ?? null) : null,
        // (only acted-on mail asks: a trial's reply in such a thread is decided as any other mail)
        threadAsk: act && m.thread_id ? (ctx.threadAsks?.get(m.thread_id) ?? null) : null,
        counts: { ...counts, serverHour },
      };
      const d = decide(m, dctx);
      if ((STRANGER_KINDS as readonly string[]).includes(d.kind) && !room()) continue;
      const plan = act ? planOf(d) : null;
      if (d.kind === "person" && (d.state === "filed" || plan?.work.step === "sort")) {
        counts.requestsHour++;
        counts.requestsDay++;
        serverHour++;
      }
      if (d.kind === "person" && (d.state === "commented" || plan?.work.step === "resolve")) counts.commentsHour++;
      per.set(address, counts);
      const row = rowOf(m, d, act);
      if (plan) {
        row.state = plan.state;
        row.reason = plan.reason;
        work.push({ managerMessageId: m.id, plan: plan.work });
      }
      rows.push(row);
    }
    return { rows, dropped, work };
  }
}

/** The log's row for a mail and what was decided: a trial's (only logged, "would") unless it's acted on. */
export function rowOf(m: InboxMessage, d: Decision, act = false): NewMailRequest {
  const f = logFields(m, d);
  const person = d.kind === "person" || d.kind === "unproven";
  return {
    managerMessageId: m.id,
    messageId: person && m.message_id ? cleanLine(m.message_id, 998) : null,
    threadId: m.thread_id ? cleanLine(m.thread_id, 100) : null,
    fromAddress: d.fromAddress,
    portalUserId: d.portalUserId,
    adminUserId: d.adminUserId,
    projectId: d.projectId,
    taskId: d.taskId,
    kind: d.kind,
    state: d.state,
    reason: d.reason,
    trial: !act,
    subject: f.subject || null,
    text: f.text,
    verdict: keptVerdict(m.verdict),
    details: { ...f.details, note: d.note },
    receivedAt: m.receivedAt,
  };
}

/** The reader's store on the app's database (store.ts). */
export function pgPollerStore(db: Db): PollerStore {
  return {
    settings: () => readSettings(db),
    mode: () => readMode(db),
    claimLease: (holder) => claimLease(db, holder),
    startCursor: (holder, next, mailbox) => startCursor(db, holder, next, mailbox),
    async context(page, now) {
      const addresses = [...new Set(page.messages.map((m) => normalizeAddress(m.verdict?.from ?? null)).filter((a): a is string => !!a))];
      const threads = [...new Set(page.messages.map((m) => m.thread_id).filter((t): t is string => !!t))];
      const [people, projects, tickets, asks, counts] = await Promise.all([loadPeople(db), loadProjects(db), threadTickets(db, threads), threadAsks(db, threads), recentCounts(db, addresses, now)]);
      return { people, projects, threadTickets: tickets, threadAsks: asks, per: counts.per, serverHour: counts.serverHour, strangersToday: counts.strangersToday };
    },
    savePage: (holder, page) => savePage(db, holder, page),
    noteError: (holder, words) => noteError(db, holder, words),
    purge: async () => {
      await purgeLog(db);
    },
  };
}
