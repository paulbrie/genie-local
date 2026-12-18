// Requests by email, acting (step 4): the worker. Each mail acted on has a row in mail_work saying its next step
// (act-core.ts planOf): file a ticket, add a comment, sort it (a model), resolve an answer to our "which project?",
// answer a question (a model, on a digest built here), reply. It runs in the reader's round, under its lease, a few
// mails a round, each under a claim of its own (5 minutes), so two readers never work one mail at once; and every
// step moves on only from where it was and while claimed, in the same transaction as what it does (the ticket and
// the log row together), so one that lost its claim, or crashed midway, writes nothing and is done again whole.
//
// A reply is written to mail_replies (its words fixed once) before the manager's mail_respond is called with a key
// made from the mail answered and the reply's kind: called again after a crash, a retry or by another reader, the
// manager answers that key once. No "server-only" import: the db, mail_respond, the model and the commits are handed
// in (index.ts wires the app's; store.test.ts stand-ins).

import { createHash, randomBytes } from "node:crypto";

import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, ne, notInArray, or, sql } from "drizzle-orm";

import { apps, mailAudit, mailReplies, mailRequests, mailWork, taskComments, tasks } from "../../db/schema";
import {
  answerByRule,
  answerSaysMore,
  askList,
  correctionOf,
  HOLD_IF_UNSENT,
  idemKey,
  mailAuthor,
  mailCommentBody,
  mailTicketDescription,
  MODEL_TRIES,
  overReplyLimit,
  parseSort,
  periodOnly,
  REPLY_TRIES,
  replyText,
  sortPrompt,
  sortSchema,
  sortSystem,
  TODAY,
  WORK_MAX_AGE_MS,
  workBackoffMs,
  type PeriodAsked,
  type ReplyKind,
  type Sender,
  type SortResult,
} from "./act-core";
import { adminMailRight, cleanLine, requestTitle, rightsOf, type MailRole, type Person, type ProjectRef } from "./core";
import { ANSWER_SYSTEM, answerMail, answerPrompt, cleanAnswer, digestText, periodOf, serverZone, wallClock, type DigestProject, type Period } from "./digest-core";
import { loadPeople, loadProjects, readMode, type Db } from "./store";

// ─── What's handed in ───────────────────────────────────────────────────────

/** `signature` has the manager sign the reply as the Chief of Staff (its words and image, so the text carries no sign-off of ours). */
export type RespondArgs = { message_id: string; to: string; text: string; idempotency_key: string; signature: "chief_of_staff" };
/** mail_respond's outcome: sent (again, for a key used before), refused by the manager (its reason), or not reached. */
export type RespondResult = { kind: "sent"; repeated: boolean } | { kind: "refused"; refused: string; reason: string } | { kind: "error"; reason: string };
export type RespondCaller = (args: RespondArgs) => Promise<RespondResult>;

/** The model, without tools: a system prompt, the prompt (data fenced in it), a JSON schema when a shape is wanted. */
export type ModelCaller = (input: { system: string; prompt: string; schema?: object; timeoutMs: number }) => Promise<{ text: string; structured: unknown }>;

export type Commit = { sha: string; author: string; at: Date; subject: string };
/** A repository's commits between two times (git log, read only), newest first; [] when it has none or isn't one. */
export type CommitReader = (dir: string, from: Date, to: Date) => Promise<Commit[]>;

/** What the sorting model reads of a mail (and of their answer to our question); the rest the worker adds. */
type SortInput = Omit<Parameters<typeof sortPrompt>[0], "tag" | "today" | "projects">;

type Work = typeof mailWork.$inferSelect;
type Request = typeof mailRequests.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Exec = Db | Tx;

type Details = {
  forwarded?: string | null;
  html_only?: boolean;
  attachments?: { filename: string; size: number; stored: boolean; inline: boolean }[];
  note?: Record<string, unknown> | null;
};

/** How long a worker holds a mail it works on: past it (a crash), another may take it. */
export const CLAIM_MS = 5 * 60_000;
export const SORT_TIMEOUT_MS = 60_000;
export const ANSWER_TIMEOUT_MS = 120_000;
/** Mail worked on at most each round (each may wait on the model for a minute or two). */
export const WORK_PER_ROUND = 6;
/** The manager's refusals worth trying again later (its limits fill and empty); the rest are final. */
const RETRY_REFUSALS = ["limit", "recipient_limit"];
/** The reply limits' lock: one count and claim at a time, across the readers sharing the database. */
const REPLY_LOCK = 4_120_417;

/** Another worker took the mail meanwhile, or it moved on: what this one did is rolled back. */
class Lost extends Error {}

const detailsOf = (r: Request): Details => (r.details && typeof r.details === "object" ? (r.details as Details) : {});
const short = (e: unknown) => cleanLine(e instanceof Error ? e.message : String(e), 200);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** JSON out of a model's text, when the CLI didn't give its structured answer apart. */
function jsonOf(text: string): unknown {
  const t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const a = t.indexOf("{");
  const b = t.lastIndexOf("}");
  try {
    return a >= 0 && b > a ? JSON.parse(t.slice(a, b + 1)) : null;
  } catch {
    return null;
  }
}

/** The row's details.note with `note` merged in (a JSON object kept as one, whatever was there). */
const withNote = (note: Record<string, unknown>) =>
  sql`jsonb_set(coalesce(${mailRequests.details}, '{}'::jsonb), '{note}', (case when jsonb_typeof(${mailRequests.details}->'note') = 'object' then ${mailRequests.details}->'note' else '{}'::jsonb end) || ${JSON.stringify(note)}::jsonb)`;

// ─── Who the sender is now ──────────────────────────────────────────────────

export type SenderNow = {
  /** The projects they may ask on now, by id, and as refs (sorted by slug). */
  rights: Map<number, MailRole>;
  projects: ProjectRef[];
  /** Their user of this server, when it has a right by email: only they may ask general questions, for now. */
  admin: Extract<Person, { kind: "admin" }> | null;
  /** Who they are on a project: their portal person there, else their user of this server. */
  on: (projectId: number) => Sender;
  portalId: (projectId: number) => number | null;
};

/** The sender's rights read again now (they may have changed since the mail was read): the rules of core.ts. */
export async function senderNow(db: Db, address: string | null): Promise<SenderNow> {
  const [people, projects] = await Promise.all([loadPeople(db), loadProjects(db)]);
  const { rights, admin, portalByProject } = rightsOf(address ?? "", people, projects);
  const mine = projects.filter((p) => rights.has(p.id)).sort((a, b) => a.slug.localeCompare(b.slug));
  const adminRight = admin && adminMailRight(admin) ? admin : null;
  const portalOn = (projectId: number) => {
    const rows = portalByProject.get(projectId) ?? [];
    return rows.length === 1 && rows[0].kind === "portal" ? rows[0] : null;
  };
  return {
    rights,
    projects: mine,
    admin: adminRight,
    on: (projectId) => {
      const p = portalOn(projectId);
      if (p) return { kind: "portal", name: p.name, email: p.email };
      return { kind: "admin", name: admin?.name ?? address ?? "someone", email: address ?? "" };
    },
    portalId: (projectId) => portalOn(projectId)?.id ?? null,
  };
}

// ─── The digest ─────────────────────────────────────────────────────────────

/** At most this many repositories are read for a digest, four at a time. */
const DIGEST_REPOS = 40;

/** A comment's author as the digest counts it: Claude, the people of this server, outside people; progress notes left out. */
function authorKind(author: string): "claude" | "team" | "outside" | null {
  if (author === "claude" || author === "discovery") return "claude";
  if (author === "user" || author.startsWith("mail:")) return "team";
  if (author.startsWith("portal:")) return "outside";
  return null;
}

/**
 * What happened in these projects in the period, read from the tickets, their comments (counted; only the first line
 * of Claude's), the agents' tickets and the repositories' commits. Never a description, a terminal, a file or a mail.
 */
export async function loadDigest(db: Db, projects: ProjectRef[], period: Period, commits: CommitReader): Promise<DigestProject[]> {
  const ids = projects.map((p) => p.id);
  if (!ids.length) return [];
  const { from, to } = period;
  const cols = { id: tasks.id, projectId: tasks.projectId, title: tasks.title, status: tasks.status, assignee: tasks.assignee };
  const [made, changed, agents, comments, repos] = await Promise.all([
    db.select(cols).from(tasks).where(and(inArray(tasks.projectId, ids), gte(tasks.createdAt, from), lt(tasks.createdAt, to))).orderBy(desc(tasks.createdAt)).limit(500),
    db.select(cols).from(tasks).where(and(inArray(tasks.projectId, ids), lt(tasks.createdAt, from), gte(tasks.updatedAt, from), lt(tasks.updatedAt, to))).orderBy(desc(tasks.updatedAt)).limit(500),
    db
      .select(cols)
      .from(tasks)
      .where(and(inArray(tasks.projectId, ids), isNotNull(tasks.assignee), or(and(gte(tasks.assignedAt, from), lt(tasks.assignedAt, to)), eq(tasks.status, "in_progress"))))
      .orderBy(desc(tasks.assignedAt))
      .limit(500),
    db
      .select({ taskId: taskComments.taskId, projectId: tasks.projectId, author: taskComments.author, first: sql<string>`left(${taskComments.body}, 400)` })
      .from(taskComments)
      .innerJoin(tasks, eq(tasks.id, taskComments.taskId))
      .where(and(inArray(tasks.projectId, ids), gte(taskComments.createdAt, from), lt(taskComments.createdAt, to)))
      .orderBy(desc(taskComments.createdAt), desc(taskComments.id))
      .limit(3000),
    db.select({ projectId: apps.projectId, slug: apps.slug, path: apps.path }).from(apps).where(and(inArray(apps.projectId, ids), eq(apps.isGit, true))).limit(DIGEST_REPOS),
  ]);
  // the repositories, four at a time
  const found = new Map<number, DigestProject["commits"]>();
  const queue = [...repos];
  await Promise.all(
    Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (let r = queue.shift(); r; r = queue.shift()) {
        const list = await commits(r.path, from, to).catch(() => [] as Commit[]);
        const slug = projects.find((p) => p.id === r.projectId)?.slug ?? "";
        const repo = r.slug || slug;
        found.set(r.projectId, [...(found.get(r.projectId) ?? []), ...list.map((c) => ({ ...c, repo }))]);
      }
    }),
  );
  return projects.map((p) => {
    const mine = <T extends { projectId: number }>(rows: T[]) => rows.filter((r) => r.projectId === p.id);
    const before = mine(changed);
    const c = { claude: 0, team: 0, outside: 0 };
    const claudeSaid: DigestProject["claudeSaid"] = [];
    for (const x of mine(comments)) {
      const k = authorKind(x.author);
      if (!k) continue;
      c[k]++;
      if (k === "claude" && !claudeSaid.some((s) => s.taskId === x.taskId)) {
        const line = x.first.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
        if (line) claudeSaid.push({ taskId: x.taskId, line });
      }
    }
    return {
      slug: p.slug,
      name: p.name ?? null,
      created: mine(made),
      done: before.filter((t) => t.status === "done"),
      changed: before.filter((t) => t.status !== "done"),
      agents: mine(agents).filter((t): t is typeof t & { assignee: string } => !!t.assignee),
      comments: c,
      claudeSaid,
      commits: (found.get(p.id) ?? []).sort((a, b) => b.at.getTime() - a.at.getTime()),
    };
  });
}

// ─── The worker ─────────────────────────────────────────────────────────────

export class MailWorker {
  /** Mail made due by a step of another (an answer to our question settles the mail asked about): worked next. */
  private followUps: number[] = [];

  constructor(
    private d: {
      db: Db;
      holder: string;
      respond: RespondCaller;
      model: ModelCaller;
      commits: CommitReader;
      /** The server's time zone: a question's "today" when none is kept with the settings (Settings → Email). */
      zone?: () => string;
      now?: () => Date;
      log?: (line: string) => void;
      /** The data's fence (a fresh token each call; fixed in tests). */
      tag?: () => string;
    },
  ) {}

  private now() {
    return this.d.now ? this.d.now() : new Date();
  }
  /** The zone a question's days are counted in: the one kept with the settings (an admin's browser's), else the server's. */
  private async zone(): Promise<string> {
    return (await readMode(this.d.db)).zone ?? this.d.zone?.() ?? serverZone();
  }
  private tag() {
    return this.d.tag?.() ?? `mail-${randomBytes(6).toString("hex")}`;
  }

  /**
   * One round: the mail whose step is due, oldest first, at most `max`, each claimed, worked as far as it goes now and
   * released. `renew` keeps the reader's lease before each (false: it was lost, so stop). How many were worked.
   */
  async run(renew: () => Promise<boolean> = async () => true, max = WORK_PER_ROUND): Promise<number> {
    const { db } = this.d;
    const due = await db
      .select({ id: mailWork.requestId })
      .from(mailWork)
      .where(and(ne(mailWork.step, "done"), lte(mailWork.nextAt, sql`now()`), or(isNull(mailWork.claimedUntil), lt(mailWork.claimedUntil, sql`now()`))))
      .orderBy(asc(mailWork.nextAt), asc(mailWork.requestId))
      .limit(max);
    const ids = due.map((r) => r.id);
    let n = 0;
    while (ids.length && n < max + 4) {
      if (!(await renew())) break;
      if (await this.one(ids.shift()!)) n++;
      for (const f of this.followUps.splice(0)) if (!ids.includes(f)) ids.unshift(f);
    }
    return n;
  }

  /** One mail: claimed, its steps in turn until done or waiting, released. False when another holds it, or nothing is due. */
  async one(requestId: number): Promise<boolean> {
    const w0 = await this.claim(requestId);
    if (!w0) return false;
    try {
      let w: Work | null = w0;
      for (let i = 0; i < 8 && w && w.step !== "done"; i++) w = await this.step(w);
    } catch (e) {
      if (!(e instanceof Lost)) {
        this.d.log?.(`[mail-requests] work on #${requestId}: ${short(e)}`);
        await this.d.db
          .update(mailWork)
          .set({ tries: sql`${mailWork.tries} + 1`, error: `Something went wrong here: ${short(e)}`, nextAt: sql`now() + interval '5 minutes'` })
          .where(and(eq(mailWork.requestId, requestId), eq(mailWork.claimedBy, this.d.holder)))
          .catch(() => {});
      }
    } finally {
      await this.d.db
        .update(mailWork)
        .set({ claimedBy: null, claimedUntil: null })
        .where(and(eq(mailWork.requestId, requestId), eq(mailWork.claimedBy, this.d.holder)))
        .catch(() => {});
    }
    return true;
  }

  private async claim(requestId: number): Promise<Work | null> {
    const [w] = await this.d.db
      .update(mailWork)
      .set({ claimedBy: this.d.holder, claimedUntil: sql`now() + ${`${CLAIM_MS} milliseconds`}::interval` })
      .where(
        and(
          eq(mailWork.requestId, requestId),
          ne(mailWork.step, "done"),
          lte(mailWork.nextAt, sql`now()`),
          or(isNull(mailWork.claimedUntil), lt(mailWork.claimedUntil, sql`now()`), eq(mailWork.claimedBy, this.d.holder)),
        ),
      )
      .returning();
    return w ?? null;
  }

  private tx<T>(f: (tx: Tx) => Promise<T>): Promise<T> {
    return this.d.db.transaction(f);
  }

  /** Move a mail's work on, only from the step it's at and while this worker holds it; else Lost (and the transaction rolls back). */
  private async move(x: Exec, w: Work, set: Partial<Work>): Promise<Work> {
    const [row] = await x
      .update(mailWork)
      .set({ ...set, updatedAt: sql`now()` })
      .where(and(eq(mailWork.requestId, w.requestId), eq(mailWork.step, w.step), eq(mailWork.claimedBy, this.d.holder)))
      .returning();
    if (!row) throw new Lost();
    return row;
  }

  /** The log row's new state (and a note for its words). */
  private async mark(x: Exec, id: number, set: Partial<Request>, note?: Record<string, unknown>) {
    await x
      .update(mailRequests)
      .set({ ...set, ...(note ? { details: withNote(note) } : {}), updatedAt: sql`now()` })
      .where(eq(mailRequests.id, id));
  }

  /** Try the step again later (1, 4, 15 minutes, then hourly), saying why. Stops this mail for now. */
  private async wait(w: Work, error: string): Promise<null> {
    await this.d.db
      .update(mailWork)
      .set({ tries: w.tries + 1, error: cleanLine(error, 300), nextAt: sql`now() + ${`${workBackoffMs(w.tries + 1)} milliseconds`}::interval` })
      .where(and(eq(mailWork.requestId, w.requestId), eq(mailWork.step, w.step), eq(mailWork.claimedBy, this.d.holder)));
    return null;
  }

  /** Refused now: their right went since the mail was read. No reply. */
  private async refuse(w: Work, req: Request, reason: string): Promise<Work> {
    return this.tx(async (tx) => {
      const next = await this.move(tx, w, { step: "done" });
      await this.mark(tx, req.id, { state: "refused", reason });
      return next;
    });
  }

  /** Held for the owner (the pane's "Choose project"), with a reply to send first when `kind` says so. */
  private async hold(w: Work, id: number, reason: string, kind?: ReplyKind): Promise<Work> {
    return this.tx(async (tx) => {
      const next = await this.move(tx, w, kind ? { step: "reply", replyKind: kind, tries: 0, error: null } : { step: "done" });
      await this.mark(tx, id, { state: "held", reason });
      return next;
    });
  }

  private async request(id: number): Promise<Request | null> {
    const [r] = await this.d.db.select().from(mailRequests).where(eq(mailRequests.id, id));
    return r ?? null;
  }

  private async requestOf(managerMessageId: string): Promise<Request | null> {
    const [r] = await this.d.db.select().from(mailRequests).where(eq(mailRequests.managerMessageId, managerMessageId));
    return r ?? null;
  }

  private async step(w: Work): Promise<Work | null> {
    const req = await this.request(w.requestId);
    if (!req) return null;
    // waited too long (acting switched off meanwhile, a step failing): not acted on any more; a reply still goes
    if (w.step !== "reply" && w.reason !== "ticket_chosen" && this.now().getTime() - w.updatedAt.getTime() > WORK_MAX_AGE_MS) return this.hold(w, req.id, "stale");
    switch (w.step) {
      case "file":
        return this.file(w, req);
      case "comment":
        return this.comment(w, req);
      case "sort":
        return this.sort(w, req);
      case "resolve":
        return this.resolve(w, req);
      case "answer":
        return this.answer(w, req);
      case "reply":
        return this.reply(w, req);
      default:
        return null;
    }
  }

  // ─── Steps ────────────────────────────────────────────────────────────────

  /** A ticket on the project, from the mail's words; its row filed in the same transaction. Then the reply naming it. */
  private async file(w: Work, req: Request): Promise<Work | null> {
    const s = await senderNow(this.d.db, req.fromAddress);
    const projectId = w.projectId;
    if (projectId === null || !s.rights.has(projectId)) return this.refuse(w, req, s.rights.size ? "no_right_on_project" : "right_off");
    const project = s.projects.find((p) => p.id === projectId)!;
    const who = s.on(projectId);
    const replyTo = w.replyTo ?? req.managerMessageId;
    let extra: string | null = null;
    if (replyTo !== req.managerMessageId) {
      const answer = await this.requestOf(replyTo);
      if (answer?.text && answerSaysMore(answer.text)) extra = answer.text;
    }
    const d = detailsOf(req);
    const title = requestTitle(req.subject ?? "", project, who.name);
    const description = mailTicketDescription({ text: req.text, forwarded: d.forwarded, htmlOnly: d.html_only === true, attachments: d.attachments ?? [], sender: who, extra });
    return this.tx(async (tx) => {
      const next = await this.move(tx, w, { step: "reply", replyKind: "filed", replyTo, projectId, tries: 0, error: null });
      const [pos] = await tx.select({ min: sql<number>`coalesce(min(${tasks.position}), 0)` }).from(tasks).where(eq(tasks.projectId, projectId));
      const [task] = await tx.insert(tasks).values({ projectId, title, description, position: Number(pos?.min ?? 0) - 1 }).returning({ id: tasks.id });
      await this.mark(tx, req.id, { state: "filed", reason: w.reason ?? "ticket", taskId: task.id, projectId, portalUserId: s.portalId(projectId) ?? req.portalUserId });
      return next;
    });
  }

  /** A reply in a ticket's thread: a comment, or, when it's only another project's name, the ticket moved there. */
  private async comment(w: Work, req: Request): Promise<Work | null> {
    const [task] = await this.d.db
      .select({ id: tasks.id, projectId: tasks.projectId, status: tasks.status, assignee: tasks.assignee, claimedUntil: tasks.claimedUntil })
      .from(tasks)
      .where(eq(tasks.id, w.taskId ?? -1));
    if (!task) return this.hold(w, req.id, "ticket_gone");
    const s = await senderNow(this.d.db, req.fromAddress);
    if (!s.rights.has(task.projectId)) return this.refuse(w, req, s.rights.size ? "no_right_on_project" : "right_off");
    const d = detailsOf(req);
    const body = mailCommentBody({ text: req.text, forwarded: d.forwarded, htmlOnly: d.html_only === true, attachments: d.attachments ?? [] });
    const target = correctionOf(req.text ?? "", s.projects, task.projectId);
    const now = this.now();
    const movable = !!target && task.status === "open" && !task.assignee && !(task.claimedUntil && task.claimedUntil.getTime() > now.getTime());
    return this.tx(async (tx) => {
      if (target && movable) {
        const [pos] = await tx.select({ min: sql<number>`coalesce(min(${tasks.position}), 0)` }).from(tasks).where(eq(tasks.projectId, target.id));
        const moved = await tx
          .update(tasks)
          .set({ projectId: target.id, position: Number(pos?.min ?? 0) - 1, updatedAt: now })
          .where(and(eq(tasks.id, task.id), eq(tasks.projectId, task.projectId), eq(tasks.status, "open"), isNull(tasks.assignee)))
          .returning({ id: tasks.id });
        if (moved.length) {
          const next = await this.move(tx, w, { step: "reply", replyKind: "moved", projectId: target.id, taskId: task.id, tries: 0, error: null });
          await this.mark(tx, req.id, { state: "moved", reason: "correction", projectId: target.id, taskId: task.id }, { project: target.slug });
          return next;
        }
      }
      const next = await this.move(tx, w, target ? { step: "reply", replyKind: "not_moved", projectId: task.projectId, taskId: task.id, tries: 0, error: null } : { step: "done", taskId: task.id });
      const [c] = await tx.insert(taskComments).values({ taskId: task.id, author: mailAuthor(s.on(task.projectId)), body }).returning({ id: taskComments.id });
      await this.mark(tx, req.id, { state: "commented", reason: target ? "comment_not_moved" : "comment", taskId: task.id, commentId: c.id, projectId: task.projectId }, target ? { project: target.slug } : undefined);
      return next;
    });
  }

  /** The sorting model's answer, as it gave it (the caller checks it), told today's date in `zone`. */
  private async sortModel(s: SenderNow, input: SortInput, answering: boolean, zone: string): Promise<unknown> {
    const w0 = wallClock(this.now(), zone);
    const today = new Date(Date.UTC(w0.year, w0.month - 1, w0.day)).toISOString().slice(0, 10);
    const out = await this.d.model({
      system: sortSystem(answering),
      prompt: sortPrompt({ ...input, tag: this.tag(), today, projects: s.projects }),
      schema: sortSchema(answering),
      timeoutMs: SORT_TIMEOUT_MS,
    });
    return out.structured ?? jsonOf(out.text);
  }

  /** The model's call, its answer checked; errors tried again later, then counted as unclear. Null: waiting. */
  private async sortCall(w: Work, s: SenderNow, input: SortInput, answering: boolean): Promise<SortResult | null> {
    const zone = await this.zone();
    try {
      return parseSort(await this.sortModel(s, input, answering, zone), s.projects, { answering });
    } catch (e) {
      if (w.tries + 1 < MODEL_TRIES) {
        await this.wait(w, `Claude didn't answer (${short(e)}).`);
        return null;
      }
      return { kind: "unclear", why: `Claude didn't answer (${short(e)})` };
    }
  }

  /**
   * They answered "question": the period the mail asked about is its own words' ("last week"), as the sorting model
   * reads it with their answer, its period only. Today when it can't say or fails, once: they're never asked again.
   */
  private async periodAsked(s: SenderNow, input: SortInput): Promise<PeriodAsked> {
    const zone = await this.zone();
    try {
      return periodOnly(await this.sortModel(s, input, true, zone));
    } catch (e) {
      this.d.log?.(`[mail-requests] a question's period: ${short(e)}; today, then`);
      return TODAY;
    }
  }

  /** No rule named the project: the model reads it. A request is filed, a question answered, anything else asks back. */
  private async sort(w: Work, req: Request): Promise<Work | null> {
    const s = await senderNow(this.d.db, req.fromAddress);
    if (!s.projects.length) return this.refuse(w, req, "right_off");
    const allowQuestion = s.admin !== null;
    const res = await this.sortCall(w, s, { subject: req.subject ?? "", text: req.text ?? "", forwarded: detailsOf(req).forwarded != null, allowQuestion }, false);
    if (!res) return null;
    const seen = { kind: res.kind, ...(res.kind === "request" ? { project: res.project.slug } : res.kind === "question" ? { period: res.period, projectIds: res.projectIds } : res.kind === "unclear" ? { why: res.why } : {}) };
    if (res.kind === "request") {
      return this.tx(async (tx) => {
        const next = await this.move(tx, w, { step: "file", projectId: res.project.id, reason: "ticket_sorted", sort: seen, tries: 0, error: null });
        await this.mark(tx, req.id, { reason: "ticket", projectId: res.project.id });
        return next;
      });
    }
    if (res.kind === "question" && allowQuestion) {
      return this.tx(async (tx) => {
        const next = await this.move(tx, w, { step: "answer", sort: seen, replyTo: req.managerMessageId, tries: 0, error: null });
        await this.mark(tx, req.id, { reason: "answer" });
        return next;
      });
    }
    // unclear, or a question from someone who may only make requests: ask which project
    const kind: ReplyKind = res.kind === "question" ? "portal_only" : "ask";
    return this.tx(async (tx) => {
      const next = await this.move(tx, w, { step: "reply", replyKind: kind, replyTo: req.managerMessageId, asks: 1, listed: askList(s.projects).listed, sort: seen, tries: 0, error: null });
      await this.mark(tx, req.id, { state: "asking", reason: kind === "portal_only" ? "portal_question" : "unclear" }, { asks: 1 });
      return next;
    });
  }

  /**
   * Their answer to our "which project?": read against the mail we asked about, which becomes the request (or the
   * question, or is dropped); unclear again, asked once more; after that, held for the owner. A late answer to one
   * held so still settles it when it's clear; when it isn't, it stays held, and nothing more is sent.
   */
  private async resolve(w: Work, req: Request): Promise<Work | null> {
    const orig = w.originalId === null ? null : await this.request(w.originalId);
    const [ow] = orig ? await this.d.db.select().from(mailWork).where(eq(mailWork.requestId, orig.id)) : [];
    const open = !!orig && (orig.state === "asking" || (orig.state === "held" && orig.reason === "unclear"));
    if (!orig || !open || !ow) {
      // settled meanwhile (an admin chose, another answer came first): their words go on its ticket, if it has one
      return this.tx(async (tx) => {
        if (orig?.taskId) {
          const next = await this.move(tx, w, { step: "comment", taskId: orig.taskId });
          await this.mark(tx, req.id, { reason: "comment", taskId: orig.taskId });
          return next;
        }
        const next = await this.move(tx, w, { step: "done" });
        await this.mark(tx, req.id, { state: "ignored", reason: "ask_closed" });
        return next;
      });
    }
    const s = await senderNow(this.d.db, req.fromAddress);
    if (!s.projects.length) return this.refuse(w, req, "right_off");
    const allowQuestion = s.admin !== null;
    const listed = Array.isArray(ow.listed) ? ow.listed.filter((x): x is string => typeof x === "string") : [];
    const rule = answerByRule(req.text ?? "", s.projects, listed, allowQuestion);
    const input: SortInput = { subject: orig.subject ?? "", text: orig.text ?? "", forwarded: detailsOf(orig).forwarded != null, allowQuestion, answer: { listed, text: req.text ?? "" } };
    let res: SortResult | null;
    if (rule?.kind === "question") res = { kind: "question", period: await this.periodAsked(s, input), projectIds: [] };
    else if (rule) res = rule.kind === "project" ? { kind: "request", project: rule.project } : { kind: "never_mind" };
    else {
      res = await this.sortCall(w, s, input, true);
      if (!res) return null;
    }
    if (res.kind === "question" && !allowQuestion) res = { kind: "unclear", why: "a question, which they can't ask by email" };
    const r = res;
    // the mail asked about moves on only from where it was read: another answer, or an admin, may have settled it
    const reopen = async (tx: Tx, set: Partial<Request>) => {
      const [o] = await tx
        .update(mailRequests)
        .set({ ...set, updatedAt: sql`now()` })
        .where(and(eq(mailRequests.id, orig.id), eq(mailRequests.state, orig.state), isNull(mailRequests.taskId)))
        .returning({ id: mailRequests.id });
      if (!o) throw new Lost();
    };
    const due = (set: Partial<Work>) => ({ ...set, tries: 0, error: null, nextAt: sql`now()`, claimedBy: null, claimedUntil: null, updatedAt: sql`now()` });
    const out = await this.tx(async (tx) => {
      if (r.kind === "request") {
        const next = await this.move(tx, w, { step: "done" });
        await reopen(tx, { state: "working", reason: "ticket", projectId: r.project.id, portalUserId: s.portalId(r.project.id) });
        await tx.update(mailWork).set(due({ step: "file", projectId: r.project.id, reason: "ticket_answer", replyTo: req.managerMessageId })).where(eq(mailWork.requestId, orig.id));
        await this.mark(tx, req.id, { state: "resolved", reason: "project", projectId: r.project.id, portalUserId: s.portalId(r.project.id) }, { project: r.project.slug });
        return next;
      }
      if (r.kind === "question") {
        const next = await this.move(tx, w, { step: "done" });
        await reopen(tx, { state: "working", reason: "answer" });
        await tx.update(mailWork).set(due({ step: "answer", replyTo: req.managerMessageId, sort: { kind: "question", period: r.period, projectIds: r.projectIds } })).where(eq(mailWork.requestId, orig.id));
        await this.mark(tx, req.id, { state: "resolved", reason: "question" });
        return next;
      }
      if (r.kind === "never_mind") {
        const next = await this.move(tx, w, { step: "done" });
        await reopen(tx, { state: "closed", reason: "never_mind" });
        await this.mark(tx, req.id, { state: "resolved", reason: "never_mind" });
        return next;
      }
      // still unclear: ask once more, then hold it for the owner (held already: it stays so, nothing sent)
      if (orig.state === "held") {
        const next = await this.move(tx, w, { step: "done" });
        await this.mark(tx, req.id, { state: "resolved", reason: "still_held" }, { why: r.why });
        return next;
      }
      if (ow.asks < 2) {
        const next = await this.move(tx, w, { step: "reply", replyKind: "ask_again", replyTo: req.managerMessageId, tries: 0, error: null });
        await tx.update(mailWork).set({ asks: 2, listed: askList(s.projects).listed, updatedAt: sql`now()` }).where(eq(mailWork.requestId, orig.id));
        await tx.update(mailRequests).set({ details: withNote({ asks: 2 }), updatedAt: sql`now()` }).where(eq(mailRequests.id, orig.id));
        await this.mark(tx, req.id, { state: "resolved", reason: "unclear_again" }, { why: r.why });
        return next;
      }
      const next = await this.move(tx, w, { step: "reply", replyKind: "held", replyTo: req.managerMessageId, tries: 0, error: null });
      await reopen(tx, { state: "held", reason: "unclear" });
      await this.mark(tx, req.id, { state: "resolved", reason: "unclear_held" }, { why: r.why });
      return next;
    });
    if (r.kind === "request" || r.kind === "question") this.followUps.push(orig.id);
    return out;
  }

  /** A general question from a user of this server: the digest of the period asked, the model's answer, mailed. */
  private async answer(w: Work, req: Request): Promise<Work | null> {
    const s = await senderNow(this.d.db, req.fromAddress);
    if (!s.admin) return this.refuse(w, req, "right_off");
    const seen = (w.sort ?? {}) as { period?: PeriodAsked; projectIds?: number[] };
    const zone = await this.zone();
    const now = this.now();
    const period = periodOf(seen.period ?? TODAY, now, zone);
    const only = new Set(Array.isArray(seen.projectIds) ? seen.projectIds : []);
    const projects = only.size ? s.projects.filter((p) => only.has(p.id)) : s.projects;
    const digest = digestText(await loadDigest(this.d.db, projects, period, this.d.commits), period, zone, now);
    let text = "";
    try {
      const out = await this.d.model({ system: ANSWER_SYSTEM, prompt: answerPrompt({ tag: this.tag(), subject: req.subject ?? "", text: req.text ?? "", digest }), timeoutMs: ANSWER_TIMEOUT_MS });
      text = cleanAnswer(out.text);
      if (!text) throw new Error("its answer was empty");
    } catch (e) {
      if (w.tries + 1 < MODEL_TRIES) return this.wait(w, `Claude didn't answer (${short(e)}).`);
      return this.hold(w, req.id, "answer_failed", "failed");
    }
    const replyTo = w.replyTo ?? req.managerMessageId;
    const to = (replyTo === req.managerMessageId ? req : await this.requestOf(replyTo))?.fromAddress ?? req.fromAddress ?? "";
    const key = idemKey(replyTo, "answer", sha);
    return this.tx(async (tx) => {
      const next = await this.move(tx, w, { step: "reply", replyKind: "answer", replyTo, tries: 0, error: null });
      // the words are kept before anything is sent: a second try sends these, never a second answer
      await tx.insert(mailReplies).values({ requestId: req.id, messageId: replyTo, kind: "answer", idemKey: key, toAddress: to, text: answerMail(text, period, zone), state: "ready" }).onConflictDoNothing();
      await this.mark(tx, req.id, { state: "answered", reason: "question" });
      return next;
    });
  }

  /** The words of a reply, from what's in the database now. */
  private async compose(kind: ReplyKind, w: Work, req: Request): Promise<string> {
    const s = await senderNow(this.d.db, req.fromAddress);
    const slug = async (id: number | null) => (id === null ? null : ((await loadProjects(this.d.db)).find((p) => p.id === id)?.slug ?? null));
    const listOf = (listed: unknown) => {
      const slugs = Array.isArray(listed) ? listed.filter((x): x is string => typeof x === "string") : [];
      const shown = slugs.map((x) => s.projects.find((p) => p.slug === x)).filter((p): p is ProjectRef => !!p);
      return { lines: askList(shown, shown.length).lines, more: Math.max(0, s.projects.length - shown.length) };
    };
    switch (kind) {
      case "filed": {
        const [t] = req.taskId === null ? [] : await this.d.db.select({ title: tasks.title, projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, req.taskId));
        return replyText("filed", { taskId: req.taskId, project: await slug(t?.projectId ?? req.projectId), title: t?.title ?? req.subject, otherProjects: s.projects.length > 1 });
      }
      case "moved":
      case "not_moved":
        return replyText(kind, { taskId: w.taskId, project: await slug(w.projectId) });
      case "ask":
      case "portal_only":
        return replyText(kind, { list: listOf(w.listed), allowQuestion: s.admin !== null });
      case "ask_again": {
        const [ow] = w.originalId === null ? [] : await this.d.db.select({ listed: mailWork.listed }).from(mailWork).where(eq(mailWork.requestId, w.originalId));
        return replyText(kind, { list: listOf(ow?.listed ?? askList(s.projects).listed), allowQuestion: s.admin !== null });
      }
      case "held":
      case "failed":
        return replyText(kind, {});
      default:
        return "";
    }
  }

  /**
   * Send the reply the step chose: its words written once (mail_replies, under its key), our limits counted, then
   * mail_respond with that key. Sent, or why not, kept; a reply that had to go for the mail to move on (a question
   * back, an answer) and can't leaves the mail held.
   */
  private async reply(w: Work, req: Request): Promise<Work | null> {
    const { db } = this.d;
    const kind = w.replyKind as ReplyKind;
    const messageId = w.replyTo ?? req.managerMessageId;
    const answered = messageId === req.managerMessageId ? req : await this.requestOf(messageId);
    // only ever the verified sender of the mail answered (the manager checks it again)
    const to = answered?.fromAddress ?? null;
    if (!to) return this.tx(async (tx) => this.move(tx, w, { step: "done", error: "No verified sender to reply to." }));
    const key = idemKey(messageId, kind, sha);
    const find = async () => (await db.select().from(mailReplies).where(eq(mailReplies.idemKey, key)))[0] ?? null;
    let r = await find();
    if (!r) {
      const text = await this.compose(kind, w, req);
      if (!text) return this.tx(async (tx) => this.move(tx, w, { step: "done", error: "Nothing to send." }));
      await db.insert(mailReplies).values({ requestId: req.id, messageId, kind, idemKey: key, toAddress: to, text, state: "ready" }).onConflictDoNothing();
      r = await find();
      if (!r) throw new Error("the reply couldn't be written");
    }
    if (r.state === "ready") {
      // our limits, counted and claimed one reply at a time across readers
      r = await this.tx(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(${REPLY_LOCK})`);
        const counted = notInArray(mailReplies.state, ["ready", "skipped"]);
        const [c] = await tx
          .select({
            personHour: sql<number>`count(*) filter (where ${mailReplies.toAddress} = ${to} and ${mailReplies.createdAt} > now() - interval '1 hour')::int`,
            personDay: sql<number>`count(*) filter (where ${mailReplies.toAddress} = ${to})::int`,
            serverHour: sql<number>`count(*) filter (where ${mailReplies.createdAt} > now() - interval '1 hour')::int`,
            serverDay: sql<number>`count(*)::int`,
          })
          .from(mailReplies)
          .where(and(counted, gte(mailReplies.createdAt, sql`now() - interval '1 day'`)));
        const over = overReplyLimit(c ?? { personHour: 0, personDay: 0, serverHour: 0, serverDay: 0 });
        const [u] = await tx
          .update(mailReplies)
          .set(over ? { state: "skipped", reason: over, updatedAt: sql`now()` } : { state: "sending", updatedAt: sql`now()` })
          .where(and(eq(mailReplies.id, r!.id), eq(mailReplies.state, "ready")))
          .returning();
        return u ?? (await tx.select().from(mailReplies).where(eq(mailReplies.id, r!.id)))[0];
      });
    }
    if (r.state === "sending") {
      const res = await this.d.respond({ message_id: messageId, to, text: r.text, idempotency_key: key, signature: "chief_of_staff" });
      let state: string;
      let reason: string | null = null;
      if (res.kind === "sent") {
        state = "sent";
        reason = res.repeated ? "sent before" : null;
      } else if (res.kind === "error" || RETRY_REFUSALS.includes(res.refused)) {
        const tries = r.tries + 1;
        await db.update(mailReplies).set({ tries, reason: cleanLine(res.reason, 300), updatedAt: sql`now()` }).where(eq(mailReplies.id, r.id));
        if (tries < REPLY_TRIES) return this.wait(w, `The reply couldn't go yet: ${res.reason}`);
        // never reached the manager, or always refused by its limits: given up (a lost answer may still have gone)
        state = res.kind === "error" ? "in_doubt" : "refused";
        reason = res.reason;
      } else {
        state = res.refused === "in_doubt" ? "in_doubt" : res.refused === "send_failed" ? "failed" : "refused";
        reason = res.reason;
      }
      [r] = await db.update(mailReplies).set({ state, reason: reason ? cleanLine(reason, 300) : null, updatedAt: sql`now()` }).where(eq(mailReplies.id, r.id)).returning();
    }
    const unsent = ["skipped", "refused", "failed"].includes(r.state);
    return this.tx(async (tx) => {
      const next = await this.move(tx, w, { step: "done", error: null });
      if (unsent && HOLD_IF_UNSENT.includes(kind)) {
        // the question back or the answer didn't go: the mail it was about waits for the owner instead
        const id = kind === "ask_again" ? (w.originalId ?? req.id) : req.id;
        const over = r!.state === "skipped";
        await tx
          .update(mailRequests)
          .set({ state: "held", reason: kind === "answer" ? (over ? "answer_limit" : "answer_unsent") : over ? "reply_limit" : "reply_failed", updatedAt: sql`now()` })
          .where(and(eq(mailRequests.id, id), inArray(mailRequests.state, ["asking", "answered"])));
      }
      return next;
    });
  }
}

// ─── The owner chooses ──────────────────────────────────────────────────────

/**
 * The held mail an admin may settle by choosing its project (Settings → Email): not clear after asking twice, the
 * question back over the limits or not sent, or left over 48 hours. Not a general question whose answer failed.
 */
export const CHOOSABLE = ["unclear", "reply_limit", "reply_failed", "stale"];

export function choosable(r: { kind: string; trial: boolean; state: string; reason: string | null; taskId: number | null }): boolean {
  return r.kind === "person" && !r.trial && r.taskId === null && r.state === "held" && CHOOSABLE.includes(r.reason ?? "");
}

/**
 * An admin chooses the project of a held mail: it becomes a request there, as if the sender had named it, and they
 * get the reply naming it, in the thread's latest mail from them. Only a project they may ask on now. The reader's
 * next round files it (kick it to be sooner).
 */
export async function chooseProject(db: Db, input: { requestId: number; projectId: number; by: string }): Promise<{ ok: true } | { error: string }> {
  const [row] = await db.select().from(mailRequests).where(eq(mailRequests.id, input.requestId));
  if (!row || !choosable(row)) return { error: "This mail can't be given a project (any more)." };
  const s = await senderNow(db, row.fromAddress);
  const p = s.projects.find((x) => x.id === input.projectId);
  if (!p) return { error: `${row.fromAddress ?? "They"} can't ask on that project.` };
  // the newest mail of theirs in the thread: the reply goes there
  const [latest] = row.threadId
    ? await db
        .select({ id: mailRequests.managerMessageId })
        .from(mailRequests)
        .where(and(eq(mailRequests.threadId, row.threadId), eq(mailRequests.fromAddress, row.fromAddress ?? ""), eq(mailRequests.trial, false), eq(mailRequests.kind, "person")))
        .orderBy(desc(mailRequests.receivedAt), desc(mailRequests.id))
        .limit(1)
    : [];
  return db.transaction(async (tx) => {
    const [moved] = await tx
      .update(mailRequests)
      .set({ state: "working", reason: "ticket", projectId: p.id, updatedAt: sql`now()` })
      .where(and(eq(mailRequests.id, row.id), eq(mailRequests.state, row.state), isNull(mailRequests.taskId)))
      .returning({ id: mailRequests.id });
    if (!moved) return { error: "Someone or something settled it meanwhile." };
    const work = { step: "file", projectId: p.id, reason: "ticket_chosen", replyKind: null, replyTo: latest?.id ?? row.managerMessageId, tries: 0, error: null, nextAt: sql`now()`, claimedBy: null, claimedUntil: null, updatedAt: sql`now()` };
    await tx
      .insert(mailWork)
      .values({ requestId: row.id, ...work })
      .onConflictDoUpdate({ target: mailWork.requestId, set: work });
    await tx.insert(mailAudit).values({ by: input.by, action: "choose", detail: `${row.fromAddress ?? "a mail"}'s "${cleanLine(row.subject ?? "", 80)}" → ${p.slug}` });
    return { ok: true as const };
  });
}
