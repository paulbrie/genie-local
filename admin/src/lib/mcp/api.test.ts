import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CHAT_LIMITS, threadView, type MessageVia } from "../chief/chat-core";
import { ChatError, type ChatMessage, type ThreadFacts, type Writer } from "../chief/chat-store";
import { RateLimiter } from "../portal/core";
import { mcpApi, type McpApiStore, type McpEnv } from "./api";
import { CLAUDE_CALLBACK, newClientId, s256, sha256Hex, type ConsentViewer, type TokenRow } from "./core";
import type { ChiefState, FactoryFacts } from "./spoken-core";
import type { AuditRow, AuthRequest, McpClient } from "./store";
import { awaitingOwner, shortTitle } from "./threads-core";
import type { ConnectorChat } from "./threads";
import { voiceTaskLine, type VoiceTask } from "./tools-core";
import { focusForSubject, VoiceFocusStore } from "./voice-focus";

// The connector's handlers on a store in memory and the real SDK: OAuth from /authorize to the token endpoint, the
// owner rule, rotation and reuse, the bearer check, the address allow-list, limits, and the tools in both eras; step
// 2's thread tools on a chat in memory shaped as chat-store.ts (the page's own path).

const ORIGIN = "https://box.example.com";
const RESOURCE = `${ORIGIN}/admin/api/mcp`;
const ISSUER = `${ORIGIN}/admin/api/oauth`;
const OWNER = "paul@example.com";
const CLAUDE_IP = "160.79.105.17";
const VERIFIER = "the-verifier-is-long-enough-to-pass-the-rfc-7636-rules-0123456789";

class Memory implements McpApiStore {
  now = Date.now();
  ownerEmail: string | null = OWNER;
  users = new Map<string, { enabled: boolean; admin: boolean }>([
    [OWNER, { enabled: true, admin: true }],
    ["ana@example.com", { enabled: true, admin: true }],
  ]);
  clients = new Map<string, McpClient>();
  requests = new Map<string, AuthRequest & { codeHash: string | null }>();
  tokens: TokenRow[] = [];
  audits: AuditRow[] = [];
  private nextId = 1;

  addClient(redirectUris = [CLAUDE_CALLBACK]): McpClient {
    const c: McpClient = { clientId: newClientId(), name: "Claude", redirectUris, revokedAt: null, createdAt: new Date(this.now), createdBy: "test" };
    this.clients.set(c.clientId, c);
    return c;
  }
  async owner() {
    return this.ownerEmail;
  }
  async client(id: string) {
    return this.clients.get(id) ?? null;
  }
  async createRequest(r: Parameters<McpApiStore["createRequest"]>[0]) {
    this.requests.set(r.id, { ...r, createdAt: new Date(this.now), expiresAt: new Date(this.now + 600_000), decision: null, decidedAt: null, decidedBy: null, codeExpiresAt: null, codeUsedAt: null, family: null, codeHash: null });
  }
  async request(id: string) {
    return this.requests.get(id) ?? null;
  }
  async decide(id: string, d: Parameters<McpApiStore["decide"]>[1]) {
    const r = this.requests.get(id);
    if (!r || r.decision || r.expiresAt.getTime() <= this.now) return null;
    Object.assign(r, { decision: d.decision, decidedAt: new Date(this.now), decidedBy: d.by });
    if (d.decision === "approved") Object.assign(r, { codeHash: d.codeHash, codeExpiresAt: new Date(this.now + 60_000), family: d.family });
    return r;
  }
  async redeemCode(hash: string) {
    const r = [...this.requests.values()].find((x) => x.codeHash === hash);
    if (!r) return { kind: "none" as const };
    if (r.codeUsedAt) return { kind: "used" as const, request: r };
    if (r.codeExpiresAt!.getTime() <= this.now) return { kind: "expired" as const, request: r };
    r.codeUsedAt = new Date(this.now);
    return { kind: "ok" as const, request: r };
  }
  async issue(t: Parameters<McpApiStore["issue"]>[0]) {
    const base = { family: t.family, userEmail: t.userEmail, clientId: t.clientId, resource: t.resource, scope: t.scope, createdAt: new Date(this.now), usedAt: null, revokedAt: null, lastUsedAt: null };
    const accessExpiresAt = new Date(this.now + 3600_000);
    const refreshExpiresAt = new Date(this.now + 60 * 86400_000);
    this.tokens.push({ ...base, id: this.nextId++, publicId: t.access.publicId, hash: t.access.hash, kind: "access", expiresAt: accessExpiresAt });
    this.tokens.push({ ...base, id: this.nextId++, publicId: t.refresh.publicId, hash: t.refresh.hash, kind: "refresh", expiresAt: refreshExpiresAt });
    return { accessExpiresAt, refreshExpiresAt };
  }
  async token(publicId: string) {
    const t = this.tokens.find((x) => x.publicId === publicId);
    return t ? { ...t } : null;
  }
  async useRefresh(id: number) {
    const t = this.tokens.find((x) => x.id === id);
    if (!t || t.usedAt || t.revokedAt) return false;
    t.usedAt = new Date(this.now);
    return true;
  }
  async revokeFamily(family: string) {
    let n = 0;
    for (const t of this.tokens)
      if (t.family === family && !t.revokedAt) {
        t.revokedAt = new Date(this.now);
        n++;
      }
    return n;
  }
  async touch() {}
  async userAccess(email: string) {
    return this.users.get(email) ?? null;
  }
  async audit(row: AuditRow) {
    this.audits.push(row);
  }
}

const FACTS: FactoryFacts = { chief: "running", threadsWorking: 2, threadsNeedYou: 1, decisionsWaiting: 1, staffActive: 3, ticketsInProgress: 4 };

const PROJECTS = [
  { slug: "portal", name: "Portail" },
  { slug: "armata", name: "Armata" },
];

/** The Chief of Staff's chat in memory, as chat-store.ts keeps it (a message per row, a thread with its facts). */
class ChatMemory implements ConnectorChat {
  isReady = true;
  chiefState: ChiefState = "running";
  users = new Map<string, { id: number; name: string; enabled: boolean; role: "admin" | "member" }>([[OWNER, { id: 3, name: "Paul", enabled: true, role: "admin" }]]);
  threads = new Map<number, ThreadFacts>();
  messages: (ChatMessage & { clientKey: string | null })[] = [];
  decisions = new Map<number, { number: number; title: string }[]>();
  files = new Map<number, { label: string; kind: string }[]>();
  tasks: { threadId: number; project: string; tokenId: number; family: string; at: Date }[] = [];
  projectList = [...PROJECTS, { slug: "armata-clone", name: "Armata clone" }];
  kicks = 0;
  private nextMessage = 100;
  private nextThread = 6;
  constructor(private readonly clock: () => number) {}

  addThread(t: Partial<ThreadFacts> = {}): ThreadFacts {
    const at = new Date(this.clock());
    const id = t.id ?? this.nextThread++;
    const f: ThreadFacts = {
      id,
      title: "Passerelle vocale",
      project: "portal",
      ticket: null,
      summary: "Le build est vert ; la page attend.",
      summaryAt: at,
      state: "working",
      stateAt: at,
      origin: "chief",
      fromMessageId: null,
      createdBySubject: null,
      createdByName: null,
      createdAt: at,
      changedAt: at,
      closedAt: null,
      closedHow: null,
      closedByName: null,
      openDecisions: 0,
      waitingDecisions: 0,
      answeredDecisions: 0,
      liveWorkers: 0,
      runningWorkers: 0,
      startedLive: null,
      unanswered: 0,
      messages: 0,
      lastOutcomeAt: null,
      lastOutcome: null,
      lastActivityAt: null,
      lastChangeAt: at,
      ...t,
    };
    this.threads.set(id, f);
    return f;
  }
  say(threadId: number | null, author: "chief" | "user" | "system", body: string, by: Partial<ChatMessage & { clientKey: string | null }> = {}): ChatMessage {
    const m = {
      id: this.nextMessage++,
      threadId,
      author,
      kind: author === "system" ? ("event" as const) : ("text" as const),
      body,
      bySubject: null,
      byUserId: null,
      byName: null,
      byAdmin: null,
      refThreadId: null,
      refMessageId: null,
      toldAt: null,
      readAt: null,
      answeredAt: null,
      answeredBy: null,
      createdAt: new Date(this.clock()),
      via: null,
      clientKey: null,
      ...by,
    };
    this.messages.push(m);
    return m;
  }
  async ready() {
    return this.isReady;
  }
  async user(email: string) {
    return this.users.get(email) ?? null;
  }
  async thread(id: number) {
    const t = this.threads.get(id);
    return t ? { ...t } : null;
  }
  async stream(threadId: number | null, limit: number) {
    const all = this.messages.filter((m) => m.threadId === threadId);
    return { messages: all.slice(-limit), hasMore: all.length > limit };
  }
  async attachments(ids: number[]) {
    return new Map(ids.filter((id) => this.files.has(id)).map((id) => [id, this.files.get(id)!] as const));
  }
  async waitingDecisions(threadId: number) {
    return this.decisions.get(threadId) ?? [];
  }
  async lastWords(threadId: number | null, subject: string) {
    const s = this.messages.filter((m) => m.threadId === threadId);
    const o = s.filter((m) => m.author === "user" && m.bySubject === subject).at(-1);
    const c = s.filter((m) => m.author === "chief" && m.kind === "text").at(-1);
    return { ownerLast: o ? { id: o.id, at: o.createdAt } : null, chiefLast: c ? { id: c.id, body: c.body } : null };
  }
  async sentRecently(subject: string) {
    return this.messages.filter((m) => m.author === "user" && m.bySubject === subject && m.createdAt.getTime() > this.clock() - CHAT_LIMITS.windowMs).length;
  }
  async byClientKeys(subject: string, keys: string[]) {
    return this.messages.find((m) => m.bySubject === subject && m.clientKey !== null && keys.includes(m.clientKey)) ?? null;
  }
  async post(input: { threadId: number | null; body: string; clientKey: string | null; via: MessageVia }, w: Writer) {
    if (input.threadId !== null && !this.threads.has(input.threadId)) throw new ChatError(`There's no thread T-${input.threadId}.`, 404);
    const first = input.clientKey ? this.messages.find((m) => m.bySubject === w.subject && m.clientKey === input.clientKey) : undefined;
    if (first) return { message: first, repeated: true, reopened: false };
    const message = this.say(input.threadId, "user", input.body, { bySubject: w.subject, byUserId: w.userId, byName: w.name, byAdmin: w.admin, via: input.via, clientKey: input.clientKey });
    const t = input.threadId === null ? undefined : this.threads.get(input.threadId);
    const reopened = !!t?.closedAt;
    if (t) Object.assign(t, { closedAt: null, closedHow: null, closedByName: null, lastChangeAt: message.createdAt });
    return { message, repeated: false, reopened };
  }
  async openTask(input: { title: string; project: string; body: string; clientKey: string | null; via: MessageVia; tokenId: number; family: string }, w: Writer) {
    const first = input.clientKey ? this.messages.find((m) => m.bySubject === w.subject && m.clientKey === input.clientKey) : undefined;
    if (first) return { thread: (await this.thread(first.threadId!))!, repeated: true };
    const t = this.addThread({ title: input.title, project: input.project, origin: "user", createdBySubject: w.subject, createdByName: w.name, summary: null });
    this.say(t.id, "user", input.body, { bySubject: w.subject, byUserId: w.userId, byName: w.name, byAdmin: w.admin, via: input.via, clientKey: input.clientKey });
    this.tasks.unshift({ threadId: t.id, project: input.project, tokenId: input.tokenId, family: input.family, at: new Date(this.clock()) });
    return { thread: t, repeated: false };
  }
  async projects() {
    return this.projectList;
  }
  async chief() {
    return this.chiefState;
  }
  posted() {
    this.kicks++;
  }
  /** what get_factory_status and list_recent_tasks read, as index.ts computes it */
  async awaiting(f: ThreadFacts, owner: string) {
    const w = await this.lastWords(f.id, `user:${owner}`);
    return awaitingOwner({ closed: !!f.closedAt, waitingDecisions: f.waitingDecisions, state: f.state, stateAt: f.stateAt, ...w });
  }
}

function setup(over: { env?: McpEnv; viewer?: ConsentViewer | null; failProjects?: boolean; noChat?: boolean } = {}) {
  const store = new Memory();
  const client = store.addClient();
  const logs: string[] = [];
  let viewer: ConsentViewer | null = over.viewer === undefined ? { subject: `user:${OWNER}`, admin: true } : over.viewer;
  const chat = new ChatMemory(() => store.now);
  // (the owner's voice focus, on the test's clock: what the Chief of Staff page reads)
  const voice = new VoiceFocusStore(() => store.now);
  const api = mcpApi({
    store,
    reads: {
      projects: async () => {
        if (over.failProjects) throw new Error("db down");
        return PROJECTS;
      },
      factory: async (owner) => {
        if (!owner || !chat.threads.size) return FACTS;
        const open = [...chat.threads.values()].filter((t) => !t.closedAt);
        const threads = await Promise.all(
          open.map(async (t) => ({ id: `T-${t.id}`, shortTitle: shortTitle(t.title), state: threadView(t) as "working" | "needs_you" | "done", project: t.project, awaitingOwner: await chat.awaiting(t, owner) })),
        );
        return { ...FACTS, threads: threads.sort((a, b) => Number(b.awaitingOwner) - Number(a.awaitingOwner)) };
      },
      voiceTasks: async (waitingOnly, owner) => {
        const list: VoiceTask[] = [];
        for (const k of chat.tasks) {
          const f = chat.threads.get(k.threadId)!;
          const awaiting = owner ? await chat.awaiting(f, owner) : false;
          const state = threadView(f);
          list.push({ ref: `T-${f.id}`, project: f.project, state, spoken: voiceTaskLine({ ref: `T-${f.id}`, title: f.title, state, awaitingOwner: awaiting }), title: f.title, shortTitle: shortTitle(f.title), awaitingOwner: awaiting, createdAt: k.at.toISOString() });
        }
        return (waitingOnly ? list.filter((t) => t.awaitingOwner) : list).slice(0, 5);
      },
    },
    ...(over.noChat ? {} : { chat }),
    voice,
    limiters: { calls: new RateLimiter(), badBearer: new RateLimiter(), token: new RateLimiter(), authorize: new RateLimiter() },
    basePath: "/admin",
    env: over.env ?? { MCP_ON_DEV: "1", MCP_PUBLIC_ORIGIN: ORIGIN },
    who: async () => viewer,
    now: () => new Date(store.now),
    log: (l) => logs.push(l),
  });
  return { api, store, client, logs, chat, voice, setViewer: (v: ConsentViewer | null) => (viewer = v) };
}

type Setup = ReturnType<typeof setup>;

const authorizeUrl = (clientId: string, over: Record<string, string | null> = {}) => {
  const p = new URLSearchParams();
  const all: Record<string, string | null> = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: CLAUDE_CALLBACK,
    code_challenge: s256(VERIFIER),
    code_challenge_method: "S256",
    state: "st-1",
    scope: "factory offline_access",
    resource: RESOURCE,
    ...over,
  };
  for (const [k, v] of Object.entries(all)) if (v !== null) p.set(k, v);
  return `${ISSUER}/authorize?${p}`;
};

const browser = (url: string, init: RequestInit = {}) => new Request(url, { ...init, headers: { "x-real-ip": "203.0.113.7", ...(init.headers as Record<string, string>) } });

const fromClaude = (url: string, init: RequestInit = {}, ip = CLAUDE_IP) => new Request(url, { ...init, headers: { "x-real-ip": ip, ...(init.headers as Record<string, string>) } });

/** /authorize → the consent page's id. */
async function startAuthorize(s: Setup, over: Record<string, string | null> = {}) {
  const res = await s.api.authorize(browser(authorizeUrl(s.client.clientId, over)));
  assert.equal(res.status, 303, await res.clone().text());
  const loc = res.headers.get("location")!;
  assert.match(loc, /^\/admin\/oauth\/consent\/ar_[A-Za-z0-9_-]{32}$/);
  return loc.split("/").pop()!;
}

async function consent(s: Setup, id: string, decision = "approve") {
  return s.api.consent(browser(`${ORIGIN}/admin/api/oauth/consent/${id}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `decision=${decision}` }), id);
}

/** Approve and come back with the code. */
async function getCode(s: Setup, scope?: string) {
  const id = await startAuthorize(s, scope ? { scope } : {});
  const res = await consent(s, id);
  assert.equal(res.status, 303);
  const back = new URL(res.headers.get("location")!);
  assert.equal(`${back.origin}${back.pathname}`, CLAUDE_CALLBACK);
  assert.equal(back.searchParams.get("state"), "st-1");
  assert.equal(back.searchParams.get("iss"), ISSUER);
  return back.searchParams.get("code")!;
}

const tokenRequest = (form: Record<string, string>, ip = CLAUDE_IP) =>
  fromClaude(`${ISSUER}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() }, ip);

async function exchange(s: Setup, code: string, over: Record<string, string> = {}) {
  return s.api.token(tokenRequest({ grant_type: "authorization_code", code, redirect_uri: CLAUDE_CALLBACK, client_id: s.client.clientId, code_verifier: VERIFIER, resource: RESOURCE, ...over }));
}

/** Connected as step 1's clients asked (reading only), or with the scope given. */
async function connect(s: Setup, scope?: string) {
  const res = await exchange(s, await getCode(s, scope));
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json()) as { access_token: string; refresh_token: string; expires_in: number; token_type: string; scope: string };
}

const refresh = (s: Setup, rt: string, over: Record<string, string> = {}) => s.api.token(tokenRequest({ grant_type: "refresh_token", refresh_token: rt, client_id: s.client.clientId, ...over }));

const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} };

function mcpCall(token: string | null, body: unknown, headers: Record<string, string> = {}, ip = CLAUDE_IP) {
  return fromClaude(
    RESOURCE,
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
    ip,
  );
}

const modernCall = (token: string, name: string, args: Record<string, unknown> = {}, id: number | string = 7) =>
  mcpCall(token, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, _meta: META } }, { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": name });

/** A tool's answer: its structured content and whether it's an error. */
async function tool(s: Setup, token: string, name: string, args: Record<string, unknown> = {}, id: number | string = 7) {
  const res = await s.api.mcp(modernCall(token, name, args, id));
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json();
  assert.ok(body.result, JSON.stringify(body));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the details' shapes are the tools' own, checked field by field below
  return { out: body.result.structuredContent as { spoken: string; details?: Record<string, any>; needs_input?: { question: string; choices: string[] } }, isError: body.result.isError === true };
}

const WRITE = "factory factory:write offline_access";

describe("metadata", () => {
  it("the resource's and the authorization server's, at the public address under /admin", async () => {
    const s = setup();
    const prm = await (await s.api.resourceMetadata(new Request(`${RESOURCE}/resource-metadata`))).json();
    assert.deepEqual(prm.authorization_servers, [ISSUER]);
    assert.equal(prm.resource, RESOURCE);
    const as = await (await s.api.authServerMetadata(new Request(`${ISSUER}/.well-known/oauth-authorization-server`), false)).json();
    assert.equal(as.issuer, ISSUER);
    assert.equal(as.token_endpoint, `${ISSUER}/token`);
    const oidc = await (await s.api.authServerMetadata(new Request(`${ISSUER}/.well-known/openid-configuration`), true)).json();
    assert.equal(oidc.jwks_uri, `${ISSUER}/jwks`);
    assert.deepEqual(await (await s.api.jwks()).json(), { keys: [] });
  });

  it("off (development without MCP_ON_DEV, or MCP=off): every route is a 404", async () => {
    for (const env of [{ MCP_PUBLIC_ORIGIN: ORIGIN }, { NODE_ENV: "production", MCP: "off", MCP_PUBLIC_ORIGIN: ORIGIN }]) {
      const s = setup({ env });
      assert.equal((await s.api.resourceMetadata(new Request(RESOURCE))).status, 404);
      assert.equal((await s.api.authorize(browser(authorizeUrl(s.client.clientId)))).status, 404);
      assert.equal((await s.api.mcp(mcpCall(null, {}))).status, 404);
      assert.equal((await s.api.token(tokenRequest({}))).status, 404);
    }
  });
});

describe("authorize and consent", () => {
  it("an unknown client or a redirect not allowed is shown here, never redirected", async () => {
    const s = setup();
    for (const url of [authorizeUrl(newClientId()), authorizeUrl(s.client.clientId, { redirect_uri: "https://evil.example/cb" })]) {
      const res = await s.api.authorize(browser(url));
      assert.equal(res.status, 400);
      assert.equal(res.headers.get("location"), null);
      assert.match(res.headers.get("content-type")!, /text\/html/);
    }
  });

  it("loopback redirects only on a test instance (MCP_ON_DEV=1)", async () => {
    const s = setup();
    const res = await s.api.authorize(browser(authorizeUrl(s.client.clientId, { redirect_uri: "http://127.0.0.1:6274/oauth/callback" })));
    assert.equal(res.status, 303);
    const prod = setup({ env: { NODE_ENV: "production", MCP_PUBLIC_ORIGIN: ORIGIN } });
    const refused = await prod.api.authorize(browser(authorizeUrl(prod.client.clientId, { redirect_uri: "http://127.0.0.1:6274/oauth/callback" })));
    assert.equal(refused.status, 400);
    assert.equal(refused.headers.get("location"), null);
  });

  it("no PKCE, plain, or another resource: back to Claude with the error, the state and iss", async () => {
    const s = setup();
    for (const [over, error] of [
      [{ code_challenge: null }, "invalid_request"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ resource: "https://other.example.com/admin/api/mcp" }, "invalid_target"],
    ] as const) {
      const res = await s.api.authorize(browser(authorizeUrl(s.client.clientId, over)));
      assert.equal(res.status, 302);
      const back = new URL(res.headers.get("location")!);
      assert.equal(back.searchParams.get("error"), error);
      assert.equal(back.searchParams.get("state"), "st-1");
      assert.equal(back.searchParams.get("iss"), ISSUER);
    }
  });

  it("the owner sees the client and where it goes back; anyone else is told why", async () => {
    const s = setup();
    const id = await startAuthorize(s);
    const view = await s.api.consentView(id, { subject: `user:${OWNER}`, admin: true });
    assert.equal(view.state, "ask");
    assert.ok(view.state === "ask" && view.redirectHost === "claude.ai" && view.action === `/admin/api/oauth/consent/${id}` && view.refresh);
    for (const [v, rx] of [
      [{ subject: "admin", admin: true }, /shared password/],
      [{ subject: "user:ana@example.com", admin: true }, /ana@example.com/],
      [null, /signed in/],
    ] as const) {
      const r = await s.api.consentView(id, v);
      assert.equal(r.state, "refused");
      assert.ok(r.state === "refused" && rx.test(r.words));
    }
    s.store.ownerEmail = null;
    const none = await s.api.consentView(id, { subject: `user:${OWNER}`, admin: true });
    assert.ok(none.state === "refused" && /owner set/.test(none.words));
    assert.equal((await s.api.consentView("ar_nope", { subject: `user:${OWNER}`, admin: true })).state, "gone");
  });

  it("the consent's POST checks the owner again: the shared login, another admin, a disabled owner get 403 and no code", async () => {
    const s = setup();
    const id = await startAuthorize(s);
    for (const v of [{ subject: "admin", admin: true }, { subject: "user:ana@example.com", admin: true }, null]) {
      s.setViewer(v);
      const res = await consent(s, id);
      assert.equal(res.status, 403);
      assert.equal(s.store.requests.get(id)!.decision, null);
    }
    s.setViewer({ subject: `user:${OWNER}`, admin: true });
    s.store.users.set(OWNER, { enabled: false, admin: true });
    assert.equal((await consent(s, id)).status, 403);
    s.store.users.set(OWNER, { enabled: true, admin: true });
    assert.equal((await consent(s, id)).status, 303);
  });

  it("deny: back to Claude with access_denied; a request answered once; an expired one is gone", async () => {
    const s = setup();
    const id = await startAuthorize(s);
    const res = await consent(s, id, "deny");
    const back = new URL(res.headers.get("location")!);
    assert.equal(back.searchParams.get("error"), "access_denied");
    assert.equal(back.searchParams.get("code"), null);
    // again: back to the consent page, which says it's gone
    const again = await consent(s, id);
    assert.equal(again.headers.get("location"), `/admin/oauth/consent/${id}`);
    const id2 = await startAuthorize(s);
    s.store.now += 601_000;
    assert.equal((await s.api.consentView(id2, { subject: `user:${OWNER}`, admin: true })).state, "gone");
    assert.equal((await consent(s, id2)).headers.get("location"), `/admin/oauth/consent/${id2}`);
  });
});

describe("the token endpoint", () => {
  it("a code for tokens: Bearer, an hour, a refresh token, no-store; only hashes kept", async () => {
    const s = setup();
    const t = await connect(s);
    assert.equal(t.token_type, "Bearer");
    assert.equal(t.expires_in, 3600);
    assert.equal(t.scope, "factory offline_access");
    assert.match(t.access_token, /^mcp_at_/);
    assert.match(t.refresh_token, /^mcp_rt_/);
    assert.ok(s.store.tokens.every((r) => r.hash.length === 64 && !JSON.stringify(r).includes(t.access_token) && !JSON.stringify(r).includes(t.refresh_token)));
    assert.equal(s.store.tokens[0].userEmail, OWNER);
    assert.equal(s.store.tokens[0].resource, RESOURCE);
  });

  it("a code is used once: again, invalid_grant and the tokens it gave revoked", async () => {
    const s = setup();
    const code = await getCode(s);
    const first = await exchange(s, code);
    assert.equal(first.status, 200);
    const again = await exchange(s, code);
    assert.equal(again.status, 400);
    assert.equal((await again.json()).error, "invalid_grant");
    assert.ok(s.store.tokens.every((t) => t.revokedAt));
  });

  it("a code expires after 60 s", async () => {
    const s = setup();
    const code = await getCode(s);
    s.store.now += 61_000;
    const res = await exchange(s, code);
    assert.equal((await res.json()).error, "invalid_grant");
  });

  it("PKCE, the redirect and the client must match; the resource must be ours", async () => {
    const cases: [Record<string, string>, string][] = [
      [{ code_verifier: `${VERIFIER}x` }, "invalid_grant"],
      [{ redirect_uri: `${CLAUDE_CALLBACK}/` }, "invalid_grant"],
      [{ resource: "https://other.example.com/admin/api/mcp" }, "invalid_target"],
    ];
    for (const [over, error] of cases) {
      const s = setup();
      const res = await exchange(s, await getCode(s), over);
      assert.equal((await res.json()).error, error, JSON.stringify(over));
    }
    const s = setup();
    const other = s.store.addClient();
    const res = await exchange(s, await getCode(s), { client_id: other.clientId });
    assert.equal((await res.json()).error, "invalid_grant");
    const unknown = await exchange(s, await getCode(s), { client_id: newClientId() });
    assert.equal(unknown.status, 401);
    assert.equal((await unknown.json()).error, "invalid_client");
  });

  it("form-encoded only, from Anthropic's addresses only (the address said in the refusal and the log)", async () => {
    const s = setup();
    const json = await s.api.token(fromClaude(`${ISSUER}/token`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
    assert.equal(json.status, 400);
    const res = await s.api.token(tokenRequest({ grant_type: "refresh_token" }, "203.0.113.9"));
    assert.equal(res.status, 403);
    assert.match((await res.json()).error_description, /203\.0\.113\.9/);
    assert.ok(s.logs.some((l) => /refused: from 203\.0\.113\.9/.test(l)));
    const none = await s.api.token(new Request(`${ISSUER}/token`, { method: "POST" }));
    assert.equal(none.status, 403);
  });

  it("refresh rotates: a new pair, the old refresh token spent", async () => {
    const s = setup();
    const t = await connect(s);
    const res = await refresh(s, t.refresh_token);
    assert.equal(res.status, 200);
    const t2 = await res.json();
    assert.notEqual(t2.refresh_token, t.refresh_token);
    assert.notEqual(t2.access_token, t.access_token);
    // the new pair works
    assert.equal((await s.api.mcp(modernCall(t2.access_token, "list_projects"))).status, 200);
    assert.equal((await refresh(s, t2.refresh_token)).status, 200);
  });

  it("a used refresh token presented again revokes its whole family (the new tokens too)", async () => {
    const s = setup();
    const t = await connect(s);
    const t2 = await (await refresh(s, t.refresh_token)).json();
    const reuse = await refresh(s, t.refresh_token);
    assert.equal(reuse.status, 400);
    assert.equal((await reuse.json()).error, "invalid_grant");
    assert.ok(s.store.tokens.every((r) => r.revokedAt));
    assert.ok(s.logs.some((l) => /used refresh token came back/.test(l)));
    assert.equal((await s.api.mcp(modernCall(t2.access_token, "list_projects"))).status, 401);
    assert.equal((await refresh(s, t2.refresh_token)).status, 400);
  });

  it("refresh: an access token, another client, a wrong secret part, an expired one, a resource not ours: refused", async () => {
    const s = setup();
    const t = await connect(s);
    assert.equal((await (await refresh(s, t.access_token)).json()).error, "invalid_grant");
    assert.equal((await (await refresh(s, `${t.refresh_token.slice(0, -2)}AA`)).json()).error, "invalid_grant");
    assert.equal((await (await refresh(s, t.refresh_token, { resource: "https://other.example.com/x" })).json()).error, "invalid_target");
    const other = s.store.addClient();
    assert.equal((await (await refresh(s, t.refresh_token, { client_id: other.clientId })).json()).error, "invalid_grant");
    s.store.now += 61 * 86400_000;
    assert.equal((await (await refresh(s, t.refresh_token)).json()).error, "invalid_grant");
  });

  it("the owner changed or disabled: no refresh", async () => {
    const s = setup();
    const t = await connect(s);
    s.store.ownerEmail = "ana@example.com";
    assert.equal((await refresh(s, t.refresh_token)).status, 400);
  });

  it("20 token calls a minute per address", async () => {
    const s = setup();
    for (let i = 0; i < 20; i++) await refresh(s, "mcp_rt_x");
    const res = await refresh(s, "mcp_rt_x");
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get("retry-after")) >= 1);
  });
});

describe("the MCP endpoint", () => {
  it("no token: 401 with the resource metadata's address and the scope", async () => {
    const s = setup();
    const res = await s.api.mcp(mcpCall(null, { jsonrpc: "2.0", id: 1, method: "tools/list" }));
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("www-authenticate"), `Bearer resource_metadata="${RESOURCE}/resource-metadata", scope="factory factory:write"`);
  });

  it("a bad, expired, revoked token, or one of another resource: 401 invalid_token", async () => {
    const s = setup();
    const t = await connect(s);
    const bad = await s.api.mcp(modernCall(`${t.access_token.slice(0, -2)}AA`, "list_projects"));
    assert.equal(bad.status, 401);
    assert.match(bad.headers.get("www-authenticate")!, /error="invalid_token"/);
    // another resource: a token bound to /admin-dev's endpoint
    s.store.tokens[0].resource = `${ORIGIN}/admin-dev/api/mcp`;
    assert.equal((await s.api.mcp(modernCall(t.access_token, "list_projects"))).status, 401);
    s.store.tokens[0].resource = RESOURCE;
    assert.equal((await s.api.mcp(modernCall(t.access_token, "list_projects"))).status, 200);
    // the refresh token is no access token
    assert.equal((await s.api.mcp(modernCall(t.refresh_token, "list_projects"))).status, 401);
    s.store.now += 3601_000;
    assert.equal((await s.api.mcp(modernCall(t.access_token, "list_projects"))).status, 401);
  });

  it("the owner no longer the owner, disabled, or the client revoked: 401", async () => {
    const s = setup();
    const t = await connect(s);
    s.store.users.set(OWNER, { enabled: true, admin: false });
    assert.equal((await s.api.mcp(modernCall(t.access_token, "list_projects"))).status, 401);
    s.store.users.set(OWNER, { enabled: true, admin: true });
    s.store.clients.get(s.client.clientId)!.revokedAt = new Date();
    assert.equal((await s.api.mcp(modernCall(t.access_token, "list_projects"))).status, 401);
  });

  it("only from the allowed addresses: elsewhere 403 saying the address, logged", async () => {
    const s = setup();
    const t = await connect(s);
    const res = await s.api.mcp(mcpCall(t.access_token, {}, {}, "198.51.100.4"));
    assert.equal(res.status, 403);
    assert.match(await res.text(), /198\.51\.100\.4/);
    assert.ok(s.logs.some((l) => /\[mcp\] refused: from 198\.51\.100\.4/.test(l)));
    const set = setup({ env: { MCP_ON_DEV: "1", MCP_PUBLIC_ORIGIN: ORIGIN, MCP_ALLOWED_FROM: "127.0.0.1" } });
    assert.equal((await set.api.mcp(mcpCall(null, {}, {}, CLAUDE_IP))).status, 403);
    assert.equal((await set.api.mcp(mcpCall(null, {}, {}, "127.0.0.1"))).status, 401);
  });

  it("10 refused tokens from one address in 15 minutes, then 429; no token isn't counted", async () => {
    const s = setup();
    for (let i = 0; i < 12; i++) assert.equal((await s.api.mcp(mcpCall(null, {}))).status, 401);
    for (let i = 0; i < 10; i++) assert.equal((await s.api.mcp(mcpCall("mcp_at_aaaaaaaaaaaa_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", {}))).status, 401);
    assert.equal((await s.api.mcp(mcpCall("mcp_at_aaaaaaaaaaaa_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", {}))).status, 429);
  });

  it("the 2026-07-28 revision: the seven tools listed, the reads read-only, with their output schemas", async () => {
    const s = setup();
    const t = await connect(s);
    const res = await s.api.mcp(mcpCall(t.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: META } }, { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" }));
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type")!, /application\/json/);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.json();
    const tools = body.result.tools as { name: string; annotations: Record<string, boolean>; outputSchema: { properties: Record<string, unknown> }; inputSchema: unknown }[];
    assert.deepEqual(tools.map((x) => x.name).sort(), ["create_task", "get_factory_status", "list_projects", "list_recent_tasks", "read_thread", "reply_thread", "show_thread"]);
    for (const x of tools) {
      assert.equal(x.annotations.readOnlyHint, !["reply_thread", "create_task"].includes(x.name), x.name);
      assert.equal(x.annotations.destructiveHint, false);
      assert.equal(x.annotations.openWorldHint, false);
      assert.ok(x.outputSchema.properties.spoken);
      assert.equal((x.inputSchema as { additionalProperties?: boolean }).additionalProperties, false);
    }
  });

  it("the tools answer {spoken, details} as structured content and a JSON text block; each call audited", async () => {
    const s = setup();
    const t = await connect(s);
    const res = await s.api.mcp(modernCall(t.access_token, "list_projects"));
    const body = await res.json();
    assert.equal(body.result.structuredContent.spoken, "Il y a 2 projets : Portail et Armata.");
    assert.deepEqual(JSON.parse(body.result.content[0].text), body.result.structuredContent);
    const f = await (await s.api.mcp(modernCall(t.access_token, "get_factory_status"))).json();
    assert.match(f.result.structuredContent.spoken, /^Le Chief of Staff tourne/);
    assert.equal(f.result.structuredContent.details.link, `${ORIGIN}/admin/chief`);
    const r = await (await s.api.mcp(modernCall(t.access_token, "list_recent_tasks", { waiting_only: true }))).json();
    assert.equal(r.result.structuredContent.spoken, "Aucune tâche lancée à la voix n'attend ta réponse.");
    assert.deepEqual(
      s.store.audits.map((a) => [a.tool, a.outcome, a.arguments, a.clientId, a.address]),
      [
        ["list_projects", "ok", "{}", s.client.clientId, CLAUDE_IP],
        ["get_factory_status", "ok", "{}", s.client.clientId, CLAUDE_IP],
        ["list_recent_tasks", "ok", '{"waiting_only":true}', s.client.clientId, CLAUDE_IP],
      ],
    );
    assert.ok(s.store.audits.every((a) => a.spoken && a.tokenId && typeof a.ms === "number"));
  });

  it("a read that fails: a spoken sentence, isError, audited as error, no trace", async () => {
    const s = setup({ failProjects: true });
    const t = await connect(s);
    const body = await (await s.api.mcp(modernCall(t.access_token, "list_projects"))).json();
    assert.equal(body.result.isError, true);
    assert.doesNotMatch(JSON.stringify(body), /db down/);
    assert.equal(s.store.audits[0].outcome, "error");
  });

  it("the 2025 era: initialize, then tools/list and tools/call, stateless, JSON, no session", async () => {
    const s = setup();
    const t = await connect(s);
    const init = await s.api.mcp(mcpCall(t.access_token, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "old", version: "1" } } }));
    assert.equal(init.status, 200);
    assert.match(init.headers.get("content-type")!, /application\/json/);
    assert.equal(init.headers.get("mcp-session-id"), null);
    const ib = await init.json();
    assert.equal(ib.result.serverInfo.name, "spiridush-factory");
    assert.ok(ib.result.capabilities.tools);
    const note = await s.api.mcp(mcpCall(t.access_token, { jsonrpc: "2.0", method: "notifications/initialized" }, { "mcp-protocol-version": "2025-06-18" }));
    assert.equal(note.status, 202);
    for (const version of ["2025-06-18", "2025-11-25"]) {
      const call = await s.api.mcp(mcpCall(t.access_token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_factory_status", arguments: {} } }, { "mcp-protocol-version": version }));
      assert.equal(call.status, 200);
      assert.match((await call.json()).result.structuredContent.spoken, /fils en cours/);
    }
  });

  it("refused before the SDK: a batch, not JSON, too large, another content type; GET and DELETE 405", async () => {
    const s = setup();
    const t = await connect(s);
    assert.equal((await s.api.mcp(mcpCall(t.access_token, [{ jsonrpc: "2.0", id: 1, method: "tools/list" }]))).status, 400);
    assert.equal((await s.api.mcp(mcpCall(t.access_token, "{nope"))).status, 400);
    assert.equal((await s.api.mcp(mcpCall(t.access_token, JSON.stringify({ x: "a".repeat(70 * 1024) })))).status, 413);
    assert.equal((await s.api.mcp(mcpCall(t.access_token, "{}", { "content-type": "text/plain" }))).status, 415);
    const get = await s.api.methodNotAllowed();
    assert.equal(get.status, 405);
    assert.equal(get.headers.get("allow"), "POST");
  });

  it("every method but POST is 405 without the database, the reads or the session (route.ts sends them all here)", async () => {
    const touched: string[] = [];
    const trap = <T extends object>(name: string) =>
      new Proxy({} as T, {
        get: (_t, key) => {
          touched.push(`${name}.${String(key)}`);
          throw new Error(`${name} touched`);
        },
      });
    const deps = (env: McpEnv) =>
      mcpApi({
        store: trap<McpApiStore>("store"),
        reads: trap<Parameters<typeof mcpApi>[0]["reads"]>("reads"),
        limiters: { calls: new RateLimiter(), badBearer: new RateLimiter(), token: new RateLimiter(), authorize: new RateLimiter() },
        basePath: "/admin",
        env,
        who: async () => {
          touched.push("who");
          throw new Error("who touched");
        },
      });
    const res = await deps({ MCP_ON_DEV: "1", MCP_PUBLIC_ORIGIN: ORIGIN }).methodNotAllowed();
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "POST");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal((await res.json()).error.code, -32000);
    assert.equal((await deps({}).methodNotAllowed()).status, 404, "off: as if it weren't there");
    assert.deepEqual(touched, []);
  });

  it("an unknown tool and a wrong protocol version are the SDK's errors", async () => {
    const s = setup();
    const t = await connect(s);
    const unknown = await (await s.api.mcp(modernCall(t.access_token, "run_shell"))).json();
    assert.ok(unknown.error || unknown.result?.isError);
    const v = await s.api.mcp(mcpCall(t.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { ...META, "io.modelcontextprotocol/protocolVersion": "2099-01-01" } } }, { "mcp-protocol-version": "2099-01-01", "mcp-method": "tools/list" }));
    assert.equal(v.status, 400);
  });

  it("60 calls a minute per token, then 429 (audited as limited)", async () => {
    const s = setup();
    const t = await connect(s);
    for (let i = 0; i < 60; i++) assert.equal((await s.api.mcp(modernCall(t.access_token, "list_projects"))).status, 200);
    const res = await s.api.mcp(modernCall(t.access_token, "list_projects"));
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get("retry-after")) >= 1);
    assert.equal(s.store.audits.at(-1)!.outcome, "limited");
  });

  it("the audit never keeps a token", async () => {
    const s = setup();
    const t = await connect(s);
    await s.api.mcp(modernCall(t.access_token, "list_recent_tasks", { waiting_only: false }));
    assert.ok(!JSON.stringify(s.store.audits).includes(t.access_token));
    assert.ok(!s.logs.join("\n").includes(t.access_token) && !s.logs.join("\n").includes(t.refresh_token));
  });
});

describe("step 2: the threads", () => {
  /** A thread where the chief asked the owner something, as in the owner's test case. */
  function waitingThread(s: Setup) {
    const t = s.chat.addThread({ title: "Passerelle vocale : brancher le connecteur sur la production", state: "needs_you" });
    s.chat.say(t.id, "system", "Paul opened this thread.");
    s.chat.say(t.id, "user", "Branche la passerelle vocale, s'il te plaît.", { bySubject: `user:${OWNER}`, byUserId: 3, byName: "Paul", byAdmin: true });
    s.chat.say(t.id, "user", "Je peux tester demain.", { bySubject: "user:ioana@example.com", byUserId: 4, byName: "Ioana", byAdmin: false });
    const q = s.chat.say(t.id, "chief", "Le build est vert. Je **déploie** la version 2 ce soir, d'accord ?");
    s.chat.files.set(q.id, [{ label: "capture.png", kind: "image" }]);
    s.store.now += 5 * 60_000;
    return t;
  }

  it("get_factory_status, additive: each open thread's id, short title, state, project and awaitingOwner; spoken names those waiting", async () => {
    const s = setup();
    const t = await connect(s);
    const before = (await tool(s, t.access_token, "get_factory_status")).out;
    const th = waitingThread(s);
    s.chat.addThread({ title: "Export CSV des factures", state: "working" });
    const { out } = await tool(s, t.access_token, "get_factory_status");
    for (const k of ["chief", "threads", "decisionsWaiting", "ticketsInProgress", "staffActive", "link"]) assert.deepEqual(out.details![k], before.details![k], k);
    assert.deepEqual(out.details!.openThreads[0], { id: `T-${th.id}`, shortTitle: "Passerelle vocale : brancher le…", state: "needs_you", project: "portal", awaitingOwner: true });
    assert.equal(out.details!.openThreads[1].awaitingOwner, false);
    assert.match(out.spoken, new RegExp(`Le fil T-${th.id}, Passerelle vocale : brancher, attend ta réponse\\.$`));
  });

  it("read_thread: the chief's question, who wrote what (a member marked), attachments by label and kind, decisions by number and title only", async () => {
    const s = setup();
    const t = await connect(s);
    const th = waitingThread(s);
    s.chat.decisions.set(th.id, [{ number: 41, title: "Deploy the gateway to production tonight" }]);
    for (const arg of [`T-${th.id}`, String(th.id), `t${th.id}`, th.id]) {
      const { out, isError } = await tool(s, t.access_token, "read_thread", { thread: arg });
      assert.equal(isError, false);
      assert.equal(out.details!.thread, `T-${th.id}`);
    }
    const { out } = await tool(s, t.access_token, "read_thread", { thread: `T-${th.id}`, limit: 10 });
    const d = out.details!;
    assert.equal(d.awaitingOwner, true);
    assert.equal(d.title, "Passerelle vocale : brancher le connecteur sur la production");
    assert.deepEqual(d.project, { slug: "portal", name: "Portail" });
    assert.equal(d.state, "needs_you");
    assert.equal(d.whereItStands, "Le build est vert ; la page attend.");
    assert.deepEqual(d.decisionsWaiting, [{ id: "D-41", title: "Deploy the gateway to production tonight" }]);
    assert.deepEqual(
      d.messages.map((m: Record<string, unknown>) => [m.from, m.name, m.member, m.text]),
      [
        ["owner", "Paul", false, "Branche la passerelle vocale, s'il te plaît."],
        ["person", "Ioana", true, "Je peux tester demain."],
        ["chief", "Chief of Staff", false, "Le build est vert. Je déploie la version 2 ce soir, d'accord ?"],
      ],
      "the page's own lines left out, bold as its words",
    );
    assert.deepEqual(d.messages[2].attachments, [{ label: "capture.png", kind: "image" }]);
    assert.ok(!JSON.stringify(out).includes("/api/chief/attachments"), "no attachment's address");
    assert.match(out.spoken, new RegExp(`^Le fil T-${th.id}, Passerelle vocale : brancher, attend ta décision D-41, à prendre sur la page Chief of Staff\\. Le Chief of Staff a écrit il y a 5 minutes, en 2 phrases ; la première : Le build est vert…$`));
    const main = await tool(s, t.access_token, "read_thread", { thread: "main" });
    assert.equal(main.out.details!.thread, "main");
    assert.equal(main.out.spoken, "Le chat principal n'a pas encore de message.");
    const none = await tool(s, t.access_token, "read_thread", { thread: "T-999" });
    assert.equal(none.isError, true);
    assert.equal(none.out.spoken, "Je ne trouve pas le fil T-999.");
    const bad = await tool(s, t.access_token, "read_thread", { thread: "le gros truc" });
    assert.equal(bad.isError, true);
    assert.match(bad.out.spoken, /dis par exemple T-12/);
    // reading needs only the read scope, and works before migration 0052
    s.chat.isReady = false;
    assert.equal((await tool(s, t.access_token, "read_thread", { thread: th.id })).isError, false);
    assert.deepEqual(
      s.store.audits.filter((a) => a.tool === "read_thread").map((a) => a.outcome),
      ["ok", "ok", "ok", "ok", "ok", "ok", "not_found", "refused", "ok"],
    );
  });

  it("reply_thread: kept as the owner's page message (name, user id, subject, admin), marked via the connector; the chief kicked; awaitingOwner then false", async () => {
    const s = setup();
    const t = await connect(s, WRITE);
    const th = waitingThread(s);
    const text = "Oui, vas-y, déploie ce soir après les tests, et préviens Ioana quand c'est en ligne. Merci !";
    const { out, isError } = await tool(s, t.access_token, "reply_thread", { thread: `T-${th.id}`, text }, "rpc-1");
    assert.equal(isError, false);
    const m = s.chat.messages.at(-1)!;
    assert.deepEqual([m.threadId, m.author, m.body, m.bySubject, m.byUserId, m.byName, m.byAdmin, m.via], [th.id, "user", text, `user:${OWNER}`, 3, "Paul", true, "claude_connector"]);
    assert.match(m.clientKey!, /^mcp-[0-9a-f]{32}-[0-9a-z]+$/);
    assert.equal(s.chat.kicks, 1);
    assert.equal(out.spoken, `C'est posté dans le fil T-${th.id}, en commençant par : Oui, vas-y, déploie ce soir après les tests, et préviens Ioana quand… Le Chief of Staff va le lire.`);
    assert.ok(!out.spoken.includes("ligne"), "never more than the first 12 words");
    assert.equal(out.details!.via, "claude_connector");
    assert.equal(out.details!.message, `M-${m.id}`);
    const after = await tool(s, t.access_token, "read_thread", { thread: th.id });
    assert.equal(after.out.details!.awaitingOwner, false);
    assert.equal(after.out.details!.messages.at(-1).via, "claude_connector");
    assert.match(after.out.spoken, /a reçu ta réponse\. Tu as écrit à l'instant, en 2 phrases/);
    // the audit: the thread, a hash and a length, never the words
    const a = s.store.audits.find((x) => x.tool === "reply_thread")!;
    assert.equal(a.outcome, "ok");
    assert.deepEqual(JSON.parse(a.arguments!), { thread: `T-${th.id}`, text: { sha256: sha256Hex(text), length: text.length } });
    assert.equal(a.spoken, `C'est posté dans le fil T-${th.id}. Le Chief of Staff va le lire.`);
    assert.ok(!JSON.stringify(s.store.audits).includes("déploie ce soir"), "nor in read_thread's: who spoke last, not what");
    assert.match(s.store.audits.at(-1)!.spoken!, /Tu as écrit en dernier, à l'instant\.$/);
  });

  it("a call made again (the same JSON-RPC id, family, thread and words) is the first message; another id is a new one", async () => {
    const s = setup();
    const t = await connect(s, WRITE);
    const th = waitingThread(s);
    const first = await tool(s, t.access_token, "reply_thread", { thread: th.id, text: "Oui." }, 11);
    s.store.now += 9 * 60_000;
    const again = await tool(s, t.access_token, "reply_thread", { thread: th.id, text: "Oui." }, 11);
    assert.equal(again.out.details!.repeated, true);
    assert.equal(again.out.details!.message, first.out.details!.message);
    assert.equal(s.chat.messages.filter((m) => m.via).length, 1);
    assert.equal(s.chat.kicks, 1, "told once");
    await tool(s, t.access_token, "reply_thread", { thread: th.id, text: "Oui." }, 12);
    await tool(s, t.access_token, "reply_thread", { thread: th.id, text: "Non." }, 11);
    assert.equal(s.chat.messages.filter((m) => m.via).length, 3);
  });

  it("the page's limits: 30 messages in 10 minutes, 4,000 characters, not empty; nothing posted past them", async () => {
    const s = setup();
    const t = await connect(s, WRITE);
    const th = waitingThread(s);
    const long = await tool(s, t.access_token, "reply_thread", { thread: th.id, text: "a".repeat(CHAT_LIMITS.body + 1) });
    assert.deepEqual([long.isError, long.out.spoken], [true, "Ce message dépasse 4 000 caractères : je n'ai rien posté. Raccourcis-le."]);
    assert.equal((await tool(s, t.access_token, "reply_thread", { thread: th.id, text: "  \n " })).out.spoken, "Le message est vide : je n'ai rien posté.");
    // (the thread's own message of 5 minutes ago counts: 28 more, then the 30th)
    for (let i = 0; i < CHAT_LIMITS.perWindow - 2; i++) s.chat.say(null, "user", `m${i}`, { bySubject: `user:${OWNER}`, byName: "Paul", byAdmin: true });
    const n = s.chat.messages.length;
    assert.equal((await tool(s, t.access_token, "reply_thread", { thread: th.id, text: "La trentième." }, 1)).isError, false);
    const over = await tool(s, t.access_token, "reply_thread", { thread: th.id, text: "La trente et unième." }, 2);
    assert.equal(over.isError, true);
    assert.match(over.out.spoken, /^Trente messages en dix minutes/);
    assert.equal(s.chat.messages.length, n + 1);
    assert.deepEqual(
      s.store.audits.filter((a) => a.tool === "reply_thread").map((a) => a.outcome),
      ["refused", "refused", "ok", "limited"],
    );
  });

  it("the owner checked now: no longer an admin of Settings → Users, or disabled, nothing is posted (no member path)", async () => {
    const s = setup();
    const t = await connect(s, WRITE);
    const th = waitingThread(s);
    const n = s.chat.messages.length;
    for (const u of [
      { id: 3, name: "Paul", enabled: true, role: "member" as const },
      { id: 3, name: "Paul", enabled: false, role: "admin" as const },
    ]) {
      s.chat.users.set(OWNER, u);
      const r = await tool(s, t.access_token, "reply_thread", { thread: th.id, text: "Oui." });
      assert.deepEqual([r.isError, r.out.spoken], [true, "Ton compte n'est plus administrateur de ce serveur : je n'ai rien posté."]);
      const c = await tool(s, t.access_token, "create_task", { project: "portal", description: "Ajoute un export CSV des factures." });
      assert.equal(c.isError, true);
    }
    s.chat.users.delete(OWNER);
    assert.equal((await tool(s, t.access_token, "reply_thread", { thread: th.id, text: "Oui." })).isError, true);
    assert.equal(s.chat.messages.length, n);
    assert.equal(s.chat.kicks, 0);
  });

  it("a closed thread is opened again by the reply, as on the page; an unknown thread is said so", async () => {
    const s = setup();
    const t = await connect(s, WRITE);
    const th = s.chat.addThread({ closedAt: new Date(s.store.now), closedHow: "auto", state: "done" });
    const { out } = await tool(s, t.access_token, "reply_thread", { thread: `T-${th.id}`, text: "Rouvre-le : le bouton ne marche plus." });
    assert.equal(out.details!.reopened, true);
    assert.equal(s.chat.threads.get(th.id)!.closedAt, null);
    assert.match(out.spoken, /Le fil était fermé : il est rouvert, et le Chief of Staff va le lire\.$/);
    const gone = await tool(s, t.access_token, "reply_thread", { thread: "T-404", text: "Oui." });
    assert.deepEqual([gone.isError, gone.out.spoken], [true, "Je ne trouve pas le fil T-404."]);
    const main = await tool(s, t.access_token, "reply_thread", { thread: "main", text: "Bonjour." });
    assert.equal(main.out.details!.thread, "main");
    assert.equal(s.chat.messages.at(-1)!.threadId, null);
  });

  it("before migration 0052 the writes say not ready and post nothing; step 1's tools work as before", async () => {
    const s = setup();
    const t = await connect(s, WRITE);
    const th = waitingThread(s);
    s.chat.isReady = false;
    const n = s.chat.messages.length;
    for (const [name, args] of [
      ["reply_thread", { thread: th.id, text: "Oui." }],
      ["create_task", { project: "portal", description: "Ajoute un export CSV." }],
    ] as const) {
      const r = await tool(s, t.access_token, name, args);
      assert.deepEqual([r.isError, r.out.spoken], [true, "Le connecteur n'est pas encore prêt sur ce serveur : sa base de données doit d'abord être mise à jour."]);
    }
    assert.equal(s.chat.messages.length, n);
    assert.equal((await tool(s, t.access_token, "list_projects")).isError, false);
    assert.equal((await tool(s, t.access_token, "get_factory_status")).isError, false);
    assert.deepEqual(
      s.store.audits.map((a) => a.outcome),
      ["not_ready", "not_ready", "ok", "ok"],
    );
    // an admin without the chat wired at all: the same
    const bare = setup({ noChat: true });
    const bt = await connect(bare, WRITE);
    assert.equal((await tool(bare, bt.access_token, "read_thread", { thread: 1 })).out.spoken, "Le connecteur n'est pas encore prêt sur ce serveur : sa base de données doit d'abord être mise à jour.");
  });

  it("a connection made for reading only (step 1's) can't write: reconnect, it says", async () => {
    const s = setup();
    const t = await connect(s);
    assert.equal(t.scope, "factory offline_access");
    const th = waitingThread(s);
    for (const [name, args] of [
      ["reply_thread", { thread: th.id, text: "Oui." }],
      ["create_task", { project: "portal", description: "Ajoute un export CSV." }],
    ] as const) {
      const r = await tool(s, t.access_token, name, args);
      assert.equal(r.isError, true);
      assert.match(r.out.spoken, /reconnecte le connecteur dans Claude/);
    }
    assert.equal((await tool(s, t.access_token, "read_thread", { thread: th.id })).isError, false);
    // and a refresh keeps what the connection was given
    const r = await refresh(s, t.refresh_token);
    assert.equal(((await r.json()) as { scope: string }).scope, "factory offline_access");
    // a new connection asks for what the server names (or nothing): it may write
    const w = await connect(s, WRITE);
    assert.equal(w.scope, "factory factory:write offline_access");
  });

  it("create_task: a thread with the chief for one project, the description the owner's first message; again, the same thread", async () => {
    const s = setup();
    const t = await connect(s, WRITE);
    const description = "Ajoute un bouton d'export CSV sur la page des factures. Préviens Ioana quand c'est en ligne.";
    const { out, isError } = await tool(s, t.access_token, "create_task", { project: "portail", description }, 21);
    assert.equal(isError, false);
    const th = [...s.chat.threads.values()].at(-1)!;
    assert.deepEqual([th.title, th.project, th.origin, th.createdBySubject], ["Ajoute un bouton d'export CSV sur la page des factures", "portal", "user", `user:${OWNER}`]);
    const m = s.chat.messages.at(-1)!;
    assert.deepEqual([m.threadId, m.body, m.byAdmin, m.via], [th.id, description, true, "claude_connector"]);
    assert.deepEqual(s.chat.tasks.map((x) => [x.threadId, x.project, x.tokenId]), [[th.id, "portal", s.store.tokens.at(-2)!.id]]);
    assert.equal(s.chat.kicks, 1);
    assert.equal(out.spoken, `C'est noté : j'ai ouvert le fil T-${th.id} pour Portail. Le Chief of Staff le prendra en charge.`);
    assert.match(out.details!.note, /starts nothing by itself/);
    const again = await tool(s, t.access_token, "create_task", { project: "portail", description }, 21);
    assert.equal(again.out.details!.thread, `T-${th.id}`);
    assert.equal(again.out.details!.repeated, true);
    assert.equal(s.chat.threads.size, 1);
    const titled = await tool(s, t.access_token, "create_task", { project: "Armata clone", description: "Corrige le menu.", title: "Menu cassé sur mobile" }, 22);
    assert.equal(s.chat.threads.get(Number(titled.out.details!.thread.slice(2)))!.title, "Menu cassé sur mobile");
    const a = s.store.audits.find((x) => x.tool === "create_task")!;
    assert.deepEqual(JSON.parse(a.arguments!), { project: "portail", description: { sha256: sha256Hex(description), length: description.length } });
  });

  it("create_task: a project several match or none: nothing opened, the candidates said", async () => {
    const s = setup();
    const t = await connect(s, WRITE);
    const many = await tool(s, t.access_token, "create_task", { project: "arm", description: "Ajoute un export CSV." });
    assert.equal(many.isError, true);
    assert.equal(many.out.spoken, "Je n'ai rien ouvert : 2 projets correspondent, Armata et Armata clone. Lequel veux-tu ?");
    assert.deepEqual(many.out.needs_input, { question: "Pour quel projet ?", choices: ["Armata", "Armata clone"] });
    assert.deepEqual(many.out.details!.candidates, [
      { slug: "armata", name: "Armata" },
      { slug: "armata-clone", name: "Armata clone" },
    ]);
    const none = await tool(s, t.access_token, "create_task", { project: "mecharena", description: "Ajoute un export CSV." });
    assert.match(none.out.spoken, /^Je n'ai rien ouvert : je ne trouve pas ce projet\. Il y a 3 projets/);
    assert.equal(none.out.details!.candidates.length, 3);
    assert.equal(s.chat.threads.size, 0);
    assert.equal(s.chat.kicks, 0);
    assert.deepEqual(
      s.store.audits.map((a) => a.outcome),
      ["needs_input", "needs_input"],
    );
  });

  it("list_recent_tasks: the threads opened through the connector, newest first, with their state", async () => {
    const s = setup();
    const t = await connect(s, WRITE);
    await tool(s, t.access_token, "create_task", { project: "portal", description: "Ajoute un export CSV des factures." }, 31);
    s.store.now += 60_000;
    await tool(s, t.access_token, "create_task", { project: "armata", description: "Corrige le menu sur mobile." }, 32);
    const [a, b] = [...s.chat.threads.values()];
    s.chat.say(a.id, "chief", "Tu veux le CSV avec ou sans les avoirs ?");
    const all = await tool(s, t.access_token, "list_recent_tasks", { waiting_only: false });
    assert.deepEqual(
      all.out.details!.tasks.map((x: VoiceTask) => [x.ref, x.project, x.state, x.awaitingOwner]),
      [
        [`T-${b.id}`, "armata", "working", false],
        [`T-${a.id}`, "portal", "working", true],
      ],
    );
    assert.equal(all.out.spoken, `2 tâches récentes lancées à la voix ; la dernière, T-${b.id}, Corrige le menu sur mobile, est en cours.`);
    const waiting = await tool(s, t.access_token, "list_recent_tasks", { waiting_only: true });
    assert.equal(waiting.out.spoken, `La tâche T-${a.id}, Ajoute un export CSV des factures, attend ta réponse.`);
  });
});

describe("the voice focus: the owner's page follows (show_thread, the voice focus)", () => {
  /** the owner's page read the chat just now (as GET /api/chief/chat notes it) */
  const pageRead = (s: Setup) => s.voice.polled(`user:${OWNER}`);

  it("show_thread: the thread becomes the owner's focus; said shown, or shown once a page is open", async () => {
    const s = setup();
    const t = await connect(s);
    const th = s.chat.addThread({ title: "Passerelle vocale : brancher le connecteur sur la production" });
    const closed = await tool(s, t.access_token, "show_thread", { thread: `fil ${th.id}` });
    assert.equal(closed.isError, false);
    assert.equal(closed.out.spoken, `Le fil T-${th.id}, Passerelle vocale : brancher, s'affichera sur la page Chief of Staff dès qu'elle est ouverte.`);
    assert.equal(closed.out.details!.pageOpen, false);
    const first = s.voice.focusOf(OWNER)!;
    assert.equal(first.thread, th.id);
    pageRead(s);
    s.store.now += 3_000;
    const { out } = await tool(s, t.access_token, "show_thread", { thread: th.id });
    assert.equal(out.spoken, `Le fil T-${th.id}, Passerelle vocale : brancher, est affiché sur la page Chief of Staff.`);
    const d = out.details!;
    assert.deepEqual([d.thread, d.title, d.shortTitle, d.state, d.pageOpen], [`T-${th.id}`, th.title, "Passerelle vocale : brancher le…", "working", true]);
    assert.equal(d.focus.id, s.voice.focusOf(OWNER)!.id);
    assert.notEqual(d.focus.id, first.id, "each call a new focus");
    assert.equal(d.focus.expiresAt, new Date(s.store.now + 10 * 60_000).toISOString());
    assert.equal(d.link, `${ORIGIN}/admin/chief?thread=${th.id}`);
    const main = await tool(s, t.access_token, "show_thread", { thread: "main" });
    assert.equal(main.out.spoken, "Le chat principal est affiché sur la page Chief of Staff.");
    assert.equal(s.voice.focusOf(OWNER)!.thread, null);
    // a thread there isn't, or not a thread's name: said so, the focus unchanged
    const none = await tool(s, t.access_token, "show_thread", { thread: "T-999" });
    assert.deepEqual([none.isError, none.out.spoken], [true, "Je ne trouve pas le fil T-999."]);
    assert.equal((await tool(s, t.access_token, "show_thread", { thread: "le gros truc" })).isError, true);
    assert.equal(s.voice.focusOf(OWNER)!.thread, null);
    // audited as the others: the tool, its thread, the outcome
    assert.deepEqual(
      s.store.audits.map((a) => [a.tool, a.arguments, a.outcome]),
      [
        ["show_thread", JSON.stringify({ thread: `fil ${th.id}` }), "ok"],
        ["show_thread", JSON.stringify({ thread: th.id }), "ok"],
        ["show_thread", '{"thread":"main"}', "ok"],
        ["show_thread", '{"thread":"T-999"}', "not_found"],
        ["show_thread", '{"thread":"le gros truc"}', "refused"],
      ],
    );
  });

  it("a connection that only reads may use it (it changes nothing but the owner's own view); listed read-only", async () => {
    const s = setup();
    const t = await connect(s);
    assert.equal(t.scope, "factory offline_access");
    const th = s.chat.addThread();
    assert.equal((await tool(s, t.access_token, "show_thread", { thread: th.id })).isError, false);
    assert.equal(s.voice.focusOf(OWNER)!.thread, th.id);
    const list = await (await s.api.mcp(mcpCall(t.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: META } }, { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" }))).json();
    const show = list.result.tools.find((x: { name: string }) => x.name === "show_thread");
    assert.equal(show.annotations.readOnlyHint, true);
    assert.match(show.description, /don't call show_thread as well/);
    assert.match(list.result.tools.find((x: { name: string }) => x.name === "read_thread").description, /also shows the thread on the owner's Chief of Staff page/);
  });

  it("read_thread shows the thread it reads (details.shownOnPage), its spoken answer unchanged", async () => {
    const s = setup();
    const t = await connect(s);
    const th = s.chat.addThread({ title: "Export CSV des factures" });
    s.chat.say(th.id, "chief", "Le build est vert.");
    const before = await tool(s, t.access_token, "read_thread", { thread: th.id });
    assert.equal(before.out.details!.shownOnPage, false, "no page of the owner's open");
    assert.equal(s.voice.focusOf(OWNER)!.thread, th.id);
    pageRead(s);
    const after = await tool(s, t.access_token, "read_thread", { thread: th.id });
    assert.equal(after.out.details!.shownOnPage, true);
    assert.equal(after.out.spoken, before.out.spoken);
    assert.equal(after.out.spoken, `Le fil T-${th.id}, Export CSV des factures, est en cours. Le Chief of Staff a écrit à l'instant : Le build est vert.`);
    await tool(s, t.access_token, "read_thread", { thread: "main" });
    assert.equal(s.voice.focusOf(OWNER)!.thread, null);
    // a thread not found moves nothing
    await tool(s, t.access_token, "read_thread", { thread: "T-404" });
    assert.equal(s.voice.focusOf(OWNER)!.thread, null);
  });

  it("reply_thread and create_task show the thread they act on; a refused write moves nothing", async () => {
    const s = setup();
    const ro = await connect(s);
    const th = s.chat.addThread();
    assert.equal((await tool(s, ro.access_token, "reply_thread", { thread: th.id, text: "Oui." })).isError, true);
    assert.equal(s.voice.focusOf(OWNER), null, "a read-only connection's refused reply");
    const t = await connect(s, WRITE);
    pageRead(s);
    const r = await tool(s, t.access_token, "reply_thread", { thread: th.id, text: "Oui, vas-y." }, "r-1");
    assert.equal(r.out.details!.shownOnPage, true);
    assert.equal(s.voice.focusOf(OWNER)!.thread, th.id);
    const c = await tool(s, t.access_token, "create_task", { project: "portal", description: "Ajoute un export CSV des factures." }, "c-1");
    const opened = Number(c.out.details!.thread.slice(2));
    assert.equal(s.voice.focusOf(OWNER)!.thread, opened);
    assert.equal(c.out.details!.shownOnPage, true);
    // several projects match: nothing opened, nothing shown
    await tool(s, t.access_token, "create_task", { project: "arm", description: "Corrige le menu." }, "c-2");
    assert.equal(s.voice.focusOf(OWNER)!.thread, opened);
  });

  it("the focus is the owner's: another person's session and the shared login never get it; it holds 10 minutes", async () => {
    const s = setup();
    const t = await connect(s);
    const th = s.chat.addThread();
    await tool(s, t.access_token, "show_thread", { thread: th.id });
    assert.equal(focusForSubject(s.voice, `user:${OWNER}`, OWNER)?.thread, `T-${th.id}`);
    assert.equal(focusForSubject(s.voice, "user:ana@example.com", OWNER), undefined);
    assert.equal(focusForSubject(s.voice, "admin", OWNER), undefined);
    assert.equal(s.voice.focusOf("ana@example.com"), null);
    s.store.now += 10 * 60_000;
    assert.equal(focusForSubject(s.voice, `user:${OWNER}`, OWNER), null);
  });
});

describe("the hash of a token is what the store keeps", () => {
  it("sha256 of the whole token string", async () => {
    const s = setup();
    const t = await connect(s);
    assert.ok(s.store.tokens.some((r) => r.hash === sha256Hex(t.access_token)));
  });
});
