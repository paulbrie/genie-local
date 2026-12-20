import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import {
  allowedFromOf,
  ANTHROPIC_RANGES,
  auditArgs,
  authServerMetadata,
  bearerOf,
  canWrite,
  challenge,
  checkAuthorize,
  CLAUDE_CALLBACK,
  consentRefusal,
  fromAllowed,
  mcpEnabled,
  newClientId,
  newCode,
  newRequestId,
  newToken,
  parseToken,
  parseTokenForm,
  pkceOk,
  publicOrigin,
  redirectAllowed,
  resourceMetadata,
  s256,
  sameResource,
  scopesOf,
  signInReturn,
  tokenRefusal,
  urlsOf,
  withParams,
  type ClientRow,
} from "./core";

const URLS = urlsOf("https://box.example.com", "/admin");
const CLIENT: ClientRow = { clientId: newClientId(), name: "Claude", redirectUris: [CLAUDE_CALLBACK], revokedAt: null };
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = s256(VERIFIER);

const authorizeParams = (over: Record<string, string | null> = {}) => {
  const base: Record<string, string | null> = {
    response_type: "code",
    client_id: CLIENT.clientId,
    redirect_uri: CLAUDE_CALLBACK,
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    state: "xyz",
    scope: "factory offline_access",
    resource: URLS.resource,
    ...over,
  };
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(base)) if (v !== null) p.set(k, v);
  return p;
};

describe("PKCE (S256 only)", () => {
  it("RFC 7636's own example", () => {
    assert.equal(s256(VERIFIER), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    assert.equal(pkceOk(VERIFIER, CHALLENGE), true);
  });

  it("a wrong verifier, a short one, one with other characters, or a malformed challenge: no", () => {
    assert.equal(pkceOk(`${VERIFIER.slice(0, -1)}Y`, CHALLENGE), false);
    assert.equal(pkceOk("short", s256("short")), false);
    assert.equal(pkceOk(`${VERIFIER}!`, s256(`${VERIFIER}!`)), false);
    assert.equal(pkceOk(VERIFIER, "plain"), false);
    // plain (the verifier as its own challenge) is never taken
    assert.equal(pkceOk(VERIFIER, VERIFIER), false);
  });
});

describe("redirect URIs", () => {
  it("exactly a registered one", () => {
    assert.equal(redirectAllowed(CLAUDE_CALLBACK, [CLAUDE_CALLBACK], false), true);
    for (const u of [`${CLAUDE_CALLBACK}/`, `${CLAUDE_CALLBACK}?x=1`, "https://claude.ai/api/mcp/auth_callback#x", "https://CLAUDE.ai/api/mcp/auth_callback", "https://claude.ai.evil.com/api/mcp/auth_callback", "http://claude.ai/api/mcp/auth_callback"]) {
      assert.equal(redirectAllowed(u, [CLAUDE_CALLBACK], false), false, u);
    }
  });

  it("loopback, any port, only on a test instance", () => {
    for (const u of ["http://127.0.0.1:6274/oauth/callback", "http://localhost:33418/callback", "http://[::1]:9/cb"]) {
      assert.equal(redirectAllowed(u, [CLAUDE_CALLBACK], true), true, u);
      assert.equal(redirectAllowed(u, [CLAUDE_CALLBACK], false), false, u);
    }
    for (const u of ["https://127.0.0.1/cb", "http://127.0.0.2/cb", "http://user:pw@127.0.0.1/cb", "http://127.0.0.1/cb#f", "http://localhost.evil.com/cb"]) {
      assert.equal(redirectAllowed(u, [CLAUDE_CALLBACK], true), false, u);
    }
  });

  it("parameters are added to the redirect's own query", () => {
    assert.equal(withParams("https://a.example/cb?x=1", { code: "c", state: null, iss: "https://i" }), "https://a.example/cb?x=1&code=c&iss=https%3A%2F%2Fi");
  });
});

describe("the authorization request", () => {
  it("a good one", () => {
    const c = checkAuthorize(authorizeParams(), CLIENT, URLS.resource, false);
    assert.ok(c.ok);
    assert.deepEqual(c.value, { clientId: CLIENT.clientId, redirectUri: CLAUDE_CALLBACK, state: "xyz", codeChallenge: CHALLENGE, scope: ["factory", "offline_access"], resource: URLS.resource });
  });

  it("an unknown or revoked client, or a redirect not allowed: shown here, never sent back", () => {
    for (const [p, client] of [
      [authorizeParams(), null],
      [authorizeParams(), { ...CLIENT, revokedAt: new Date() }],
      [authorizeParams({ client_id: null }), CLIENT],
      [authorizeParams({ redirect_uri: "https://evil.example/cb" }), CLIENT],
      [authorizeParams({ redirect_uri: null }), CLIENT],
    ] as const) {
      const c = checkAuthorize(p, client, URLS.resource, false);
      assert.ok(!c.ok && "show" in c);
    }
    const dup = authorizeParams();
    dup.append("redirect_uri", "https://evil.example/cb");
    const c = checkAuthorize(dup, CLIENT, URLS.resource, false);
    assert.ok(!c.ok && "show" in c);
  });

  it("the rest goes back to the client with an error and its state", () => {
    const cases: [Record<string, string | null>, string][] = [
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ code_challenge: null }, "invalid_request"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge_method: null }, "invalid_request"],
      [{ scope: "factory openid" }, "invalid_scope"],
      [{ resource: "https://box.example.com/admin/api/other" }, "invalid_target"],
      [{ resource: "https://elsewhere.example.com/admin/api/mcp" }, "invalid_target"],
      [{ state: "x".repeat(1025) }, "invalid_request"],
    ];
    for (const [over, error] of cases) {
      const c = checkAuthorize(authorizeParams(over), CLIENT, URLS.resource, false);
      assert.ok(!c.ok && "redirect" in c, JSON.stringify(over));
      assert.equal(c.error, error, JSON.stringify(over));
      assert.equal(c.redirect, CLAUDE_CALLBACK);
    }
  });

  it("the resource: absent is ours; ours with an uppercase host or a trailing slash is ours", () => {
    for (const r of [null, "https://BOX.example.com/admin/api/mcp", "https://box.example.com/admin/api/mcp/"]) {
      const c = checkAuthorize(authorizeParams({ resource: r }), CLIENT, URLS.resource, false);
      assert.ok(c.ok, String(r));
      assert.equal(c.value.resource, URLS.resource);
    }
    assert.equal(sameResource("https://box.example.com/admin/api/mcp?x=1", URLS.resource), false);
    assert.equal(sameResource("http://box.example.com/admin/api/mcp", URLS.resource), false);
  });

  it("scopes: factory always; factory:write when asked or when no resource scope is named; offline_access when asked; anything else refused", () => {
    assert.deepEqual(scopesOf(null), ["factory", "factory:write"]);
    assert.deepEqual(scopesOf("offline_access"), ["factory", "factory:write", "offline_access"]);
    assert.deepEqual(scopesOf("factory factory:write offline_access"), ["factory", "factory:write", "offline_access"]);
    assert.deepEqual(scopesOf("factory:write"), ["factory", "factory:write"]);
    // (asked for reading only, as step 1's clients did: reading only)
    assert.deepEqual(scopesOf("factory offline_access"), ["factory", "offline_access"]);
    assert.equal(scopesOf("factory admin"), null);
    assert.equal(scopesOf("factory:admin"), null);
    assert.equal(canWrite("factory factory:write"), true);
    assert.equal(canWrite("factory"), false);
    assert.equal(canWrite(["factory", "offline_access"]), false);
  });
});

describe("the token request's form", () => {
  const form = (o: Record<string, string>) => new URLSearchParams(o);

  it("authorization_code and refresh_token", () => {
    const a = parseTokenForm(form({ grant_type: "authorization_code", code: "c", redirect_uri: CLAUDE_CALLBACK, client_id: CLIENT.clientId, code_verifier: VERIFIER, resource: URLS.resource }));
    assert.ok(a.ok && a.value.grant === "authorization_code" && a.value.resource === URLS.resource);
    const r = parseTokenForm(form({ grant_type: "refresh_token", refresh_token: "r", client_id: CLIENT.clientId }));
    assert.ok(r.ok && r.value.grant === "refresh_token" && r.value.resource === null);
  });

  it("refused: no client, a secret, another grant, a part missing, a repeated parameter", () => {
    const cases: [URLSearchParams, string][] = [
      [form({ grant_type: "authorization_code", code: "c", redirect_uri: "r", code_verifier: VERIFIER }), "invalid_client"],
      [form({ grant_type: "authorization_code", code: "c", redirect_uri: "r", code_verifier: VERIFIER, client_id: CLIENT.clientId, client_secret: "s" }), "invalid_client"],
      [form({ grant_type: "client_credentials", client_id: CLIENT.clientId }), "unsupported_grant_type"],
      [form({ grant_type: "authorization_code", code: "c", client_id: CLIENT.clientId }), "invalid_request"],
      [form({ grant_type: "refresh_token", client_id: CLIENT.clientId }), "invalid_request"],
    ];
    for (const [f, error] of cases) {
      const p = parseTokenForm(f);
      assert.ok(!p.ok);
      assert.equal(p.failure.error, error, f.toString());
    }
    const dup = form({ grant_type: "refresh_token", refresh_token: "r", client_id: CLIENT.clientId });
    dup.append("refresh_token", "s");
    const p = parseTokenForm(dup);
    assert.ok(!p.ok && p.failure.error === "invalid_request");
  });
});

describe("tokens and identifiers", () => {
  it("shapes: an access and a refresh token, parsed back to their id; only the hash is kept", () => {
    const a = newToken("access");
    const r = newToken("refresh");
    assert.match(a.token, /^mcp_at_[a-z2-7]{12}_[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(parseToken(a.token), { kind: "access", publicId: a.publicId });
    assert.deepEqual(parseToken(r.token), { kind: "refresh", publicId: r.publicId });
    assert.equal(a.hash, createHash("sha256").update(a.token).digest("hex"));
    assert.ok(!a.hash.includes(a.token));
    assert.equal(parseToken("spk_aaaaaaaa_x"), null);
    assert.equal(parseToken(`${a.token}x`), null);
    assert.match(newClientId(), /^mcpc_[a-z2-7]{16}$/);
    assert.match(newRequestId(), /^ar_[A-Za-z0-9_-]{32}$/);
    assert.match(newCode(), /^mcp_ac_[A-Za-z0-9_-]{43}$/);
  });

  it("the bearer: the Authorization header only", () => {
    assert.equal(bearerOf(new Headers({ authorization: "Bearer abc" })), "abc");
    assert.equal(bearerOf(new Headers({ authorization: "bearer abc" })), "abc");
    assert.equal(bearerOf(new Headers({ "x-api-key": "abc" })), null);
    assert.equal(bearerOf(new Headers({ authorization: "Basic abc" })), null);
    assert.equal(bearerOf(new Headers({ authorization: "Bearer a b" })), null);
  });

  it("a token at the resource: its kind, revoked, expired, another audience, no scope", () => {
    const now = new Date("2026-12-18T12:00:00Z");
    const ok = { kind: "access" as const, expiresAt: new Date(now.getTime() + 1000), revokedAt: null, resource: URLS.resource, scope: "factory offline_access" };
    assert.equal(tokenRefusal(ok, "access", URLS.resource, now), null);
    assert.equal(tokenRefusal({ ...ok, kind: "refresh" }, "access", URLS.resource, now), "kind");
    assert.equal(tokenRefusal({ ...ok, revokedAt: now }, "access", URLS.resource, now), "revoked");
    assert.equal(tokenRefusal({ ...ok, expiresAt: now }, "access", URLS.resource, now), "expired");
    assert.equal(tokenRefusal({ ...ok, resource: "https://other.example.com/admin/api/mcp" }, "access", URLS.resource, now), "audience");
    assert.equal(tokenRefusal(ok, "access", urlsOf("https://box.example.com", "/admin-dev").resource, now), "audience");
    assert.equal(tokenRefusal({ ...ok, scope: "offline_access" }, "access", URLS.resource, now), "scope");
  });
});

describe("the 401's challenge", () => {
  it("the resource metadata's address and the scope; invalid_token only when a token was sent", () => {
    assert.equal(challenge(URLS.resourceMetadata, false), 'Bearer resource_metadata="https://box.example.com/admin/api/mcp/resource-metadata", scope="factory factory:write"');
    const h = challenge(URLS.resourceMetadata, true);
    assert.match(h, /^Bearer resource_metadata="https:\/\/box\.example\.com\/admin\/api\/mcp\/resource-metadata", scope="factory factory:write", error="invalid_token", error_description="[^"]+"$/);
  });
});

describe("addresses and switches", () => {
  it("public origin: MCP_PUBLIC_ORIGIN, else the request's host among APP_PUBLIC_HOSTS, else the first", () => {
    assert.equal(publicOrigin({ APP_PUBLIC_HOSTS: "a.example.com, b.example.com" }, "B.example.com"), "https://b.example.com");
    assert.equal(publicOrigin({ APP_PUBLIC_HOSTS: "a.example.com,b.example.com" }, "evil.example"), "https://a.example.com");
    assert.equal(publicOrigin({ APP_PUBLIC_HOSTS: "" }, "a.example.com"), null);
    assert.equal(publicOrigin({ MCP_PUBLIC_ORIGIN: "http://127.0.0.1:8099", APP_PUBLIC_HOSTS: "a.example.com" }, null), "http://127.0.0.1:8099");
    assert.equal(publicOrigin({ MCP_PUBLIC_ORIGIN: "http://box.example.com" }, null), null);
    assert.equal(publicOrigin({ MCP_PUBLIC_ORIGIN: "https://box.example.com/admin" }, null), null);
    assert.equal(publicOrigin({ MCP_PUBLIC_ORIGIN: "https://box.example.com" }, null), "https://box.example.com");
  });

  it("the URLs, under the basePath", () => {
    assert.deepEqual(URLS, {
      origin: "https://box.example.com",
      resource: "https://box.example.com/admin/api/mcp",
      resourceMetadata: "https://box.example.com/admin/api/mcp/resource-metadata",
      issuer: "https://box.example.com/admin/api/oauth",
      authorize: "https://box.example.com/admin/api/oauth/authorize",
      token: "https://box.example.com/admin/api/oauth/token",
      jwks: "https://box.example.com/admin/api/oauth/jwks",
    });
  });

  it("allowed addresses: Anthropic's ranges by default, MCP_ALLOWED_FROM instead, nothing valid is nothing", () => {
    const def = allowedFromOf(undefined);
    assert.deepEqual(def.entries, [...ANTHROPIC_RANGES]);
    assert.equal(fromAllowed("160.79.105.17", def.entries), true);
    assert.equal(fromAllowed("153.61.216.4", def.entries), true);
    assert.equal(fromAllowed("153.61.208.4", def.entries), false);
    assert.equal(fromAllowed("203.0.113.9", def.entries), false);
    assert.equal(fromAllowed(null, def.entries), false);
    const set = allowedFromOf("127.0.0.1, ::1 bogus");
    assert.deepEqual(set.entries, ["127.0.0.1", "::1"]);
    assert.equal(set.errors.length, 1);
    assert.equal(fromAllowed("::ffff:127.0.0.1", set.entries), true);
    assert.deepEqual(allowedFromOf("bogus").entries, []);
    assert.equal(fromAllowed("127.0.0.1", allowedFromOf("bogus").entries), false);
  });

  it("on in production, on a test instance with MCP_ON_DEV=1, off with MCP=off", () => {
    assert.equal(mcpEnabled({ NODE_ENV: "production" }), true);
    assert.equal(mcpEnabled({ NODE_ENV: "development" }), false);
    assert.equal(mcpEnabled({ MCP_ON_DEV: "1" }), true);
    assert.equal(mcpEnabled({ NODE_ENV: "production", MCP: "off" }), false);
  });
});

describe("the metadata documents", () => {
  it("the resource's: our resource, one authorization server, factory and factory:write (never offline_access)", () => {
    assert.deepEqual(resourceMetadata(URLS), { resource: URLS.resource, authorization_servers: [URLS.issuer], scopes_supported: ["factory", "factory:write"], bearer_methods_supported: ["header"], resource_name: "Spiridush factory" });
  });

  it("the authorization server's: S256, iss, a public client, no registration endpoint; the OIDC form adds its three fields", () => {
    const m = authServerMetadata(URLS);
    assert.equal(m.issuer, URLS.issuer);
    assert.deepEqual(m.code_challenge_methods_supported, ["S256"]);
    assert.equal(m.authorization_response_iss_parameter_supported, true);
    assert.deepEqual(m.token_endpoint_auth_methods_supported, ["none"]);
    assert.deepEqual(m.scopes_supported, ["factory", "factory:write", "offline_access"]);
    assert.ok(!("registration_endpoint" in m) && !("client_id_metadata_document_supported" in m) && !("jwks_uri" in m));
    const o = authServerMetadata(URLS, true) as Record<string, unknown>;
    assert.equal(o.jwks_uri, URLS.jwks);
    assert.deepEqual(o.subject_types_supported, ["public"]);
    assert.deepEqual(o.id_token_signing_alg_values_supported, ["RS256"]);
  });
});

describe("the consent page's owner rule", () => {
  const owner = "paul@example.com";
  it("only the owner, signed in with Genie, an admin", () => {
    assert.equal(consentRefusal({ subject: "user:paul@example.com", admin: true }, owner), null);
    assert.equal(consentRefusal({ subject: "user:Paul@Example.com", admin: true }, owner), null);
  });

  it("anyone else is told why, in words", () => {
    assert.match(consentRefusal(null, owner)!, /aren't signed in/);
    assert.match(consentRefusal({ subject: "user:paul@example.com", admin: true }, null)!, /owner set/);
    assert.match(consentRefusal({ subject: "admin", admin: true }, owner)!, /shared password login/);
    assert.match(consentRefusal({ subject: "user:ana@example.com", admin: true }, owner)!, /signed in as ana@example.com/);
    assert.match(consentRefusal({ subject: "user:paul@example.com", admin: false }, owner)!, /isn't an admin/);
  });

  it("Sign in with Genie comes back only to a consent page", () => {
    const p = `/oauth/consent/${newRequestId()}`;
    assert.equal(signInReturn(p), p);
    for (const x of [null, "", "/", "/db", "//evil.example/x", "/oauth/consent/../db", `${p}/x`, `https://evil.example${p}`, "/oauth/consent/ar_short"]) assert.equal(signInReturn(x), null, String(x));
  });
});

describe("the audit's arguments", () => {
  it("JSON, capped, secrets and tokens masked", () => {
    assert.equal(auditArgs({ waiting_only: true }), '{"waiting_only":true}');
    assert.equal(auditArgs(undefined), "{}");
    const long = auditArgs({ x: "a".repeat(5000) });
    assert.equal(long.length, 2000);
    assert.ok(long.endsWith("…"));
    const masked = auditArgs({ k: "sk-" + "ant-api03-abcdefghijklmnop", t: newToken("access").token });
    assert.ok(!/sk-ant-api03|mcp_at_/.test(masked), masked);
  });
});
