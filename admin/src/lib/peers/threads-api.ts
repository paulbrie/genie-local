// Agent to Agent, the owner's HTTP side (threads-api.test.ts): the routes under /api/agent-to-agent that the page
// (src/app/agent-to-agent) reads, and its three controls (pause, resume, revoke). For the server's admins only (the
// shared login, or a user whose role is admin: the Chief of Staff page's and the Frontier page's rule, migration 0044),
// checked by every handler first (the proxy also answers 401 to a request without a session; these are never under
// /api/peer, so a peer's key reaches none of them): anyone else, a member included, gets 403 and nothing else. Read only but for the controls, which are
// store.ts's own (setPaused, revokeKey). Wired to the app's database in src/app/api/agent-to-agent; the tests give
// their own store.

import { NextResponse } from "next/server";

import { PeerNotReady } from "./store";
import { PAGE_LIMITS, type ActivityItem, type AgentRow, type MessageView } from "./threads-view";

/** What the handlers need of the database (threads.ts and store.ts, bound to a db). */
export type ThreadsStore = {
  agents(): Promise<AgentRow[]>;
  agentById(id: number): Promise<AgentRow | null>;
  unansweredTotal(): Promise<number>;
  threadPage(keyId: number, opts: { before?: number }): Promise<{ messages: MessageView[]; hasOlder: boolean }>;
  threadSince(keyId: number, from: number): Promise<MessageView[]>;
  searchThread(keyId: number, q: string): Promise<{ matches: MessageView[]; total: number }>;
  activity(opts: { keyId?: number; unanswered?: boolean; before?: number }): Promise<{ items: ActivityItem[]; hasMore: boolean }>;
  /** the live key of that name's id (not revoked), or null */
  liveKeyId(name: string): Promise<number | null>;
  setPaused(name: string, paused: boolean): Promise<boolean>;
  revokeKey(name: string): Promise<boolean>;
};

/** Who a request is (src/lib/chief's viewerOfRequest): only `admin` gets anything; `name` goes in the log line. */
export type ThreadsViewer = { admin: boolean; name: string };

export type ThreadsDeps = {
  /** the session's viewer, or null without one */
  viewer(req: Request): Promise<ThreadsViewer | null>;
  store: ThreadsStore;
  log?(line: string): void;
};

export const ACTIONS = ["pause", "resume", "revoke"] as const;
export type Action = (typeof ACTIONS)[number];

const NO_STORE = { "cache-control": "no-store" };
const json = (status: number, body: unknown) => NextResponse.json(body, { status, headers: NO_STORE });
const fail = (status: number, error: string) => json(status, { error });
const FORBIDDEN = () => fail(403, "forbidden");

/** A whole number id (a key's, a message's), or null. */
export function idOf(v: string | null | undefined): number | null {
  return v && /^\d{1,10}$/.test(v) && Number(v) >= 1 && Number(v) <= 2_147_483_647 ? Number(v) : null;
}

/** An optional id in the query: undefined when absent, null when it isn't one. */
function optionalId(v: string | null): number | undefined | null {
  return v === null || v === "" ? undefined : idOf(v);
}

/** A thread's query: a page (`before`), a poll (`from`, 0 included) or a search (`q`); one at most. */
export function parseThreadQuery(params: URLSearchParams): { kind: "page"; before?: number } | { kind: "since"; from: number } | { kind: "search"; q: string } | { error: string } {
  const q = params.get("q");
  const from = params.get("from");
  const before = optionalId(params.get("before"));
  if (before === null) return { error: "before must be a message id" };
  const asked = [q !== null && q.trim() !== "", from !== null, before !== undefined].filter(Boolean).length;
  if (asked > 1) return { error: "one of before, from or q" };
  if (q !== null && q.trim() !== "") {
    if (q.length > PAGE_LIMITS.searchChars) return { error: `a search is ${PAGE_LIMITS.searchChars} characters at most` };
    return { kind: "search", q: q.trim() };
  }
  if (from !== null) {
    const n = from === "0" ? 0 : idOf(from);
    if (n === null) return { error: "from must be a message id or 0" };
    return { kind: "since", from: n };
  }
  return { kind: "page", before };
}

/** The timeline's query: `agent` (a key's id), `unanswered=1`, `before`. */
export function parseActivityQuery(params: URLSearchParams): { keyId?: number; unanswered: boolean; before?: number } | { error: string } {
  const keyId = optionalId(params.get("agent"));
  const before = optionalId(params.get("before"));
  if (keyId === null) return { error: "agent must be a key's id" };
  if (before === null) return { error: "before must be a message id" };
  return { keyId, unanswered: params.get("unanswered") === "1", before };
}

/** A control's JSON: `{ action: "pause" | "resume" | "revoke" }`. */
export function parseAction(body: unknown): Action | null {
  const a = body && typeof body === "object" && !Array.isArray(body) ? (body as { action?: unknown }).action : null;
  return typeof a === "string" && (ACTIONS as readonly string[]).includes(a) ? (a as Action) : null;
}

const NOT_READY = "Agent to agent isn't ready on this server: its database change (migration 0042) hasn't run yet.";

async function guarded(f: () => Promise<Response>): Promise<Response> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof PeerNotReady) return json(503, { error: NOT_READY, ready: false });
    throw e;
  }
}

export type ThreadsApi = {
  /** GET /api/agent-to-agent: the agents (`?view=badge`: the badge's count; `?view=activity`: the timeline) */
  list(req: Request): Promise<Response>;
  /** GET /api/agent-to-agent/<id>: one agent and its thread (a page, a poll or a search) */
  thread(req: Request, id: string): Promise<Response>;
  /** POST /api/agent-to-agent/<id> {action}: pause, resume or revoke its key */
  act(req: Request, id: string): Promise<Response>;
};

export function threadsApi(d: ThreadsDeps): ThreadsApi {
  const { store } = d;
  /** The admin asking, or null (a member, or no session): refused alike. */
  const adminOf = async (req: Request): Promise<ThreadsViewer | null> => {
    const me = await d.viewer(req);
    return me?.admin === true ? me : null;
  };
  return {
    async list(req) {
      if (!(await adminOf(req))) return FORBIDDEN();
      const params = new URL(req.url).searchParams;
      const view = params.get("view");
      if (view === "badge") {
        // (the sidebar asks before the migration too: no count, not an error)
        try {
          return json(200, { ready: true, unanswered: await store.unansweredTotal() });
        } catch (e) {
          if (e instanceof PeerNotReady) return json(200, { ready: false, unanswered: 0 });
          throw e;
        }
      }
      return guarded(async () => {
        if (view === "activity") {
          const q = parseActivityQuery(params);
          if ("error" in q) return fail(400, q.error);
          return json(200, { ready: true, ...(await store.activity(q)) });
        }
        if (view !== null && view !== "agents") return fail(400, "view is agents, activity or badge");
        return json(200, { ready: true, agents: await store.agents() });
      });
    },

    async thread(req, idParam) {
      if (!(await adminOf(req))) return FORBIDDEN();
      const id = idOf(idParam);
      if (id === null) return fail(404, "no such agent");
      const q = parseThreadQuery(new URL(req.url).searchParams);
      if ("error" in q) return fail(400, q.error);
      return guarded(async () => {
        const agent = await store.agentById(id);
        if (!agent) return fail(404, "no such agent");
        if (q.kind === "search") return json(200, { agent, ...(await store.searchThread(id, q.q)) });
        if (q.kind === "since") return json(200, { agent, messages: await store.threadSince(id, q.from) });
        return json(200, { agent, ...(await store.threadPage(id, { before: q.before })) });
      });
    },

    async act(req, idParam) {
      const me = await adminOf(req);
      if (!me) return FORBIDDEN();
      const id = idOf(idParam);
      if (id === null) return fail(404, "no such agent");
      let body: unknown = null;
      try {
        body = JSON.parse((await req.text()).slice(0, 1000));
      } catch {
        /* said below */
      }
      const action = parseAction(body);
      if (!action) return fail(400, 'Send {"action": "pause" | "resume" | "revoke"}.');
      return guarded(async () => {
        const agent = await store.agentById(id);
        if (!agent) return fail(404, "no such agent");
        if (agent.state === "revoked") return fail(409, `"${agent.name}"'s key is revoked already.`);
        // by name, as the CLI: the name's live key must be this one (not a newer key given the same name since)
        if ((await store.liveKeyId(agent.name)) !== id) return fail(409, `"${agent.name}" isn't this key any more: reload.`);
        const done = action === "revoke" ? await store.revokeKey(agent.name) : await store.setPaused(agent.name, action === "pause");
        if (!done) return fail(409, `No live key named "${agent.name}".`);
        d.log?.(`[peers] ${agent.name}: ${action === "revoke" ? "revoked" : action === "pause" ? "paused" : "resumed"} from the Agent to Agent page by ${me.name}`);
        return json(200, { agent: await store.agentById(id) });
      });
    },
  };
}
