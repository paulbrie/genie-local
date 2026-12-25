// The Claude connector's HTTP side (api.test.ts, a store in memory): the two metadata documents, OAuth 2.1 for the one
// owner (authorize → the consent page → a code → the token endpoint, refresh tokens rotating) and the MCP endpoint
// itself, a bearer check in front of the official SDK (tools.ts). The routes in src/app/api/mcp, src/app/api/oauth and
// the page src/app/oauth/consent/[id] give it the app's database and limiters (./index.ts); the tests their own. These
// routes are let past the proxy without a session (proxy-rules.ts, all but the consent's POST), never past its origin
// check: Anthropic's servers send no Origin, and a browser's foreign one gets the 403 MCP asks for.

import { createMcpHandler, isLegacyRequest, WebStandardStreamableHTTPServerTransport, type AuthInfo, type McpHttpHandler, type SdkLogger } from "@modelcontextprotocol/server";

import { cappedText } from "../peers/api";
import { clientAddressOf } from "../peers/core";
import type { RateLimiter } from "../portal/core";
import { requestHost } from "../request-host.mjs";
import {
  allowedFromOf,
  auditArgs,
  authServerMetadata,
  AUTHORIZE_LIMIT,
  BAD_BEARER_LIMIT,
  bearerOf,
  canWrite,
  CALL_LIMIT,
  challenge,
  checkAuthorize,
  CLIENT_ID_RE,
  CODE_RE,
  consentPath,
  consentRefusal,
  fromAllowed,
  loopbackRedirectsOk,
  MCP_LIMITS,
  mcpEnabled,
  newCode,
  newFamily,
  newRequestId,
  newToken,
  oauthError,
  parseToken,
  parseTokenForm,
  pkceOk,
  publicOrigin,
  redirectHost,
  REQUEST_ID_RE,
  resourceMetadata,
  sameHash,
  sameResource,
  sha256Hex,
  TOKEN_LIMIT,
  tokenRefusal,
  urlsOf,
  withParams,
  type ConsentViewer,
  type McpUrls,
  type OAuthFailure,
  type TokenRow,
} from "./core";
import { McpNotReady, type AuditRow, type AuthRequest, type IssueInput, type McpClient, type NewRequest } from "./store";
import { buildServer, type Caller, type ConnectorChat, type ToolDeps, type ToolReads } from "./tools";

/** What the handlers need of the database (store.ts, bound to a db). */
export type McpApiStore = {
  owner(): Promise<string | null>;
  client(clientId: string): Promise<McpClient | null>;
  createRequest(r: NewRequest): Promise<void>;
  request(id: string): Promise<AuthRequest | null>;
  decide(id: string, d: { decision: "approved"; by: string; codeHash: string; family: string } | { decision: "denied"; by: string }): Promise<AuthRequest | null>;
  redeemCode(codeHash: string): Promise<{ kind: "ok" | "used" | "expired"; request: AuthRequest } | { kind: "none" }>;
  issue(t: IssueInput): Promise<{ accessExpiresAt: Date; refreshExpiresAt: Date }>;
  token(publicId: string): Promise<TokenRow | null>;
  useRefresh(id: number): Promise<boolean>;
  revokeFamily(family: string, why: string): Promise<number>;
  touch(id: number): Promise<void>;
  userAccess(email: string): Promise<{ enabled: boolean; admin: boolean } | null>;
  audit(row: AuditRow): Promise<void>;
};

export type McpEnv = {
  NODE_ENV?: string;
  MCP?: string;
  MCP_ON_DEV?: string;
  MCP_PUBLIC_ORIGIN?: string;
  APP_PUBLIC_HOSTS?: string;
  MCP_ALLOWED_FROM?: string;
};

export type McpApiDeps = {
  store: McpApiStore;
  reads: ToolReads;
  /** the Chief of Staff's threads, read and written as the owner (step 2's tools); absent: those tools say not ready */
  chat?: ConnectorChat;
  /** the owner's voice focus (voice-focus.ts), which their Chief of Staff page follows; absent: none */
  voice?: ToolDeps["voice"];
  /** the projects closed to voice and to this connector (voice_settings; the default list before migration 0053) */
  closed?: ToolDeps["closed"];
  /** in memory, per process (the portal's RateLimiter), one per window */
  limiters: { calls: RateLimiter; badBearer: RateLimiter; token: RateLimiter; authorize: RateLimiter };
  /** the admin's basePath (/admin, /admin-dev) */
  basePath: string;
  env: McpEnv;
  /** who a request's session is (the consent's POST): the Chief of Staff page's viewer */
  who: (req: Request) => Promise<ConsentViewer | null>;
  now?: () => Date;
  log?: (line: string) => void;
};

const NO_STORE = { "cache-control": "no-store" };

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...NO_STORE, ...headers } });

const notFound = () => json(404, { error: "not_found" });

/** A redirect, relative when it's ours (nginx in front: absolute_redirect off; the browser resolves it), no-store. */
const redirect = (location: string, status = 302) => new Response(null, { status, headers: { location, ...NO_STORE } });

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A page of words, for what can't go back to the client (an unknown client, a redirect not allowed). */
export function wordsPage(status: number, title: string, words: string): Response {
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#222}h1{font-size:1.25rem}</style></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(words)}</p></body></html>`;
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", ...NO_STORE, "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'", "x-frame-options": "DENY" },
  });
}

const retryAfter = (limiter: RateLimiter, key: string, limit: [number, number]) => ({ "retry-after": String(Math.max(1, Math.ceil(limiter.waitMs(key, limit) / 1000))) });

/** The Host the request was sent to (X-Forwarded-Host isn't read: request-host.mjs); publicOrigin keeps it to APP_PUBLIC_HOSTS. */
const hostOf = (req: Request) => requestHost(req.headers.get("host")) || null;

/** A JSON-RPC error with no id, as the transport's own (a 400 of ours before the SDK runs). */
const rpcError = (status: number, code: number, message: string, headers: Record<string, string> = {}) => json(status, { jsonrpc: "2.0", id: null, error: { code, message } }, headers);

const oauthFail = (f: OAuthFailure) => json(f.status, oauthError(f.error, f.description), { pragma: "no-cache" });

/** The consent page's state (src/app/oauth/consent/[id]). */
export type ConsentView =
  | { state: "ask"; id: string; clientName: string; redirectHost: string; owner: string; expiresAt: string; refresh: boolean; write: boolean; action: string }
  | { state: "refused"; words: string }
  | { state: "gone"; words: string };

/** The handlers, bound to their dependencies. */
export function mcpApi(d: McpApiDeps) {
  const now = () => (d.now ?? (() => new Date()))();
  const log = (line: string) => (d.log ?? console.warn)(line);
  const enabled = () => mcpEnabled(d.env);
  const allowed = allowedFromOf(d.env.MCP_ALLOWED_FROM);
  if (allowed.errors.length) log(`[mcp] MCP_ALLOWED_FROM: ${allowed.errors.join("; ")}`);
  const urls = (req: Request): McpUrls | null => {
    const origin = publicOrigin(d.env, hostOf(req));
    return origin ? urlsOf(origin, d.basePath) : null;
  };
  const notConfigured = () => json(503, { error: "not_configured", error_description: "This server doesn't know its public address (APP_PUBLIC_HOSTS)." });

  /** Run a handler: McpNotReady is a 503, anything unexpected a 500 that says nothing of why. */
  const guarded = async (fn: () => Promise<Response>): Promise<Response> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof McpNotReady) return json(503, { error: "not_ready", error_description: e.message });
      log(`[mcp] ${e instanceof Error ? e.message : String(e)}`);
      return json(500, { error: "server_error", error_description: "Something went wrong on this server. Try again in a moment." });
    }
  };

  /** The person the tokens are for may still have them: still the owner, enabled, an admin. */
  const ownerStill = async (email: string | null): Promise<boolean> => {
    if (!email) return false;
    const owner = await d.store.owner();
    if (owner !== email) return false;
    const access = await d.store.userAccess(email);
    return !!access && access.enabled && access.admin;
  };

  // The SDK's own diagnostics to our log, but for its one note that JSON answers are chosen (they are, on purpose).
  const sdkLogger: SdkLogger = { warn: (...a: unknown[]) => (/responseMode/.test(String(a[0])) ? undefined : log(`[mcp] sdk: ${a.map(String).join(" ")}`)) };

  // The SDK's handler for the 2026-07-28 revision (stateless by design, per request), JSON answers; the 2025 era
  // (`initialize` first) is served below, per request too.
  let modern: McpHttpHandler | null = null;
  const reads = d.reads;
  const toolDeps = (chiefPage: string | null): ToolDeps => ({ reads, chat: d.chat, voice: d.voice, closed: d.closed, audit: (row: AuditRow) => d.store.audit(row), chiefPage, log, logger: sdkLogger, now: () => now().getTime() });
  const modernHandler = () =>
    (modern ??= createMcpHandler(
      (ctx) => {
        const extra = ctx.authInfo?.extra as { caller?: Caller; chiefPage?: string | null } | undefined;
        if (!extra?.caller) throw new Error("no caller");
        return buildServer(toolDeps(extra.chiefPage ?? null), extra.caller);
      },
      {
        legacy: "reject",
        responseMode: "json",
        maxRequestBodySize: MCP_LIMITS.bodyBytes,
        logger: sdkLogger,
        onerror: (e) => log(`[mcp] sdk: ${e.message}`),
      },
    ));

  /** One 2025-era request (an `initialize`, a tools/list, a tools/call…), stateless: a fresh server and transport. */
  async function legacy(req: Request, body: unknown, authInfo: AuthInfo, caller: Caller, chiefPage: string | null) {
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const server = buildServer(toolDeps(chiefPage), caller);
    await server.connect(transport);
    try {
      return await transport.handleRequest(req, { parsedBody: body, authInfo });
    } finally {
      await server.close().catch(() => {});
    }
  }

  return {
    /** GET /api/mcp/resource-metadata (RFC 9728). */
    resourceMetadata: async (req: Request) => {
      if (!enabled()) return notFound();
      const u = urls(req);
      if (!u) return notConfigured();
      return json(200, resourceMetadata(u), { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" });
    },

    /** GET /api/oauth/.well-known/oauth-authorization-server and …/openid-configuration (RFC 8414, OIDC discovery). */
    authServerMetadata: async (req: Request, oidc: boolean) => {
      if (!enabled()) return notFound();
      const u = urls(req);
      if (!u) return notConfigured();
      return json(200, authServerMetadata(u, oidc), { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" });
    },

    /** GET /api/oauth/jwks: no keys (no ID token is ever signed; the OIDC document must name a key set). */
    jwks: async () => (enabled() ? json(200, { keys: [] }, { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" }) : notFound()),

    /**
     * GET /api/oauth/authorize: the client, its exact redirect, PKCE S256 and our `resource` checked; the request kept 10
     * minutes and the browser sent to the consent page (session-gated: the proxy's login first if need be).
     */
    authorize: (req: Request) =>
      guarded(async () => {
        if (!enabled()) return notFound();
        const ip = clientAddressOf(req.headers) ?? "unknown";
        if (!d.limiters.authorize.take(`mcp-authorize:${ip}`, AUTHORIZE_LIMIT)) return wordsPage(429, "Too many sign-in attempts", "Too many sign-in requests from this address. Try again in a minute.");
        const u = urls(req);
        if (!u) return wordsPage(503, "Not set up", "This server doesn't know its public address (APP_PUBLIC_HOSTS), so it can't connect Claude.");
        const params = new URL(req.url).searchParams;
        const asked = params.get("client_id");
        const client = asked && CLIENT_ID_RE.test(asked) ? await d.store.client(asked) : null;
        const c = checkAuthorize(params, client, u.resource, loopbackRedirectsOk(d.env));
        if (!c.ok) {
          if ("show" in c) {
            log(`[mcp] authorize refused (shown, not redirected): ${c.show} from ${ip}`);
            return wordsPage(400, "This sign-in can't go on", c.show);
          }
          return redirect(withParams(c.redirect, { error: c.error, error_description: c.description, state: c.state, iss: u.issuer }));
        }
        const id = newRequestId();
        const v = c.value;
        await d.store.createRequest({ id, clientId: v.clientId, redirectUri: v.redirectUri, codeChallenge: v.codeChallenge, scope: v.scope.join(" "), resource: v.resource, state: v.state, address: ip === "unknown" ? null : ip });
        return redirect(`${d.basePath}${consentPath(id)}`, 303);
      }),

    /** What the consent page shows for request `id` to `viewer`. */
    consentView: async (id: string, viewer: ConsentViewer | null): Promise<ConsentView> => {
      const gone: ConsentView = { state: "gone", words: "This sign-in request has expired or was already answered. Start again from Claude: Settings → Connectors." };
      if (!enabled() || !REQUEST_ID_RE.test(id)) return gone;
      const [owner, r] = await Promise.all([d.store.owner(), d.store.request(id)]);
      const refusal = consentRefusal(viewer, owner);
      if (refusal) return { state: "refused", words: refusal };
      if (!r || r.decision || r.expiresAt.getTime() <= now().getTime()) return gone;
      const client = await d.store.client(r.clientId);
      if (!client || client.revokedAt) return gone;
      if (!(await ownerStill(owner))) return { state: "refused", words: "Your account can't connect Claude now (disabled, or no longer an admin)." };
      return {
        state: "ask",
        id,
        clientName: client.name,
        redirectHost: redirectHost(r.redirectUri),
        owner: owner!,
        expiresAt: r.expiresAt.toISOString(),
        refresh: r.scope.split(" ").includes("offline_access"),
        write: canWrite(r.scope),
        action: `${d.basePath}/api/oauth/consent/${id}`,
      };
    },

    /**
     * POST /api/oauth/consent/<id> (decision=approve|deny), from the consent page: same origin (the proxy's check), a
     * session (the proxy's), the owner rule again, the request answered once. Then back to the client's redirect with
     * a code (60 s, one use) or access_denied, and `iss`.
     */
    consent: (req: Request, id: string) =>
      guarded(async () => {
        if (!enabled()) return notFound();
        const u = urls(req);
        if (!u) return wordsPage(503, "Not set up", "This server doesn't know its public address (APP_PUBLIC_HOSTS).");
        const back = redirect(`${d.basePath}${consentPath(REQUEST_ID_RE.test(id) ? id : "x")}`, 303);
        if (!REQUEST_ID_RE.test(id)) return back;
        const viewer = await d.who(req);
        const owner = await d.store.owner();
        const refusal = consentRefusal(viewer, owner);
        if (refusal) return wordsPage(403, "Not allowed", refusal);
        if (!(await ownerStill(owner))) return wordsPage(403, "Not allowed", "Your account can't connect Claude now (disabled, or no longer an admin).");
        const text = await cappedText(req, 4096);
        const decision = text === null ? null : new URLSearchParams(text).get("decision");
        if (decision !== "approve" && decision !== "deny") return wordsPage(400, "Not understood", "Approve or deny, from the consent page.");
        const r = await d.store.request(id);
        if (!r || r.decision || r.expiresAt.getTime() <= now().getTime()) return back;
        const client = await d.store.client(r.clientId);
        if (!client || client.revokedAt) return back;
        if (decision === "deny") {
          const done = await d.store.decide(id, { decision: "denied", by: owner! });
          if (!done) return back;
          log(`[mcp] ${owner} denied ${client.name} (${client.clientId})`);
          return redirect(withParams(r.redirectUri, { error: "access_denied", error_description: "The owner said no", state: r.state, iss: u.issuer }), 303);
        }
        const code = newCode();
        const done = await d.store.decide(id, { decision: "approved", by: owner!, codeHash: sha256Hex(code), family: newFamily() });
        if (!done) return back;
        log(`[mcp] ${owner} approved ${client.name} (${client.clientId}) for ${redirectHost(r.redirectUri)}`);
        return redirect(withParams(r.redirectUri, { code, state: r.state, iss: u.issuer }), 303);
      }),

    /**
     * POST /api/oauth/token (form): authorization_code (one use, 60 s, the same client, redirect and PKCE verifier,
     * `resource` ours) or refresh_token (rotated each use; one presented again revokes its whole family). Only from the
     * allowed addresses.
     */
    token: (req: Request) =>
      guarded(async () => {
        if (!enabled()) return notFound();
        const seen = clientAddressOf(req.headers);
        if (!fromAllowed(seen, allowed.entries)) {
          log(`[mcp] token request refused: from ${seen ?? "an unknown address"}, not one of the allowed addresses`);
          return json(403, oauthError("access_denied", `This endpoint answers Anthropic's servers only; this request came from ${seen ?? "an address this server couldn't read"}.`));
        }
        const ip = seen ?? "unknown";
        if (!d.limiters.token.take(`mcp-token:${ip}`, TOKEN_LIMIT)) return json(429, oauthError("slow_down", "Too many token requests. Try again in a minute."), retryAfter(d.limiters.token, `mcp-token:${ip}`, TOKEN_LIMIT));
        const u = urls(req);
        if (!u) return notConfigured();
        if (!/^application\/x-www-form-urlencoded\b/i.test(req.headers.get("content-type") ?? "")) return oauthFail({ status: 400, error: "invalid_request", description: "Send the form as application/x-www-form-urlencoded" });
        const text = await cappedText(req, MCP_LIMITS.tokenBodyBytes);
        if (text === null) return oauthFail({ status: 400, error: "invalid_request", description: "The request is too large" });
        const p = parseTokenForm(new URLSearchParams(text));
        if (!p.ok) return oauthFail(p.failure);
        const g = p.value;
        const client = await d.store.client(g.clientId);
        if (!client || client.revokedAt) return oauthFail({ status: 401, error: "invalid_client", description: "Unknown or revoked client" });
        const invalidGrant = (why: string) => oauthFail({ status: 400, error: "invalid_grant", description: why });

        let family: string;
        let base: { userEmail: string; resource: string; scope: string };
        if (g.grant === "authorization_code") {
          if (!CODE_RE.test(g.code)) return invalidGrant("The authorization code is invalid, expired or used");
          const r = await d.store.redeemCode(sha256Hex(g.code));
          if (r.kind === "used") {
            const n = r.request.family ? await d.store.revokeFamily(r.request.family, "its authorization code was used twice") : 0;
            log(`[mcp] an authorization code came back from ${ip}: the ${n} tokens it gave are revoked`);
          }
          if (r.kind !== "ok") return invalidGrant("The authorization code is invalid, expired or used");
          const q = r.request;
          if (q.clientId !== g.clientId || q.redirectUri !== g.redirectUri) return invalidGrant("The code was issued to another client or redirect");
          if (!pkceOk(g.verifier, q.codeChallenge)) return invalidGrant("PKCE verification failed");
          if (g.resource !== null && !sameResource(g.resource, q.resource)) return oauthFail({ status: 400, error: "invalid_target", description: "The code was issued for another resource" });
          if (!q.family || !q.decidedBy || !(await ownerStill(q.decidedBy))) return invalidGrant("The person who approved this can't connect Claude any more");
          family = q.family;
          base = { userEmail: q.decidedBy, resource: q.resource, scope: q.scope };
        } else {
          const parsed = parseToken(g.refreshToken);
          const row = parsed?.kind === "refresh" ? await d.store.token(parsed.publicId) : null;
          if (!row || !sameHash(row.hash, sha256Hex(g.refreshToken)) || row.kind !== "refresh") return invalidGrant("The refresh token is invalid");
          if (row.clientId !== g.clientId) return invalidGrant("The refresh token was issued to another client");
          if (row.revokedAt) return invalidGrant("The refresh token was revoked");
          const reuse = async () => {
            const n = await d.store.revokeFamily(row.family, "a used refresh token was presented again");
            log(`[mcp] a used refresh token came back from ${ip}: its connection (${n} tokens) is revoked`);
            return invalidGrant("The refresh token was already used: this connection is revoked, connect again");
          };
          if (row.usedAt) return reuse();
          if (row.expiresAt.getTime() <= now().getTime()) return invalidGrant("The refresh token has expired: connect again");
          if (g.resource !== null && !sameResource(g.resource, row.resource)) return oauthFail({ status: 400, error: "invalid_target", description: "The refresh token was issued for another resource" });
          if (!(await ownerStill(row.userEmail))) return invalidGrant("The person this connection is for can't use it any more");
          if (!(await d.store.useRefresh(row.id))) return reuse();
          family = row.family;
          base = { userEmail: row.userEmail, resource: row.resource, scope: row.scope };
        }
        const access = newToken("access");
        const refresh = newToken("refresh");
        const issued = await d.store.issue({ family, ...base, clientId: g.clientId, access: { publicId: access.publicId, hash: access.hash }, refresh: { publicId: refresh.publicId, hash: refresh.hash } });
        return json(
          200,
          {
            access_token: access.token,
            token_type: "Bearer",
            expires_in: Math.max(1, Math.round((issued.accessExpiresAt.getTime() - now().getTime()) / 1000)),
            refresh_token: refresh.token,
            scope: base.scope,
          },
          { pragma: "no-cache" },
        );
      }),

    /**
     * POST /api/mcp: the allowed addresses, then the bearer (401 with the resource metadata's address without one; a
     * token refused counts against the address), 60 calls a minute per token, the body (64 KB, one JSON-RPC message),
     * then the SDK: the 2026-07-28 revision, or a 2025 one statelessly; JSON answers either way.
     */
    mcp: (req: Request) =>
      guarded(async () => {
        if (!enabled()) return notFound();
        const seen = clientAddressOf(req.headers);
        if (!fromAllowed(seen, allowed.entries)) {
          log(`[mcp] refused: from ${seen ?? "an unknown address"}, not one of the allowed addresses`);
          return rpcError(403, -32001, `This endpoint answers Anthropic's servers only; this request came from ${seen ?? "an address this server couldn't read"}.`);
        }
        const ip = seen ?? "unknown";
        const u = urls(req);
        if (!u) return notConfigured();

        const raw = bearerOf(req.headers);
        const parsed = parseToken(raw);
        const row = parsed?.kind === "access" ? await d.store.token(parsed.publicId) : null;
        // (compared even with no row, so a guess takes as long either way)
        const matches = sameHash(row?.hash, raw ? sha256Hex(raw) : "");
        let why: string | null = !raw ? "none" : !row || !matches ? "unknown" : tokenRefusal(row, "access", u.resource, now());
        if (row && matches && !why) {
          const client = await d.store.client(row.clientId);
          if (!client || client.revokedAt) why = "client revoked";
          else if (!(await ownerStill(row.userEmail))) why = "not the owner";
        }
        if (why || !row) {
          const headers = { "www-authenticate": challenge(u.resourceMetadata, !!raw) };
          if (raw) {
            const key = `mcp-bad:${ip}`;
            if (!d.limiters.badBearer.take(key, BAD_BEARER_LIMIT)) return json(429, { error: "rate_limited", error_description: "Too many refused tokens from this address. Try again later." }, retryAfter(d.limiters.badBearer, key, BAD_BEARER_LIMIT));
            log(`[mcp] token refused from ${ip}: ${why}`);
          }
          return json(401, { error: raw ? "invalid_token" : "unauthorized", error_description: raw ? "The access token is invalid or expired." : "Connect with OAuth: see the resource metadata." }, headers);
        }

        const text = await cappedText(req, MCP_LIMITS.bodyBytes);
        if (text === null) return rpcError(413, -32600, `A request is ${MCP_LIMITS.bodyBytes} bytes at most.`);
        if (!/^application\/json\b/i.test(req.headers.get("content-type") ?? "")) return rpcError(415, -32600, "Send application/json.");
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          return rpcError(400, -32700, "Parse error: the body isn't JSON.");
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) return rpcError(400, -32600, "One JSON-RPC message a request (no batches).");
        const msg = body as { method?: unknown; params?: { name?: unknown; arguments?: unknown } };
        const method = typeof msg.method === "string" ? msg.method.slice(0, 64) : "(none)";

        const callKey = `mcp-calls:${row.id}`;
        if (!d.limiters.calls.take(callKey, CALL_LIMIT)) {
          const tool = method === "tools/call" && typeof msg.params?.name === "string" ? msg.params.name.slice(0, 64) : null;
          await d.store
            .audit({ tokenId: row.id, clientId: row.clientId, address: seen, method, tool, arguments: tool ? auditArgs(msg.params?.arguments) : null, outcome: "limited", spoken: null, ms: 0 })
            .catch(() => {});
          return rpcError(429, -32000, `${MCP_LIMITS.callsPerMinute} calls a minute at most.`, retryAfter(d.limiters.calls, callKey, CALL_LIMIT));
        }
        await d.store.touch(row.id).catch(() => {});

        // (the JSON-RPC id and the token's family make a write tool's call key: Claude retrying a call posts once)
        const rpcId = typeof (body as { id?: unknown }).id === "string" || typeof (body as { id?: unknown }).id === "number" ? String((body as { id: string | number }).id).slice(0, 100) : null;
        const scopes = row.scope.split(" ").filter(Boolean);
        const caller: Caller = { tokenId: row.id, clientId: row.clientId, email: row.userEmail, address: seen, family: row.family, scopes, rpcId };
        const chiefPage = `${u.origin}${d.basePath}/chief`;
        const authInfo: AuthInfo = { token: `mcp_at_${row.publicId}`, clientId: row.clientId, scopes: scopes.filter((x) => x !== "offline_access"), expiresAt: Math.floor(row.expiresAt.getTime() / 1000), resource: new URL(u.resource), extra: { caller, chiefPage } };
        const res = (await isLegacyRequest(req, body)) ? await legacy(req, body, authInfo, caller, chiefPage) : await modernHandler().fetch(req, { authInfo, parsedBody: body });
        const headers = new Headers(res.headers);
        headers.set("cache-control", "no-store");
        return new Response(res.body, { status: res.status, headers });
      }),

    /** GET, DELETE and the rest on /api/mcp: POST only (no SSE stream, no sessions). */
    methodNotAllowed: async () => (enabled() ? rpcError(405, -32000, "Method not allowed: POST only.", { allow: "POST" }) : notFound()),
  };
}

export type McpApi = ReturnType<typeof mcpApi>;
