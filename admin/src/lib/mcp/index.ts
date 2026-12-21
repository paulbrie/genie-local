import "server-only";

import { cookies } from "next/headers";

import { db } from "@/db";
import { chiefNow, chiefTeam, kickChiefSweeper, viewerOf, viewerOfRequest } from "@/lib/chief";
import { attachmentsOfMessages } from "@/lib/chief/attach-store";
import { threadView } from "@/lib/chief/chat-core";
import * as chat from "@/lib/chief/chat-store";
import { ChiefNotReady, countWaiting, userByEmail } from "@/lib/chief/store";
import { teamView, type TeamSource } from "@/lib/chief/team-core";
import { RateLimiter } from "@/lib/portal/core";
import { SESSION_COOKIE } from "@/lib/session";

import { mcpApi, type ConsentView, type McpApi } from "./api";
import type { ChiefState, FactoryFacts, FactoryThread } from "./spoken-core";
import * as store from "./store";
import { awaitingOwner, shortTitle } from "./threads-core";
import type { ConnectorChat } from "./threads";
import type { ToolDeps, ToolReads } from "./tools";
import { voiceTaskLine, type VoiceTask } from "./tools-core";
import { voiceFocusStore } from "./voice-focus";
import { closedList } from "../voice/store";

// The Claude connector in the app: the handlers on the app's database, its limiters (one set per process), who a
// session is (the Chief of Staff page's viewer), what the tools read (the projects, and the factory's state from the
// reads the Chief of Staff page already makes: the chief's terminal, its threads, decisions, staff; plus the tickets in
// progress) and, from step 2, the Chief of Staff's chat as the thread tools read and write it (chat-store.ts, the
// page's own path; the sweeper kicked after a post). See AGENTS.md "The Claude connector".

const g = globalThis as unknown as { __mcpApi?: McpApi; __mcpLimiters?: { calls: RateLimiter; badBearer: RateLimiter; token: RateLimiter; authorize: RateLimiter } };

const limiters = () => (g.__mcpLimiters ??= { calls: new RateLimiter(), badBearer: new RateLimiter(), token: new RateLimiter(), authorize: new RateLimiter() });

/** The chief's terminal in one word. */
function chiefStateOf(c: { name: string | null; status: string | null }): ChiefState {
  if (!c.name) return "none";
  if (!c.status) return "unknown";
  if (c.status.startsWith("codex-")) return c.status === "codex-input" ? "prompt" : "running";
  if (!c.status.startsWith("claude")) return "no_claude";
  return c.status === "claude-input" ? "prompt" : "running";
}

/** Each read on its own: one that fails (a migration not run, the terminal unreadable) leaves its part at its default. */
const settled = async <T>(p: Promise<T>, fallback: T): Promise<T> => p.catch(() => fallback);

/** Whether these threads wait for the owner (threads-core's rule), from their facts and their last words. */
async function awaitingOf(threads: readonly chat.ThreadFacts[], owner: string): Promise<Map<number, boolean>> {
  const words = await store.lastWordsOf(
    db,
    threads.map((t) => t.id),
    `user:${owner}`,
  );
  return new Map(
    threads.map((t) => {
      const w = words.get(t.id);
      return [t.id, awaitingOwner({ closed: !!t.closedAt, waitingDecisions: t.waitingDecisions, state: t.state, stateAt: t.stateAt, ownerLast: w?.ownerLast ?? null, chiefLast: w?.chiefLast ?? null })];
    }),
  );
}

/** The open threads as get_factory_status lists them: those waiting for the owner first, then needs you, working, done; the latest change first within. */
async function factoryThreads(threads: readonly chat.ThreadFacts[], owner: string): Promise<FactoryThread[]> {
  const open = threads.filter((t) => !t.closedAt);
  const waits = await awaitingOf(open, owner);
  const rank = { needs_you: 1, working: 2, waiting: 3, done: 4 } as const;
  return open
    .map((t) => ({ t, view: threadView(t) as FactoryThread["state"], awaiting: waits.get(t.id) ?? false }))
    .sort((a, b) => Number(b.awaiting) - Number(a.awaiting) || rank[a.view] - rank[b.view] || b.t.lastChangeAt.getTime() - a.t.lastChangeAt.getTime())
    .map(({ t, view, awaiting }) => ({ id: `T-${t.id}`, shortTitle: shortTitle(t.title), state: view, project: t.project, awaitingOwner: awaiting }));
}

async function factory(owner?: string): Promise<FactoryFacts> {
  const unknownTeam: TeamSource = { known: false, why: "" };
  const [chief, threads, waiting, team, workers, tickets] = await Promise.all([
    settled(chiefNow(), { name: null, status: null }),
    settled(chat.listThreads(db), []),
    settled(countWaiting(db), 0),
    settled(chiefTeam(), unknownTeam),
    settled(chat.teamWorkers(db), []),
    store.ticketsInProgress(db),
  ]);
  const views = threads.map((t) => threadView(t));
  const staff = teamView(team, workers);
  const list = owner ? await settled(factoryThreads(threads, owner), undefined) : undefined;
  return {
    chief: chiefStateOf(chief),
    threadsWorking: views.filter((v) => v === "working").length,
    threadsNeedYou: views.filter((v) => v === "needs_you").length,
    decisionsWaiting: waiting,
    staffActive: staff.workers === null || staff.advisors === null ? null : staff.workers + staff.advisors,
    ticketsInProgress: tickets,
    ...(list ? { threads: list } : {}),
  };
}

/** The tasks opened through the connector (mcp_tasks), newest first; none before migration 0052. */
async function voiceTasks(waitingOnly: boolean, owner?: string): Promise<VoiceTask[]> {
  const ids = await store.connectorTaskIds(db, waitingOnly ? 100 : 5);
  if (!ids.length) return [];
  const facts = await chat.threadsByIds(db, ids);
  const byId = new Map(facts.map((f) => [f.id, f]));
  const waits = owner ? await awaitingOf(facts, owner) : new Map<number, boolean>();
  const list = ids
    .map((id) => byId.get(id))
    .filter((f): f is chat.ThreadFacts => !!f)
    .map((f) => {
      const state = threadView(f);
      const awaiting = waits.get(f.id) ?? false;
      return { ref: `T-${f.id}`, project: f.project, state, spoken: voiceTaskLine({ ref: `T-${f.id}`, title: f.title, state, awaitingOwner: awaiting }), title: f.title, shortTitle: shortTitle(f.title), awaitingOwner: awaiting, createdAt: f.createdAt.toISOString() };
    });
  return (waitingOnly ? list.filter((t) => t.awaitingOwner) : list).slice(0, 5);
}

const reads: ToolReads = {
  projects: () => store.listProjects(db),
  factory,
  voiceTasks,
};

/** Migration 0052 ran: kept once yes, asked again a minute after a no. */
let readyAt: { at: number; ok: boolean } | null = null;
async function connectorReady(): Promise<boolean> {
  if (readyAt && (readyAt.ok || Date.now() - readyAt.at < 60_000)) return readyAt.ok;
  const ok = await store.connectorReady(db);
  readyAt = { at: Date.now(), ok };
  return ok;
}

/** The Chief of Staff's chat as the thread tools read and write it: the page's own store, the sweeper kicked after a post. */
const connectorChat: ConnectorChat = {
  ready: connectorReady,
  user: (email) => userByEmail(db, email),
  thread: (id) => chat.getThread(db, id),
  stream: (threadId, limit) => chat.listStream(db, threadId, { limit }),
  attachments: async (ids) => {
    try {
      const m = await attachmentsOfMessages(db, ids);
      return new Map([...m].map(([k, list]) => [k, list.map((a) => ({ label: a.label, kind: a.kind ?? "image" }))]));
    } catch (e) {
      // (a database before migration 0048: no attachments)
      if (e instanceof ChiefNotReady) return new Map();
      throw e;
    }
  },
  waitingDecisions: (threadId) => store.waitingDecisions(db, threadId),
  lastWords: (threadId, subject) => store.lastWords(db, threadId, subject),
  sentRecently: (subject) => chat.sentRecently(db, subject),
  byClientKeys: (subject, keys) => chat.messageByClientKeys(db, subject, keys),
  post: (input, w) => chat.postUserMessage(db, input, w),
  openTask: async (input, w) => {
    const r = await chat.openThread(db, {
      title: input.title,
      origin: "user",
      project: input.project,
      firstBody: input.body,
      firstClientKey: input.clientKey,
      firstVia: input.via,
      by: w,
      inTx: (t, threadId) => store.recordTask(t, { threadId, project: input.project, tokenId: input.tokenId, family: input.family }),
    });
    return { thread: r.thread, repeated: r.repeated };
  },
  projects: () => store.listProjects(db),
  chief: async () => chiefStateOf(await chiefNow()),
  posted: kickChiefSweeper,
};

/** The projects closed to voice and to the connector (voice_settings), read at most every 15 s; the default list before 0053. */
let closedAt: { at: number; list: Promise<string[]> } | null = null;
function closedNow(): Promise<string[]> {
  if (closedAt && Date.now() - closedAt.at < 15_000) return closedAt.list;
  const list = closedList(db);
  closedAt = { at: Date.now(), list };
  list.catch(() => (closedAt = null));
  return list;
}

/**
 * What the connector's tools need, on the app's database (a voice call in the admin runs the same tools with these:
 * src/lib/voice/index.ts). `chiefPage`: the Chief of Staff page, for `details.link`.
 */
export function connectorToolDeps(chiefPage: string | null): ToolDeps {
  return {
    reads,
    chat: connectorChat,
    voice: { show: (email, thread) => voiceFocusStore().show(email, thread) },
    closed: closedNow,
    audit: (row) => store.writeAudit(db, row),
    chiefPage,
  };
}

/** The handlers of /api/mcp, /api/oauth and the consent page, one per process (the SDK's handler is kept in it). */
export function mcpRoutes(): McpApi {
  return (g.__mcpApi ??= mcpApi({
    store: {
      owner: () => store.getOwner(db),
      client: (id) => store.getClient(db, id),
      createRequest: (r) => store.createRequest(db, r),
      request: (id) => store.getRequest(db, id),
      decide: (id, d) => store.decideRequest(db, id, d),
      redeemCode: (hash) => store.redeemCode(db, hash),
      issue: (t) => store.issueTokens(db, t),
      token: (publicId) => store.tokenByPublicId(db, publicId),
      useRefresh: (id) => store.useRefresh(db, id),
      revokeFamily: (family, why) => store.revokeFamily(db, family, why),
      touch: (id) => store.touchToken(db, id),
      userAccess: (email) => store.userAccess(db, email),
      audit: (row) => store.writeAudit(db, row),
    },
    reads,
    chat: connectorChat,
    // (the voice focus: the owner's page follows; the chief's chat route reads the same store, src/lib/mcp/voice.ts)
    voice: { show: (email, thread) => voiceFocusStore().show(email, thread) },
    // (the projects closed to voice and to the connector)
    closed: closedNow,
    limiters: limiters(),
    basePath: process.env.APP_BASE_PATH ?? "/admin",
    env: {
      NODE_ENV: process.env.NODE_ENV,
      MCP: process.env.MCP,
      MCP_ON_DEV: process.env.MCP_ON_DEV,
      MCP_PUBLIC_ORIGIN: process.env.MCP_PUBLIC_ORIGIN,
      APP_PUBLIC_HOSTS: process.env.APP_PUBLIC_HOSTS,
      MCP_ALLOWED_FROM: process.env.MCP_ALLOWED_FROM,
    },
    who: viewerOfRequest,
  }));
}

/** The consent page's state for request `id`, for whoever is signed in (src/app/oauth/consent/[id]). */
export async function consentFor(id: string): Promise<ConsentView> {
  const viewer = await viewerOf((await cookies()).get(SESSION_COOKIE)?.value ?? null);
  try {
    return await mcpRoutes().consentView(id, viewer);
  } catch (e) {
    if (e instanceof store.McpNotReady) return { state: "gone", words: e.message };
    throw e;
  }
}
