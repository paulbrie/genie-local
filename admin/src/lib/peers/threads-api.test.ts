// The owner's Agent to Agent routes (threads-api.ts) with a store in memory: nobody but an admin of the server (a user
// whose role is admin, or the shared login) gets anything from any of them (403 to a member and to no session, and the
// store is never asked), the queries are checked, and the three controls go through store.ts's own functions by name,
// only for this very key. Also what the proxy does with these paths, and that the route files, the page and the
// sidebar are wired through the same check as the Chief of Staff and Frontier pages.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { isPeerApi, isPublicPath, skipsOriginCheck } from "../proxy-rules";
import { PeerNotReady } from "./store";
import { parseAction, parseActivityQuery, parseThreadQuery, threadsApi, type ThreadsStore, type ThreadsViewer } from "./threads-api";
import type { AgentRow } from "./threads-view";

const row = (over: Partial<AgentRow> = {}): AgentRow => ({
  id: 7,
  name: "codex",
  note: "their codex",
  state: "live",
  scopes: [],
  createdAt: "2026-12-01T00:00:00.000Z",
  expiresAt: null,
  revokedAt: null,
  lastUsedAt: null,
  messages: 1,
  fromPeer: 1,
  fromChief: 0,
  unanswered: 1,
  notTold: 0,
  unread: 1,
  lastAt: null,
  lastAuthor: "peer",
  lastPreview: "hi",
  waiting: null,
  nudgedAt: null,
  ...over,
});

/** A store that notes every call, with one key (id 7, "codex"). */
function fakeStore(over: Partial<ThreadsStore> = {}) {
  const calls: string[] = [];
  let agent = row();
  const store: ThreadsStore = {
    agents: async () => (calls.push("agents"), [agent]),
    agentById: async (id) => (calls.push(`agentById ${id}`), id === agent.id ? agent : null),
    unansweredTotal: async () => (calls.push("unansweredTotal"), 3),
    threadPage: async (id, o) => (calls.push(`threadPage ${id} ${o.before ?? "-"}`), { messages: [], hasOlder: false }),
    threadSince: async (id, from) => (calls.push(`threadSince ${id} ${from}`), []),
    searchThread: async (id, q) => (calls.push(`searchThread ${id} ${q}`), { matches: [], total: 0 }),
    activity: async (o) => (calls.push(`activity ${JSON.stringify(o)}`), { items: [], hasMore: false }),
    liveKeyId: async (name) => (calls.push(`liveKeyId ${name}`), agent.state === "revoked" ? null : agent.id),
    setPaused: async (name, paused) => {
      calls.push(`setPaused ${name} ${paused}`);
      agent = row({ state: paused ? "paused" : "live" });
      return true;
    },
    revokeKey: async (name) => {
      calls.push(`revokeKey ${name}`);
      agent = row({ state: "revoked", revokedAt: "2026-12-18T00:00:00.000Z" });
      return true;
    },
    ...over,
  };
  return { store, calls };
}

// (the viewers viewerOfRequest gives: src/lib/chief/index.ts)
const MEMBER: ThreadsViewer = { admin: false, name: "Mira" };
const ADMIN: ThreadsViewer = { admin: true, name: "Ana" };
const SHARED: ThreadsViewer = { admin: true, name: "admin (shared login)" };

const get = (url: string, headers: Record<string, string> = {}) => new Request(`http://localhost/admin/api/agent-to-agent${url}`, { headers });
const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://localhost/admin/api/agent-to-agent${url}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

describe("Agent to Agent: who may", () => {
  for (const [who, viewer] of [
    ["a member", MEMBER],
    ["no session", null],
  ] as const) {
    it(`answers 403 to ${who}, on every route and method, and never asks the store`, async () => {
      const { store, calls } = fakeStore();
      const lines: string[] = [];
      const asked: Request[] = [];
      const api = threadsApi({ viewer: async (req) => (asked.push(req), viewer), store, log: (l) => lines.push(l) });
      const peerKey = { "x-api-key": "spk_aaaaaaaa_" + "A".repeat(43) };
      const answers = [
        await api.list(get("")),
        await api.list(get("?view=badge")),
        await api.list(get("?view=activity&unanswered=1")),
        await api.list(get("", peerKey)),
        await api.thread(get("/7"), "7"),
        await api.thread(get("/7?from=0"), "7"),
        await api.thread(get("/7?q=hi"), "7"),
        await api.thread(get("/7?before=3"), "7"),
        await api.thread(get("/999"), "999"),
        await api.act(post("/7", { action: "revoke" }), "7"),
        await api.act(post("/7", { action: "resume" }), "7"),
        await api.act(post("/7", { action: "pause" }, peerKey), "7"),
        await api.act(post("/7", "not json"), "7"),
      ];
      for (const r of answers) {
        assert.equal(r.status, 403);
        assert.deepEqual(await r.json(), { error: "forbidden" });
        assert.equal(r.headers.get("cache-control"), "no-store");
      }
      // each asked who it was, with its own request
      assert.equal(asked.length, answers.length);
      assert.deepEqual(calls, []);
      assert.deepEqual(lines, []);
    });
  }

  for (const [who, viewer] of [
    ["an admin user", ADMIN],
    ["the shared login", SHARED],
  ] as const) {
    it(`lets ${who} read every route and pause, resume, revoke, named in the log`, async () => {
      const { store, calls } = fakeStore();
      const lines: string[] = [];
      const api = threadsApi({ viewer: async () => viewer, store, log: (l) => lines.push(l) });
      for (const r of [
        await api.list(get("")),
        await api.list(get("?view=badge")),
        await api.list(get("?view=activity")),
        await api.thread(get("/7"), "7"),
        await api.act(post("/7", { action: "pause" }), "7"),
        await api.act(post("/7", { action: "resume" }), "7"),
        await api.act(post("/7", { action: "revoke" }), "7"),
      ])
        assert.equal(r.status, 200);
      assert.ok(calls.includes("setPaused codex true") && calls.includes("setPaused codex false") && calls.includes("revokeKey codex"));
      assert.deepEqual(lines, [
        `[peers] codex: paused from the Agent to Agent page by ${viewer.name}`,
        `[peers] codex: resumed from the Agent to Agent page by ${viewer.name}`,
        `[peers] codex: revoked from the Agent to Agent page by ${viewer.name}`,
      ]);
    });
  }

  it("is never public: a session is needed past the proxy, a POST needs this origin, and it isn't the peers' API", () => {
    for (const p of ["/api/agent-to-agent", "/api/agent-to-agent/7", "/agent-to-agent"]) {
      assert.equal(isPublicPath(p, "GET"), false, p);
      assert.equal(isPublicPath(p, "POST"), false, p);
      assert.equal(skipsOriginCheck(p, "POST"), false, p);
      assert.equal(isPeerApi(p), false, p);
    }
  });

  it("is wired through the Chief of Staff's and Frontier's check: the routes, the page's refusal, the sidebar's item", () => {
    const src = path.join(import.meta.dirname, "..", "..");
    const read = (f: string) => readFileSync(path.join(src, f), "utf8");
    const list = read("app/api/agent-to-agent/route.ts");
    const one = read("app/api/agent-to-agent/[id]/route.ts");
    const exported = (s: string) => [...s.matchAll(/export const (\w+)\s*=/g)].map((m) => m[1]).filter((n) => n !== "dynamic");
    assert.deepEqual(exported(list), ["GET"]);
    assert.match(list, /export const GET = \(req: Request\) => agentToAgentRoutes\(\)\.list\(req\);/);
    assert.deepEqual(exported(one), ["GET", "POST"]);
    assert.match(one, /export const GET = [^\n]*agentToAgentRoutes\(\)\.thread\(req,/);
    assert.match(one, /export const POST = [^\n]*agentToAgentRoutes\(\)\.act\(req,/);
    // the routes: the chief's viewerOfRequest (the shared login, or a user whose role is admin), nothing else
    const app = read("lib/peers/threads-app.ts");
    assert.match(app, /import \{ viewerOfRequest \} from "@\/lib\/chief";/);
    assert.match(app, /viewer: viewerOfRequest,/);
    assert.doesNotMatch(app, /isAdminRequest|signedInAs/);
    // the page: the Frontier page's own check, and a member gets its one sentence, no data
    const page = read("app/agent-to-agent/page.tsx");
    const frontier = read("app/frontier/page.tsx");
    const check = /const me = await frontierViewer\(\);\s*if \(!me\?\.admin\) \{\s*return \(\s*<main/;
    assert.match(frontier, check);
    assert.match(page, check);
    assert.match(page, /is for the admins of this server/);
    assert.ok(page.indexOf("<AgentToAgent />") > page.indexOf("if (!me?.admin)"));
    assert.doesNotMatch(page, /isAdminRequest/);
    // the sidebar: the item only once its badge's count was answered (a member's 403 hides it)
    const badge = read("lib/use-peer-badge.ts");
    assert.match(badge, /useState\(false\)/);
    assert.match(badge, /res\.status === 401 \|\| res\.status === 403/);
    const nav = read("lib/use-nav-badges.ts");
    assert.match(nav, /href !== "\/agent-to-agent" \|\| peerAllowed/);
    assert.match(read("components/app-sidebar.tsx"), /navShown\(hiddenNav, i\.href\) && navAllowed\(i\.href\)/);
  });
});

describe("Agent to Agent: an admin's requests", () => {
  const admin = (over: Partial<ThreadsStore> = {}) => {
    const f = fakeStore(over);
    const lines: string[] = [];
    return { ...f, lines, api: threadsApi({ viewer: async () => ({ admin: true, name: "owner@example.com" }), store: f.store, log: (l) => lines.push(l) }) };
  };

  it("reads the agents, the badge's count, the timeline with its filters", async () => {
    const { api, calls } = admin();
    const list = await api.list(get(""));
    assert.equal(list.status, 200);
    assert.equal(((await list.json()) as { agents: AgentRow[] }).agents[0].name, "codex");
    assert.deepEqual(await (await api.list(get("?view=badge"))).json(), { ready: true, unanswered: 3 });
    assert.equal((await api.list(get("?view=activity&agent=7&unanswered=1&before=40"))).status, 200);
    assert.equal((await api.list(get("?view=activity&agent=x"))).status, 400);
    assert.equal((await api.list(get("?view=nope"))).status, 400);
    assert.deepEqual(calls, ["agents", "unansweredTotal", `activity {"keyId":7,"unanswered":true,"before":40}`]);
  });

  it("reads a thread: the latest page, an older one, a poll, a search; 404 for no such agent", async () => {
    const { api, calls } = admin();
    for (const u of ["", "?before=12", "?from=0", "?from=30", "?q=%20battle%20"]) assert.equal((await api.thread(get(`/7${u}`), "7")).status, 200, u);
    assert.deepEqual(calls.filter((c) => !c.startsWith("agentById")), ["threadPage 7 -", "threadPage 7 12", "threadSince 7 0", "threadSince 7 30", "searchThread 7 battle"]);
    assert.equal((await api.thread(get("/8"), "8")).status, 404);
    assert.equal((await api.thread(get("/x"), "x")).status, 404);
    assert.equal((await api.thread(get("/7?from=-1"), "7")).status, 400);
    assert.equal((await api.thread(get("/7?before=3&q=x"), "7")).status, 400);
    assert.equal((await api.thread(get(`/7?q=${"a".repeat(201)}`), "7")).status, 400);
  });

  it("pauses, resumes and revokes by name through store.ts, only for this very key, and says who in the log", async () => {
    const { api, calls, lines } = admin();
    const pause = await api.act(post("/7", { action: "pause" }), "7");
    assert.equal(pause.status, 200);
    assert.equal(((await pause.json()) as { agent: AgentRow }).agent.state, "paused");
    assert.equal((await api.act(post("/7", { action: "resume" }), "7")).status, 200);
    assert.equal((await api.act(post("/7", { action: "revoke" }), "7")).status, 200);
    assert.ok(calls.includes("setPaused codex true") && calls.includes("setPaused codex false") && calls.includes("revokeKey codex"));
    assert.deepEqual(lines, [
      "[peers] codex: paused from the Agent to Agent page by owner@example.com",
      "[peers] codex: resumed from the Agent to Agent page by owner@example.com",
      "[peers] codex: revoked from the Agent to Agent page by owner@example.com",
    ]);
    // revoked already: nothing more
    const again = await api.act(post("/7", { action: "pause" }), "7");
    assert.equal(again.status, 409);
    assert.equal((await api.act(post("/7", { action: "delete" }), "7")).status, 400);
    assert.equal((await api.act(post("/7", "{"), "7")).status, 400);
    assert.equal((await api.act(post("/9", { action: "pause" }), "9")).status, 404);
  });

  it("refuses a control when the name's live key is another one now (revoked and made again since)", async () => {
    const { api, calls } = admin({ liveKeyId: async () => 8 });
    const r = await api.act(post("/7", { action: "revoke" }), "7");
    assert.equal(r.status, 409);
    assert.ok(!calls.some((c) => c.startsWith("revokeKey") || c.startsWith("setPaused")));
  });

  it("says not ready before the migration: 503 for the page's reads, no badge for the sidebar", async () => {
    const notReady = async () => {
      throw new PeerNotReady();
    };
    const { api } = admin({ agents: notReady, unansweredTotal: notReady, agentById: notReady });
    const list = await api.list(get(""));
    assert.equal(list.status, 503);
    assert.equal(((await list.json()) as { ready: boolean }).ready, false);
    assert.deepEqual(await (await api.list(get("?view=badge"))).json(), { ready: false, unanswered: 0 });
    assert.equal((await api.thread(get("/7"), "7")).status, 503);
  });
});

describe("Agent to Agent: the queries' shapes", () => {
  const q = (s: string) => new URLSearchParams(s);
  it("takes one of before, from or q", () => {
    assert.deepEqual(parseThreadQuery(q("")), { kind: "page", before: undefined });
    assert.deepEqual(parseThreadQuery(q("before=5")), { kind: "page", before: 5 });
    assert.deepEqual(parseThreadQuery(q("from=0")), { kind: "since", from: 0 });
    assert.deepEqual(parseThreadQuery(q("q=  hi  ")), { kind: "search", q: "hi" });
    assert.deepEqual(parseThreadQuery(q("q=")), { kind: "page", before: undefined });
    for (const bad of ["before=0", "before=x", "from=x", "from=1&before=2", "q=a&from=1", "before=99999999999"]) assert.ok("error" in parseThreadQuery(q(bad)), bad);
  });
  it("takes the timeline's filters and the controls' one field", () => {
    assert.deepEqual(parseActivityQuery(q("agent=3&unanswered=1")), { keyId: 3, unanswered: true, before: undefined });
    assert.deepEqual(parseActivityQuery(q("")), { keyId: undefined, unanswered: false, before: undefined });
    assert.ok("error" in parseActivityQuery(q("before=-1")));
    assert.equal(parseAction({ action: "revoke" }), "revoke");
    for (const bad of [null, [], "pause", { action: "create" }, { action: ["pause"] }]) assert.equal(parseAction(bad), null);
  });
});
