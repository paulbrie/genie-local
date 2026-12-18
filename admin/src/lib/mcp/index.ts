import "server-only";

import { cookies } from "next/headers";

import { db } from "@/db";
import { chiefNow, chiefTeam, viewerOf, viewerOfRequest } from "@/lib/chief";
import { threadView } from "@/lib/chief/chat-core";
import { listThreads, teamWorkers } from "@/lib/chief/chat-store";
import { countWaiting } from "@/lib/chief/store";
import { teamView, type TeamSource } from "@/lib/chief/team-core";
import { RateLimiter } from "@/lib/portal/core";
import { SESSION_COOKIE } from "@/lib/session";

import { mcpApi, type ConsentView, type McpApi } from "./api";
import type { ChiefState, FactoryFacts } from "./spoken-core";
import * as store from "./store";
import type { ToolReads } from "./tools";

// The Claude connector in the app: the handlers on the app's database, its limiters (one set per process), who a
// session is (the Chief of Staff page's viewer), and what the tools read: the projects, and the factory's state from
// the reads the Chief of Staff page already makes (the chief's terminal, its threads, decisions, staff) plus the
// tickets in progress. See AGENTS.md "The Claude connector".

const g = globalThis as unknown as { __mcpApi?: McpApi; __mcpLimiters?: { calls: RateLimiter; badBearer: RateLimiter; token: RateLimiter; authorize: RateLimiter } };

const limiters = () => (g.__mcpLimiters ??= { calls: new RateLimiter(), badBearer: new RateLimiter(), token: new RateLimiter(), authorize: new RateLimiter() });

/** The chief's terminal in one word. */
function chiefStateOf(c: { name: string | null; status: string | null }): ChiefState {
  if (!c.name) return "none";
  if (!c.status) return "unknown";
  if (!c.status.startsWith("claude")) return "no_claude";
  return c.status === "claude-input" ? "prompt" : "running";
}

/** Each read on its own: one that fails (a migration not run, the terminal unreadable) leaves its part at its default. */
const settled = async <T>(p: Promise<T>, fallback: T): Promise<T> => p.catch(() => fallback);

async function factory(): Promise<FactoryFacts> {
  const unknownTeam: TeamSource = { known: false, why: "" };
  const [chief, threads, waiting, team, workers, tickets] = await Promise.all([
    settled(chiefNow(), { name: null, status: null }),
    settled(listThreads(db), []),
    settled(countWaiting(db), 0),
    settled(chiefTeam(), unknownTeam),
    settled(teamWorkers(db), []),
    store.ticketsInProgress(db),
  ]);
  const views = threads.map((t) => threadView(t));
  const staff = teamView(team, workers);
  return {
    chief: chiefStateOf(chief),
    threadsWorking: views.filter((v) => v === "working").length,
    threadsNeedYou: views.filter((v) => v === "needs_you").length,
    decisionsWaiting: waiting,
    staffActive: staff.workers === null || staff.advisors === null ? null : staff.workers + staff.advisors,
    ticketsInProgress: tickets,
  };
}

const reads: ToolReads = {
  projects: () => store.listProjects(db),
  factory,
  // (step 2 starts tasks by voice; until then there are none to list)
  voiceTasks: async () => [],
};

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
