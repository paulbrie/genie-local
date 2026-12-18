import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { RateLimiter } from "../portal/core";
import { mcpApi, type McpApiStore, type McpEnv } from "./api";
import { CLAUDE_CALLBACK, newClientId, s256, sha256Hex, type ConsentViewer, type TokenRow } from "./core";
import type { FactoryFacts } from "./spoken-core";
import type { AuditRow, AuthRequest, McpClient } from "./store";

// The connector's handlers on a store in memory and the real SDK: OAuth from /authorize to the token endpoint, the
// owner rule, rotation and reuse, the bearer check, the address allow-list, limits, and the tools in both eras.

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

function setup(over: { env?: McpEnv; viewer?: ConsentViewer | null; failProjects?: boolean } = {}) {
  const store = new Memory();
  const client = store.addClient();
  const logs: string[] = [];
  let viewer: ConsentViewer | null = over.viewer === undefined ? { subject: `user:${OWNER}`, admin: true } : over.viewer;
  const api = mcpApi({
    store,
    reads: {
      projects: async () => {
        if (over.failProjects) throw new Error("db down");
        return [
          { slug: "portal", name: "Portail" },
          { slug: "armata", name: "Armata" },
        ];
      },
      factory: async () => FACTS,
      voiceTasks: async () => [],
    },
    limiters: { calls: new RateLimiter(), badBearer: new RateLimiter(), token: new RateLimiter(), authorize: new RateLimiter() },
    basePath: "/admin",
    env: over.env ?? { MCP_ON_DEV: "1", MCP_PUBLIC_ORIGIN: ORIGIN },
    who: async () => viewer,
    now: () => new Date(store.now),
    log: (l) => logs.push(l),
  });
  return { api, store, client, logs, setViewer: (v: ConsentViewer | null) => (viewer = v) };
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
async function getCode(s: Setup) {
  const id = await startAuthorize(s);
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

async function connect(s: Setup) {
  const res = await exchange(s, await getCode(s));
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

const modernCall = (token: string, name: string, args: Record<string, unknown> = {}) =>
  mcpCall(token, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args, _meta: META } }, { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": name });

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
    assert.equal(res.headers.get("www-authenticate"), `Bearer resource_metadata="${RESOURCE}/resource-metadata", scope="factory"`);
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

  it("the 2026-07-28 revision: the three tools listed, read-only, with their output schemas", async () => {
    const s = setup();
    const t = await connect(s);
    const res = await s.api.mcp(mcpCall(t.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: META } }, { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" }));
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type")!, /application\/json/);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.json();
    const tools = body.result.tools as { name: string; annotations: Record<string, boolean>; outputSchema: { properties: Record<string, unknown> }; inputSchema: unknown }[];
    assert.deepEqual(tools.map((x) => x.name).sort(), ["get_factory_status", "list_projects", "list_recent_tasks"]);
    for (const x of tools) {
      assert.equal(x.annotations.readOnlyHint, true);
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
    assert.match(f.result.structuredContent.spoken, /^Le chef d'équipe tourne/);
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

describe("the hash of a token is what the store keeps", () => {
  it("sha256 of the whole token string", async () => {
    const s = setup();
    const t = await connect(s);
    assert.ok(s.store.tokens.some((r) => r.hash === sha256Hex(t.access_token)));
  });
});
