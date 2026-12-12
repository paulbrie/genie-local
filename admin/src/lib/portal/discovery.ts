import "server-only";

import { readFile } from "node:fs/promises";
import path from "node:path";

import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";

import { db } from "@/db";
import { portalAudit, projects, taskComments, taskDiscovery, tasks } from "@/db/schema";
import { runClaudeReadOnly } from "@/lib/claude-cli";

import { authorLabel, isDelegationNote, portalFiler, withoutPortalNote } from "./core";
import {
  blockReason,
  DISCOVERY_AUTHOR,
  type DiscoveryStage,
  discoveryPrompt,
  extractTurnJson,
  parseTurn,
  type Plan,
  planSection,
  type Question,
  scrub,
  SKIP_WORDS,
  type Turn,
  TURN_JSON_SCHEMA,
  turnComment, type PlanningState, planningState } from "./discovery-core";
import { isProgressNote } from "./progress-core";

/**
 * The planning conversation on a request from the portal (discovery-core.ts has the words; task_discovery the state).
 * Filing a request starts it. A turn: Claude, with Read/Glob/Grep in the project's folder and nothing else
 * (claude-cli.ts runClaudeReadOnly), is given the request, the README, the thread and what was settled, and answers
 * with a message, up to two questions with options, and in the end a plan; the turn becomes a comment on the ticket
 * (author "discovery"), the questions wait in the row for the portal to draw as buttons. The person's answers are
 * ordinary comments; each new one (or the owner's) means another turn. The ticker runs the turns, a couple at a
 * time box-wide, in the live admin (instrumentation.ts), kicked at once by the routes so the first questions come
 * within a minute. Once the plan is written the ticket waits for the owner (approve, send back, skip), and until
 * then it can't be started from either side (discoveryBlockReason).
 */

export const DISCOVERY_EVERY_MS = 15_000;
/** Turns running at once, box-wide: each is a Claude session of a minute or two. */
const MAX_AT_ONCE = 2;
const TURN_TIMEOUT_MS = 240_000;
const MODEL = "opus";

export type Discovery = {
  stage: DiscoveryStage;
  round: number;
  asked: number;
  pending: Question[];
  decisions: string[];
  plan: Plan | null;
  busy: boolean;
  lastError: string | null;
  updatedAt: Date;
};

const asDiscovery = (r: typeof taskDiscovery.$inferSelect): Discovery => ({
  stage: r.stage as DiscoveryStage,
  round: r.round,
  asked: r.asked,
  pending: (r.pending as Question[]) ?? [],
  decisions: (r.decisions as string[]) ?? [],
  plan: (r.plan as Plan | null) ?? null,
  busy: !!r.busyUntil && r.busyUntil.getTime() > Date.now(),
  lastError: r.lastError,
  updatedAt: r.updatedAt,
});

/** The ticket's planning, or null when it has none (a ticket from this side, or from before). */
export async function discoveryOf(taskId: number): Promise<Discovery | null> {
  const [r] = await db.select().from(taskDiscovery).where(eq(taskDiscovery.taskId, taskId)).limit(1);
  return r ? asDiscovery(r) : null;
}

/**
 * Where the planning of each of a project's tickets stands, by id (the Tasks tab's cards, planningState): with
 * whether a word from the person or the owner is waiting for Claude's turn (what tickDiscovery looks for), so the
 * board says "thinking" from that word on, before the turn is under way.
 */
export async function discoveryStages(projectId: number): Promise<Record<number, PlanningState>> {
  const rows = await db
    .select({
      id: taskDiscovery.taskId,
      stage: taskDiscovery.stage,
      busyUntil: taskDiscovery.busyUntil,
      pending: sql<number>`jsonb_array_length(${taskDiscovery.pending})`,
      lastError: taskDiscovery.lastError,
      unanswered: sql<boolean>`exists (select 1 from task_comments c where c.task_id = ${taskDiscovery.taskId} and c.id > ${taskDiscovery.answeredThrough} and c.author <> ${DISCOVERY_AUTHOR} and c.author <> 'progress')`,
    })
    .from(taskDiscovery)
    .innerJoin(tasks, eq(tasks.id, taskDiscovery.taskId))
    .where(eq(tasks.projectId, projectId));
  const out: Record<number, PlanningState> = {};
  for (const r of rows) {
    const state = planningState({ stage: r.stage, busy: !!r.busyUntil && r.busyUntil.getTime() > Date.now(), pending: r.pending, failed: !!r.lastError, unanswered: r.unanswered });
    if (state) out[r.id] = state;
  }
  return out;
}

/** Start the planning on a request just filed: a row, and the first turn as soon as the ticker gets to it. */
export async function startDiscovery(taskId: number): Promise<void> {
  await db.insert(taskDiscovery).values({ taskId }).onConflictDoNothing();
  kickDiscovery();
}

/** Why `taskId` can't be delegated or started now, for the owner, or null. */
export async function discoveryBlockReason(taskId: number): Promise<string | null> {
  const [r] = await db
    .select({ stage: taskDiscovery.stage, description: tasks.description })
    .from(taskDiscovery)
    .innerJoin(tasks, eq(tasks.id, taskDiscovery.taskId))
    .where(eq(taskDiscovery.taskId, taskId))
    .limit(1);
  return r ? blockReason(r.stage, portalFiler(r.description) ?? "the person who filed it") : null;
}

/** The person (or the owner, `by`) goes without the planning: the request stands as written. */
export async function skipDiscovery(taskId: number, by: string): Promise<boolean> {
  const [r] = await db
    .update(taskDiscovery)
    .set({ stage: "skipped", pending: [], busyUntil: null, updatedAt: new Date() })
    .where(and(eq(taskDiscovery.taskId, taskId), inArray(taskDiscovery.stage, ["asking", "ready"])))
    .returning({ id: taskDiscovery.taskId });
  if (!r) return false;
  await db.insert(taskComments).values({ taskId, author: DISCOVERY_AUTHOR, body: `Alright: no more questions. The request goes to the team as written${by ? ` (${by} said so)` : ""}.` });
  return true;
}

/**
 * The owner approves the plan: it goes onto the ticket's description (planSection), where the agent that builds it
 * reads it, and the ticket can be started.
 */
export async function approveDiscovery(projectId: number, taskId: number, by: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const [row] = await db
    .select({ task: tasks, plan: taskDiscovery.plan, stage: taskDiscovery.stage })
    .from(taskDiscovery)
    .innerJoin(tasks, eq(tasks.id, taskDiscovery.taskId))
    .where(and(eq(taskDiscovery.taskId, taskId), eq(tasks.projectId, projectId)))
    .limit(1);
  if (!row) return { ok: false, error: "This ticket has no planning." };
  if (row.stage !== "ready" || !row.plan) return { ok: false, error: row.stage === "asking" ? "The plan isn't written yet: the questions are still open." : "Nothing to approve." };
  const who = portalFiler(row.task.description) ?? "the person who filed it";
  const section = planSection(row.plan as Plan, who, new Date());
  const description = `${(row.task.description ?? "").trimEnd()}\n\n${section}`;
  await db.transaction(async (tx) => {
    await tx.update(tasks).set({ description, updatedAt: new Date() }).where(eq(tasks.id, taskId));
    await tx.update(taskDiscovery).set({ stage: "approved", pending: [], updatedAt: new Date() }).where(eq(taskDiscovery.taskId, taskId));
    await tx.insert(taskComments).values({ taskId, author: "user", body: "The plan is approved. The team can start on it." });
    await tx.insert(portalAudit).values({ projectId, userId: null, action: "approve", taskId, detail: `plan approved by ${by}` });
  });
  return { ok: true };
}

/** The owner sends the plan back with a note: the planning goes on, the note the next turn's first concern. */
export async function sendBackDiscovery(projectId: number, taskId: number, note: string, by: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const [row] = await db
    .select({ stage: taskDiscovery.stage })
    .from(taskDiscovery)
    .innerJoin(tasks, eq(tasks.id, taskDiscovery.taskId))
    .where(and(eq(taskDiscovery.taskId, taskId), eq(tasks.projectId, projectId)))
    .limit(1);
  if (!row) return { ok: false, error: "This ticket has no planning." };
  if (row.stage !== "ready") return { ok: false, error: "Only a plan waiting for approval can be sent back." };
  const text = note.trim();
  if (!text) return { ok: false, error: "Say what should change." };
  await db.transaction(async (tx) => {
    await tx.update(taskDiscovery).set({ stage: "asking", updatedAt: new Date() }).where(eq(taskDiscovery.taskId, taskId));
    await tx.insert(taskComments).values({ taskId, author: "user", body: `Sent back for another look: ${text}` });
    await tx.insert(portalAudit).values({ projectId, userId: null, action: "sendback", taskId, detail: `plan sent back by ${by}: ${text.slice(0, 400)}` });
  });
  kickDiscovery();
  return { ok: true };
}

// --- the ticker --------------------------------------------------------------------------------------------------

let timer: NodeJS.Timeout | null = null;
let running = false;
const inFlight = new Set<number>();

export function startDiscoveryTicker(): void {
  if (timer) return;
  timer = setInterval(() => void tickDiscovery(), DISCOVERY_EVERY_MS);
  timer.unref();
}

/** A turn as soon as possible (a request filed, an answer written): the ticker's round, now. Only where the ticker runs (the live admin). */
export function kickDiscovery(): void {
  if (!timer) return;
  setTimeout(() => void tickDiscovery(), 50).unref();
}

/**
 * One round: every planning with questions open whose latest word is the person's or the owner's (or that hasn't
 * started), a turn each, up to MAX_AT_ONCE at a time.
 */
export async function tickDiscovery(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const now = new Date();
    const rows = await db
      .select({ taskId: taskDiscovery.taskId, round: taskDiscovery.round, answeredThrough: taskDiscovery.answeredThrough })
      .from(taskDiscovery)
      .where(and(eq(taskDiscovery.stage, "asking"), or(isNull(taskDiscovery.busyUntil), lt(taskDiscovery.busyUntil, now))))
      .orderBy(asc(taskDiscovery.updatedAt));
    const due: number[] = [];
    for (const r of rows) {
      if (inFlight.has(r.taskId)) continue;
      if (r.round === 0) {
        due.push(r.taskId);
        continue;
      }
      const [latest] = await db
        .select({ id: taskComments.id })
        .from(taskComments)
        .where(and(eq(taskComments.taskId, r.taskId), gt(taskComments.id, r.answeredThrough), sql`${taskComments.author} <> ${DISCOVERY_AUTHOR}`, sql`${taskComments.author} <> 'progress'`))
        .orderBy(desc(taskComments.id))
        .limit(1);
      if (latest) due.push(r.taskId);
    }
    const room = Math.max(0, MAX_AT_ONCE - inFlight.size);
    for (const id of due.slice(0, room)) {
      inFlight.add(id);
      void runTurn(id)
        .catch((e) => console.warn(`[portal] planning turn on #${id}: ${e instanceof Error ? e.message : String(e)}`))
        .finally(() => {
          inFlight.delete(id);
          // (an answer that came while the turn ran: the next round sees it)
        });
    }
  } catch (e) {
    console.warn(`[portal] planning: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    running = false;
  }
}

/** The thread as the turn is told it: the person by name, the turns as "You", the owner as "The team"; no notes. */
async function threadOf(taskId: number) {
  const rows = await db.select().from(taskComments).where(eq(taskComments.taskId, taskId)).orderBy(asc(taskComments.createdAt), asc(taskComments.id));
  const thread = rows
    .filter((c) => !isDelegationNote(c) && !isProgressNote(c))
    .map((c) => ({ id: c.id, who: c.author === DISCOVERY_AUTHOR ? "You" : authorLabel(c.author, "The team"), author: c.author, text: c.body }));
  return { thread, latestId: rows.length ? rows[rows.length - 1].id : 0 };
}

/** One turn on `taskId`: the prompt, Claude, the comment and the row. Throws what went wrong (the row keeps it). */
export async function runTurn(taskId: number): Promise<void> {
  const [row] = await db
    .select({ d: taskDiscovery, task: tasks, project: projects })
    .from(taskDiscovery)
    .innerJoin(tasks, eq(tasks.id, taskDiscovery.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(taskDiscovery.taskId, taskId))
    .limit(1);
  if (!row || row.d.stage !== "asking") return;
  const d = row.d;
  const locked = await db
    .update(taskDiscovery)
    .set({ busyUntil: new Date(Date.now() + TURN_TIMEOUT_MS + 30_000) })
    .where(and(eq(taskDiscovery.taskId, taskId), or(isNull(taskDiscovery.busyUntil), lt(taskDiscovery.busyUntil, new Date()))))
    .returning({ id: taskDiscovery.taskId });
  if (!locked.length) return;

  try {
    const { thread, latestId } = await threadOf(taskId);
    const who = portalFiler(row.task.description) ?? "the person who filed it";
    const lastWords = [...thread].reverse().find((m) => m.author !== DISCOVERY_AUTHOR);
    const skipAsked = !!lastWords && SKIP_WORDS.test(lastWords.text.trim());
    const sentBack = !!lastWords && lastWords.author === "user" && lastWords.text.startsWith("Sent back for another look: ");
    const prompt = discoveryPrompt({
      project: row.project.name || row.project.slug,
      who,
      title: row.task.title,
      description: withoutPortalNote(row.task.description) ?? "",
      readme: await readme(row.project.path),
      thread: thread.map((m) => ({ who: m.who, text: m.text })),
      decisions: (d.decisions as string[]) ?? [],
      round: d.round,
      asked: d.asked,
      skipAsked,
      sentBack,
    });
    const turn = await takeTurn(prompt, row.project.path, d.asked, d.round, skipAsked);
    const body = turnComment(turn);
    const decisions = [...((d.decisions as string[]) ?? []), ...turn.decisions.map((x) => scrub(x))].slice(-60);
    await db.transaction(async (tx) => {
      await tx.insert(taskComments).values({ taskId, author: DISCOVERY_AUTHOR, body });
      await tx
        .update(taskDiscovery)
        .set({
          stage: turn.done ? "ready" : "asking",
          round: d.round + 1,
          asked: d.asked + turn.questions.length,
          pending: turn.questions,
          decisions,
          plan: turn.plan ? scrubPlan(turn.plan) : d.plan,
          answeredThrough: latestId,
          busyUntil: null,
          lastError: null,
          updatedAt: new Date(),
        })
        .where(eq(taskDiscovery.taskId, taskId));
      await tx.update(tasks).set({ updatedAt: new Date() }).where(eq(tasks.id, taskId));
      if (turn.done) await tx.insert(portalAudit).values({ projectId: row.project.id, userId: null, action: "plan", taskId, detail: `plan ready after ${d.round + 1} turns` });
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await db.update(taskDiscovery).set({ busyUntil: null, lastError: message.slice(0, 500), updatedAt: new Date() }).where(eq(taskDiscovery.taskId, taskId));
    throw e;
  }
}

const scrubPlan = (p: Plan): Plan => ({ summary: scrub(p.summary), assumptions: p.assumptions.map(scrub), risks: p.risks.map(scrub), order: p.order.map(scrub), later: p.later.map(scrub) });

async function readme(dir: string): Promise<string> {
  for (const name of ["README.md", "README.MD", "readme.md"]) {
    try {
      return await readFile(path.join(dir, name), "utf8");
    } catch {
      /* the next spelling */
    }
  }
  return "";
}

/**
 * Claude's turn (or, with PORTAL_DISCOVERY_STUB=1 on a test instance, a canned one: questions on the first turn, a
 * plan on the next, and a plan at once when asked to skip). A turn that isn't a turn is tried once more.
 */
async function takeTurn(prompt: string, cwd: string, asked: number, round: number, skipAsked: boolean): Promise<Turn> {
  if (process.env.PORTAL_DISCOVERY_STUB === "1") return stubTurn(asked, round, skipAsked);
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const raw = await runClaudeReadOnly(attempt ? `${prompt}\n\n(Your last answer was not a valid turn: ${String(lastError).slice(0, 200)}. Answer with the JSON object only.)` : prompt, { cwd, model: MODEL, timeoutMs: TURN_TIMEOUT_MS, schema: TURN_JSON_SCHEMA });
    try {
      return parseTurn(extractTurnJson(raw), asked);
    } catch (e) {
      lastError = e;
    }
  }
  throw new Error(`not a turn: ${String(lastError).slice(0, 200)}`);
}

function stubTurn(asked: number, round: number, skipAsked: boolean): Turn {
  if (round === 0 && !skipAsked) {
    return parseTurn(
      {
        message: "What already works: the page shows the weather. What's missing: the forecast for the week. Two questions:",
        questions: [
          { text: "How many days ahead?", options: [{ label: "3 days" }, { label: "7 days" }], note: "my pick: 7 days" },
          { text: "Where should it show?", options: [{ label: "Under today's weather" }, { label: "On its own page" }] },
        ],
      },
      asked,
    );
  }
  return parseTurn(
    {
      message: "I've finished planning this and sent it to the project's owner. Nothing gets built until they approve it.",
      decisions: round === 0 ? [] : [`Q${asked - 1}: as picked`, `Q${asked}: as picked`],
      done: true,
      plan: { summary: "A week's forecast under today's weather.", assumptions: ["The weather source gives a week"], risks: ["More calls to the weather source"], order: ["the data", "the page"], later: ["hourly detail"] },
    },
    asked,
  );
}
