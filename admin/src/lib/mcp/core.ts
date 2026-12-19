// The Claude connector (a remote MCP server inside the admin, for the owner's Claude app and its voice mode), pure
// (core.test.ts): the limits, the public addresses and the two metadata documents, OAuth 2.1 for one user (a
// pre-registered public client, PKCE S256, the exact redirect, the `resource` bound in the code and the tokens), the
// tokens' shapes (opaque, only their SHA-256 kept), the 401's challenge, the owner rule of the consent page and where
// requests may come from. See AGENTS.md "The Claude connector".

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { addressAllowed, parseAllowEntry, sameHash } from "../peers/core";
import { SECRET_PATTERNS } from "../repo-file-guard";

// ─── Limits ─────────────────────────────────────────────────────────────────

export const MCP_LIMITS = {
  /** a POST to /api/mcp, in bytes (read capped, whatever Content-Length says) */
  bodyBytes: 64 * 1024,
  /** a POST to the token endpoint, in bytes */
  tokenBodyBytes: 8 * 1024,
  /** calls a minute per access token (in memory) */
  callsPerMinute: 60,
  /** bearer tokens presented and refused, per address, in 15 minutes */
  badBearer: 10,
  badBearerWindowMs: 15 * 60_000,
  /** token endpoint calls a minute per address */
  tokenCallsPerMinute: 20,
  /** authorization requests a minute per address */
  authorizePerMinute: 20,
  /** an access token's life, in seconds */
  accessTtlS: 60 * 60,
  /** a refresh token's life from its last use (sliding), in days */
  refreshTtlDays: 60,
  /** an authorization code's life, in seconds */
  codeTtlS: 60,
  /** an authorization request waiting for the owner's consent, in seconds */
  requestTtlS: 10 * 60,
  /** a tool call's arguments as kept in the audit, in characters */
  auditArgsChars: 2000,
  /** how long the audit is kept, in days */
  auditDays: 180,
  /** an OAuth `state`, in characters */
  stateChars: 1024,
  /** a client's name, in characters */
  clientNameChars: 60,
} as const;

/** [how many, within how many ms], as the portal's RateLimiter takes them. */
export const CALL_LIMIT: [number, number] = [MCP_LIMITS.callsPerMinute, 60_000];
export const BAD_BEARER_LIMIT: [number, number] = [MCP_LIMITS.badBearer, MCP_LIMITS.badBearerWindowMs];
export const TOKEN_LIMIT: [number, number] = [MCP_LIMITS.tokenCallsPerMinute, 60_000];
export const AUTHORIZE_LIMIT: [number, number] = [MCP_LIMITS.authorizePerMinute, 60_000];

/**
 * The scopes a token carries: `factory` (read: step 1's tools, every token has it) and `factory:write` (step 2: post
 * messages and open tasks as the owner, never answer a decision). A connection approved before step 2 has `factory`
 * only and its refresh keeps it so: its write tools say to reconnect. `offline_access` is only asked of the
 * authorization server (refresh tokens).
 */
export const SCOPE = "factory";
export const WRITE_SCOPE = "factory:write";
export const RESOURCE_SCOPES = [SCOPE, WRITE_SCOPE] as const;
export const AS_SCOPES = [SCOPE, WRITE_SCOPE, "offline_access"] as const;

// ─── Switches ───────────────────────────────────────────────────────────────

/** On in production (the live admin, /admin), and on a test instance with MCP_ON_DEV=1; MCP=off switches it off. */
export function mcpEnabled(env: { NODE_ENV?: string; MCP_ON_DEV?: string; MCP?: string }): boolean {
  if (env.MCP === "off") return false;
  return env.NODE_ENV === "production" || env.MCP_ON_DEV === "1";
}

/** Loopback redirect URIs (MCP Inspector, a scripted client) are only taken on a test instance. */
export const loopbackRedirectsOk = (env: { MCP_ON_DEV?: string }) => env.MCP_ON_DEV === "1";

// ─── Where requests may come from ───────────────────────────────────────────

/**
 * Anthropic's outbound ranges for connectors (https://platform.claude.com/docs/en/api/ip-addresses, read 2026-12-18:
 * "Connectors" come from 160.79.104.0/21 or 153.61.216.0/21). The MCP endpoint and the token endpoint answer only
 * these unless MCP_ALLOWED_FROM says otherwise; the owner's browser only ever opens /authorize and the consent page.
 */
export const ANTHROPIC_RANGES = ["160.79.104.0/21", "153.61.216.0/21"] as const;

/**
 * MCP_ALLOWED_FROM (addresses or ranges, separated by commas or spaces) or Anthropic's ranges. An entry that isn't an
 * address or a range is left out and said in `errors`; set but with nothing valid, nothing is allowed (fail closed).
 */
export function allowedFromOf(raw: string | undefined): { entries: string[]; errors: string[] } {
  if (raw === undefined || raw.trim() === "") return { entries: [...ANTHROPIC_RANGES], errors: [] };
  const entries: string[] = [];
  const errors: string[] = [];
  for (const part of raw.split(/[\s,]+/).filter(Boolean)) {
    const p = parseAllowEntry(part);
    if ("error" in p) errors.push(p.error);
    else entries.push(p.entry);
  }
  return { entries, errors };
}

/** Whether a request from `address` (clientAddressOf) may reach the MCP and token endpoints. An empty list: none. */
export const fromAllowed = (address: string | null, entries: readonly string[]) => entries.length > 0 && addressAllowed(address, entries);

// ─── Public addresses ───────────────────────────────────────────────────────

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * This server's public origin, as Claude reaches it: MCP_PUBLIC_ORIGIN when set (https, or http on a loopback host for a
 * test instance), else https://<host> for the request's host when it is one of APP_PUBLIC_HOSTS, else the first of
 * them. Null without any: the connector can't name its own address.
 */
export function publicOrigin(env: { MCP_PUBLIC_ORIGIN?: string; APP_PUBLIC_HOSTS?: string }, requestHost: string | null): string | null {
  const set = env.MCP_PUBLIC_ORIGIN?.trim();
  if (set) {
    let u: URL;
    try {
      u = new URL(set);
    } catch {
      return null;
    }
    if (u.username || u.password || (u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) return null;
    if (u.protocol === "https:" || (u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname))) return u.origin;
    return null;
  }
  const hosts = (env.APP_PUBLIC_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => /^[a-z0-9.-]+(?::\d{1,5})?$/.test(h));
  if (!hosts.length) return null;
  const asked = (requestHost ?? "").trim().toLowerCase();
  return `https://${hosts.includes(asked) ? asked : hosts[0]}`;
}

export type McpUrls = {
  origin: string;
  /** the MCP endpoint: the `resource` every token is bound to, the URL typed into Claude */
  resource: string;
  resourceMetadata: string;
  issuer: string;
  authorize: string;
  token: string;
  jwks: string;
};

export function urlsOf(origin: string, basePath: string): McpUrls {
  const base = `${origin}${basePath.replace(/\/$/, "")}`;
  const issuer = `${base}/api/oauth`;
  return {
    origin,
    resource: `${base}/api/mcp`,
    resourceMetadata: `${base}/api/mcp/resource-metadata`,
    issuer,
    authorize: `${issuer}/authorize`,
    token: `${issuer}/token`,
    jwks: `${issuer}/jwks`,
  };
}

/**
 * Whether `given` names the resource `ours` (RFC 8707): scheme and host compared without case (the canonical form is
 * lowercase, and uppercase SHOULD be accepted), the path exactly but for one trailing slash; no query, no fragment.
 */
export function sameResource(given: string, ours: string): boolean {
  let a: URL;
  let b: URL;
  try {
    a = new URL(given);
    b = new URL(ours);
  } catch {
    return false;
  }
  if (a.search || a.hash || a.username || a.password) return false;
  const path = (p: string) => (p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p);
  return a.protocol === b.protocol && a.host.toLowerCase() === b.host.toLowerCase() && path(a.pathname) === path(b.pathname);
}

// ─── The two metadata documents ─────────────────────────────────────────────

/** RFC 9728: what /api/mcp is and who issues its tokens. `offline_access` isn't the resource's (the spec says so). */
export function resourceMetadata(u: McpUrls) {
  return {
    resource: u.resource,
    authorization_servers: [u.issuer],
    scopes_supported: [...RESOURCE_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "Spiridush factory",
  };
}

/**
 * RFC 8414 (and, with `oidc`, the same as an OpenID Connect discovery document): no registration endpoint (one client,
 * made on the server), no CIMD, a public client (`none`), S256 only, `iss` in the authorization response. The OIDC
 * form adds the three fields OpenID Connect Discovery requires (jwks_uri, subject_types_supported,
 * id_token_signing_alg_values_supported): the MCP SDK's client refuses a document at that address without them, and
 * that is the one address of the three a client tries that lands in the admin (the other two are at the host's root).
 * No ID token is ever issued: `openid` isn't a scope here, and the key set is empty.
 */
export function authServerMetadata(u: McpUrls, oidc = false) {
  return {
    issuer: u.issuer,
    authorization_endpoint: u.authorize,
    token_endpoint: u.token,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [...AS_SCOPES],
    authorization_response_iss_parameter_supported: true,
    ...(oidc ? { jwks_uri: u.jwks, subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"] } : {}),
  };
}

/**
 * The 401's challenge (RFC 6750, RFC 9728 §5.1): where the resource's metadata is and the scope to ask; `invalid_token`
 * only when a token was presented (none: no error code, as RFC 6750 §3.1 says).
 */
export function challenge(resourceMetadataUrl: string, presented: boolean): string {
  const parts = [`resource_metadata="${resourceMetadataUrl}"`, `scope="${RESOURCE_SCOPES.join(" ")}"`];
  if (presented) parts.push('error="invalid_token"', 'error_description="The access token is invalid or expired"');
  return `Bearer ${parts.join(", ")}`;
}

// ─── Identifiers and tokens ─────────────────────────────────────────────────

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567"; // 32: a byte % 32 is even

const idOf = (n: number, random: (n: number) => Buffer) => Array.from(random(n), (b) => ID_ALPHABET[b % 32]).join("");

export const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");

/** `mcp_at_<12>_<43>` (access) and `mcp_rt_<12>_<43>` (refresh): the id finds the row, only the SHA-256 is kept. */
export const TOKEN_RE = /^mcp_(at|rt)_([a-z2-7]{12})_([A-Za-z0-9_-]{43})$/;
export type TokenKind = "access" | "refresh";

export function newToken(kind: TokenKind, random: (n: number) => Buffer = randomBytes): { publicId: string; token: string; hash: string } {
  const publicId = idOf(12, random);
  const token = `mcp_${kind === "access" ? "at" : "rt"}_${publicId}_${random(32).toString("base64url")}`;
  return { publicId, token, hash: sha256Hex(token) };
}

export function parseToken(raw: string | null | undefined): { kind: TokenKind; publicId: string } | null {
  const m = TOKEN_RE.exec(raw ?? "");
  return m ? { kind: m[1] === "at" ? "access" : "refresh", publicId: m[2] } : null;
}

/** A client id: `mcpc_<16>`, printed by `mcp client create` and typed into Claude's dialog. */
export const CLIENT_ID_RE = /^mcpc_[a-z2-7]{16}$/;
export const newClientId = (random: (n: number) => Buffer = randomBytes) => `mcpc_${idOf(16, random)}`;

/** An authorization request's id, in the consent page's path (the proxy's login keeps only the path in `next`). */
export const REQUEST_ID_RE = /^ar_[A-Za-z0-9_-]{32}$/;
export const newRequestId = (random: (n: number) => Buffer = randomBytes) => `ar_${random(24).toString("base64url")}`;

/** An authorization code: `mcp_ac_<43>`, one use, 60 s; only its SHA-256 kept. */
export const CODE_RE = /^mcp_ac_[A-Za-z0-9_-]{43}$/;
export const newCode = (random: (n: number) => Buffer = randomBytes) => `mcp_ac_${random(32).toString("base64url")}`;

/** The tokens issued from one consent, rotated together, revoked together. */
export const newFamily = (random: (n: number) => Buffer = randomBytes) => `fam_${idOf(16, random)}`;

/** The token in `Authorization: Bearer …`: the header only, never the query or another header. */
export function bearerOf(headers: Headers): string | null {
  const m = /^Bearer[ \t]+(\S{1,200})[ \t]*$/i.exec(headers.get("authorization") ?? "");
  return m ? m[1] : null;
}

/** Two equal strings, in constant time (a different length answers at once: lengths here are fixed by their shapes). */
export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Two SHA-256 hex digests in constant time; a missing one compared with a dummy, so it takes as long (peers' own). */
export { sameHash };

// ─── PKCE ───────────────────────────────────────────────────────────────────

export const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
export const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

/** RFC 7636 S256: base64url(SHA-256(verifier)). */
export const s256 = (verifier: string) => createHash("sha256").update(verifier, "ascii").digest("base64url");

/** The verifier matches the challenge stored with the code (S256 only; compared in constant time). */
export function pkceOk(verifier: string, challengeStored: string): boolean {
  if (!VERIFIER_RE.test(verifier) || !CHALLENGE_RE.test(challengeStored)) return false;
  return sameSecret(s256(verifier), challengeStored);
}

// ─── Redirect URIs ──────────────────────────────────────────────────────────

/** Claude's callback (claude.ai on the web, Desktop, mobile): the one redirect a client made by the CLI has. */
export const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";

/**
 * A redirect URI as asked: exactly one of the client's (string equality), or, on a test instance only, an http URI on a
 * loopback host with any port (RFC 8252 §7.3), no credentials, no fragment.
 */
export function redirectAllowed(uri: string, registered: readonly string[], loopbackOk: boolean): boolean {
  if (registered.includes(uri)) return true;
  if (!loopbackOk) return false;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  return u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname) && !u.username && !u.password && !u.hash;
}

/** The host a redirect goes to, shown in clear on the consent page. */
export function redirectHost(uri: string): string {
  try {
    return new URL(uri).host;
  } catch {
    return "an unknown address";
  }
}

/** `uri` with these parameters added (it may hold a query of its own). */
export function withParams(uri: string, params: Record<string, string | null | undefined>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}

// ─── The authorization request ──────────────────────────────────────────────

export type ClientRow = { clientId: string; name: string; redirectUris: string[]; revokedAt: Date | null };

export type AuthorizeInput = { clientId: string; redirectUri: string; state: string | null; codeChallenge: string; scope: string[]; resource: string };

export type AuthorizeCheck =
  | { ok: true; value: AuthorizeInput }
  /** the client or its redirect can't be trusted: shown on our page, never sent anywhere (RFC 6749 §4.1.2.1) */
  | { ok: false; show: string }
  /** anything else: back to the client's redirect with the error */
  | { ok: false; redirect: string; error: string; description: string; state: string | null };

const once = (p: URLSearchParams, k: string): string | null | "dup" => {
  const all = p.getAll(k);
  return all.length > 1 ? "dup" : (all[0] ?? null);
};

/**
 * The scopes asked (space-separated), as granted: `factory` always; `factory:write` when asked, or when no resource
 * scope is named at all (what the 401's challenge and the resource's metadata offer: a client asking nothing gets what
 * the consent page names); `offline_access` when asked. Anything else is refused.
 */
export function scopesOf(raw: string | null): string[] | null {
  const asked = (raw ?? "").split(" ").filter(Boolean);
  if (asked.some((s) => !(AS_SCOPES as readonly string[]).includes(s))) return null;
  const write = asked.includes(WRITE_SCOPE) || !asked.some((s) => (RESOURCE_SCOPES as readonly string[]).includes(s));
  return [SCOPE, ...(write ? [WRITE_SCOPE] : []), ...(asked.includes("offline_access") ? ["offline_access"] : [])];
}

/** Whether a token's scope (as stored, space-separated) lets the write tools act. */
export const canWrite = (scope: string | readonly string[]) => (typeof scope === "string" ? scope.split(" ") : scope).includes(WRITE_SCOPE);

/** GET /authorize's parameters checked against the client (null: no such client) and this server's resource. */
export function checkAuthorize(p: URLSearchParams, client: ClientRow | null, ourResource: string, loopbackOk: boolean): AuthorizeCheck {
  const clientId = once(p, "client_id");
  if (!clientId || clientId === "dup") return { ok: false, show: "This sign-in link has no valid client_id. Start again from Claude." };
  if (!client || client.revokedAt) return { ok: false, show: "This connector's client id isn't known on this server (or was revoked). Check the client id typed into Claude: npm run mcp -- client list." };
  const redirectUri = once(p, "redirect_uri");
  if (!redirectUri || redirectUri === "dup" || !redirectAllowed(redirectUri, client.redirectUris, loopbackOk)) {
    return { ok: false, show: "This sign-in link asks to send you back to an address this client isn't allowed to use, so it was stopped here." };
  }
  const state = once(p, "state");
  const back = (error: string, description: string): AuthorizeCheck => ({ ok: false, redirect: redirectUri, error, description, state: state === "dup" ? null : state });
  if (state === "dup" || (state !== null && state.length > MCP_LIMITS.stateChars)) return back("invalid_request", "state is repeated or too long");
  for (const k of ["response_type", "code_challenge", "code_challenge_method", "scope", "resource"]) if (once(p, k) === "dup") return back("invalid_request", `${k} is repeated`);
  if (p.get("response_type") !== "code") return back("unsupported_response_type", "only response_type=code");
  const codeChallenge = p.get("code_challenge");
  if (!codeChallenge || !CHALLENGE_RE.test(codeChallenge)) return back("invalid_request", "PKCE is required: code_challenge (S256)");
  if (p.get("code_challenge_method") !== "S256") return back("invalid_request", "PKCE: code_challenge_method must be S256");
  const scope = scopesOf(p.get("scope"));
  if (!scope) return back("invalid_scope", `scopes offered: ${AS_SCOPES.join(" ")}`);
  const resource = p.get("resource");
  if (resource !== null && !sameResource(resource, ourResource)) return back("invalid_target", "this server issues tokens for its own MCP endpoint only");
  return { ok: true, value: { clientId, redirectUri, state, codeChallenge, scope, resource: ourResource } };
}

// ─── The token request ──────────────────────────────────────────────────────

export type TokenGrant =
  | { grant: "authorization_code"; code: string; redirectUri: string; clientId: string; verifier: string; resource: string | null }
  | { grant: "refresh_token"; refreshToken: string; clientId: string; resource: string | null; scope: string | null };

export type OAuthFailure = { status: 400 | 401; error: string; description: string };

const fail = (error: string, description: string, status: 400 | 401 = 400): { ok: false; failure: OAuthFailure } => ({ ok: false, failure: { status, error, description } });

/** The token endpoint's form, checked (RFC 6749 §4.1.3, §6): a public client, its id in the body. */
export function parseTokenForm(form: URLSearchParams): { ok: true; value: TokenGrant } | { ok: false; failure: OAuthFailure } {
  for (const k of new Set(form.keys())) if (form.getAll(k).length > 1) return fail("invalid_request", `${k} is repeated`);
  const clientId = form.get("client_id");
  if (!clientId || !CLIENT_ID_RE.test(clientId)) return fail("invalid_client", "client_id is missing or unknown", 401);
  if (form.has("client_secret")) return fail("invalid_client", "this client is public: no client_secret", 401);
  const grant = form.get("grant_type");
  if (grant === "authorization_code") {
    const code = form.get("code");
    const redirectUri = form.get("redirect_uri");
    const verifier = form.get("code_verifier");
    if (!code || !redirectUri || !verifier) return fail("invalid_request", "code, redirect_uri and code_verifier are required");
    return { ok: true, value: { grant, code, redirectUri, clientId, verifier, resource: form.get("resource") } };
  }
  if (grant === "refresh_token") {
    const refreshToken = form.get("refresh_token");
    if (!refreshToken) return fail("invalid_request", "refresh_token is required");
    return { ok: true, value: { grant, refreshToken, clientId, resource: form.get("resource"), scope: form.get("scope") } };
  }
  return fail("unsupported_grant_type", "authorization_code or refresh_token");
}

// ─── Tokens at the resource ─────────────────────────────────────────────────

export type TokenRow = {
  id: number;
  publicId: string;
  kind: TokenKind;
  family: string;
  hash: string;
  userEmail: string;
  clientId: string;
  resource: string;
  scope: string;
  createdAt: Date;
  expiresAt: Date;
  usedAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
};

/** Why a token found by its id and hash can't be used at `resource` now, or null. */
export function tokenRefusal(t: Pick<TokenRow, "kind" | "expiresAt" | "revokedAt" | "resource" | "scope">, kind: TokenKind, resource: string, now: Date): string | null {
  if (t.kind !== kind) return "kind";
  if (t.revokedAt) return "revoked";
  if (t.expiresAt.getTime() <= now.getTime()) return "expired";
  if (!sameResource(t.resource, resource)) return "audience";
  if (!t.scope.split(" ").includes(SCOPE)) return "scope";
  return null;
}

// ─── The consent page's rule ────────────────────────────────────────────────

export type ConsentViewer = { subject: string; admin: boolean };

/**
 * Why this person may not connect Claude, in words, or null: only the one owner named with `mcp owner set`, signed in
 * with Genie (a "user:<email>" session) and an admin of this server; never the shared password login.
 */
export function consentRefusal(viewer: ConsentViewer | null, owner: string | null): string | null {
  if (!viewer) return "You aren't signed in to this server.";
  if (!owner) return "No owner is set for the Claude connector on this server yet. On the server: npm run mcp -- owner set <your email>.";
  if (!viewer.subject.startsWith("user:")) return "The shared password login can't connect Claude to this server. Sign out, then sign in with Google (through Genie) as the server's owner.";
  const email = viewer.subject.slice(5).toLowerCase();
  if (email !== owner) return `Only this server's owner may connect Claude to it; you're signed in as ${email}.`;
  if (!viewer.admin) return "Your account isn't an admin of this server any more, so it can't connect Claude.";
  return null;
}

/** The consent page's path, the only one Sign in with Genie brings back to after signing in (genie/start's `next`). */
export { CONSENT_PATH_RE, consentPath, signInReturn } from "./paths";

// ─── The audit ──────────────────────────────────────────────────────────────

/** A call's arguments as kept: JSON, 2,000 characters at most, anything shaped like a secret masked. */
export function auditArgs(args: unknown): string {
  let s: string;
  try {
    s = JSON.stringify(args ?? {}) ?? "{}";
  } catch {
    s = '"(not JSON)"';
  }
  for (const [rx] of SECRET_PATTERNS) s = s.replace(new RegExp(rx.source, rx.flags.includes("g") ? rx.flags : `${rx.flags}g`), "[masked]");
  s = s.replace(/mcp_(?:at|rt|ac)_[A-Za-z0-9_-]+/g, "[masked]");
  return s.length > MCP_LIMITS.auditArgsChars ? `${s.slice(0, MCP_LIMITS.auditArgsChars - 1)}…` : s;
}

/** An OAuth error body (RFC 6749 §5.2). */
export const oauthError = (error: string, description: string) => ({ error, error_description: description });
