import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { GENIE_CALLBACK, isConsentPage, isPeerApi, isPublicPath, PROJECTS_AUTHCHECK, skipsOriginCheck } from "./proxy-rules";

describe("skipsOriginCheck", () => {
  it("lets exactly the Sign in with Genie callback POST through", () => {
    assert.equal(skipsOriginCheck(GENIE_CALLBACK, "POST"), true);
    assert.equal(skipsOriginCheck(GENIE_CALLBACK, "post"), true);
  });

  it("only POST", () => {
    for (const m of ["PUT", "PATCH", "DELETE"]) assert.equal(skipsOriginCheck(GENIE_CALLBACK, m), false);
  });

  it("only that route", () => {
    for (const p of [
      "/api/auth/genie/start",
      "/api/auth/genie/callback/x",
      "/api/auth/genie/callbackx",
      "/api/auth/genie",
      "/api/auth/genie/",
      "/api/boards/1/ops",
      "/api/logout",
      "/login",
      "/",
    ]) {
      assert.equal(skipsOriginCheck(p, "POST"), false, p);
    }
  });

  it("still leaves /api/login to check the origin itself", () => {
    assert.equal(skipsOriginCheck("/api/login", "POST"), true);
  });
});

describe("isPublicPath", () => {
  it("Sign in with Genie routes are public", () => {
    assert.equal(isPublicPath("/api/auth/genie/start", "GET"), true);
    assert.equal(isPublicPath(GENIE_CALLBACK, "POST"), true);
  });

  it("the login page (GET only) and the login / logout routes", () => {
    assert.equal(isPublicPath("/login", "GET"), true);
    assert.equal(isPublicPath("/login", "POST"), false);
    assert.equal(isPublicPath("/api/login", "POST"), true);
    assert.equal(isPublicPath("/api/logout", "POST"), true);
  });

  it("nothing else", () => {
    for (const p of ["/", "/users", "/logins", "/api/auth", "/api/auth/genie", "/api/authcheck", "/api/sessions", "/api/auth-genie/start"]) {
      assert.equal(isPublicPath(p, "GET"), false, p);
    }
  });

  it("the project portal: its page to read, its API (which checks the invitation's token itself)", () => {
    assert.equal(isPublicPath("/portal", "GET"), true);
    assert.equal(isPublicPath("/portal/manifest.webmanifest", "GET"), true);
    assert.equal(isPublicPath("/portal", "POST"), false);
    assert.equal(isPublicPath("/portals", "GET"), false);
    assert.equal(isPublicPath("/api/portal/tickets", "POST"), true);
    assert.equal(isPublicPath("/api/portal", "GET"), false);
    assert.equal(isPublicPath("/api/portal-x/tickets", "GET"), false);
    // a page of this origin, so its POSTs pass the origin check like any other
    assert.equal(skipsOriginCheck("/api/portal/tickets", "POST"), false);
  });

  it("nginx's check for the projects behind the sign-in: exactly it, to read (it checks the gate cookie itself)", () => {
    assert.equal(PROJECTS_AUTHCHECK, "/api/authcheck/projects");
    assert.equal(isPublicPath(PROJECTS_AUTHCHECK, "GET"), true);
    assert.equal(isPublicPath(PROJECTS_AUTHCHECK, "HEAD"), true);
    assert.equal(isPublicPath(PROJECTS_AUTHCHECK, "POST"), false);
    // /vscode's check stays behind the session, and nothing beside it opens
    for (const p of ["/api/authcheck", "/api/authcheck/projects/x", "/api/authcheck/projectsx", "/api/authcheck/project"]) {
      assert.equal(isPublicPath(p, "GET"), false, p);
    }
    assert.equal(skipsOriginCheck(PROJECTS_AUTHCHECK, "GET"), false);
  });
});

describe("the peers' API (src/lib/peers)", () => {
  it("is public and skips the origin check, every method: a key in a header, never a cookie", () => {
    for (const p of ["/api/peer", "/api/peer/messages", "/api/peer/frontier", "/api/peer/frontier/t1/v1/battle", "/api/peer/x"]) {
      for (const m of ["GET", "POST", "DELETE"]) {
        assert.equal(isPublicPath(p, m), true, `${m} ${p}`);
        assert.equal(skipsOriginCheck(p, m), true, `${m} ${p}`);
      }
    }
  });

  it("the Armata bridge's routes are under it (armata.ts): public, past the origin check, their own key the auth", () => {
    for (const p of ["/api/peer/armata", "/api/peer/armata/t1/v1/status", "/api/peer/armata/t1/v1/battle", "/api/peer/armata/t1/v1/battle/fj_x"]) {
      for (const m of ["GET", "POST"]) assert.ok(isPeerApi(p) && isPublicPath(p, m) && skipsOriginCheck(p, m), `${m} ${p}`);
    }
    assert.equal(isPeerApi("/api/peerarmata"), false);
  });

  it("only that prefix", () => {
    for (const p of ["/api/peers", "/api/peer-x", "/api/peerx/messages", "/api/pee", "/peer", "/api/peer_x", "/api/boards/peer"]) {
      assert.equal(isPublicPath(p, "POST"), false, p);
      assert.equal(skipsOriginCheck(p, "POST"), false, p);
    }
  });
});

describe("the Claude connector (src/lib/mcp)", () => {
  it("exactly these are reachable signed out: the MCP endpoint, its metadata, the OAuth endpoints and discovery", () => {
    for (const m of ["POST", "GET", "DELETE"]) assert.equal(isPublicPath("/api/mcp", m), true, m);
    for (const p of [
      "/api/mcp/resource-metadata",
      "/api/oauth/authorize",
      "/api/oauth/jwks",
      "/api/oauth/.well-known/openid-configuration",
      "/api/oauth/.well-known/oauth-authorization-server",
    ]) {
      assert.equal(isPublicPath(p, "GET"), true, p);
      assert.equal(isPublicPath(p, "POST"), false, p);
    }
    assert.equal(isPublicPath("/api/oauth/token", "POST"), true);
    assert.equal(isPublicPath("/api/oauth/token", "GET"), false);
  });

  it("nothing else: the consent page and its POST keep the session; neighbours aren't public", () => {
    for (const p of [
      "/api/oauth/consent/ar_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "/oauth/consent/ar_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "/api/oauth",
      "/api/oauth/register",
      "/api/oauth/.well-known/other",
      "/api/mcp/x",
      "/api/mcp/",
      "/api/mcps",
      "/api/mcp/resource-metadata/x",
      "/api/oauth/token/x",
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-protected-resource",
    ]) {
      for (const m of ["GET", "POST"]) assert.equal(isPublicPath(p, m), false, `${m} ${p}`);
    }
  });

  it("never past the origin check: a browser's foreign Origin gets the proxy's 403", () => {
    for (const p of ["/api/mcp", "/api/oauth/token", "/api/oauth/authorize", "/api/oauth/consent/ar_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]) {
      for (const m of ["POST", "GET", "DELETE"]) assert.equal(skipsOriginCheck(p, m), false, `${m} ${p}`);
    }
  });

  it("the consent page: one segment after /oauth/consent/", () => {
    assert.equal(isConsentPage("/oauth/consent/ar_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), true);
    for (const p of ["/oauth/consent/", "/oauth/consent", "/oauth/consent/a/b", "/oauth/consents/x", "/api/oauth/consent/x"]) assert.equal(isConsentPage(p), false, p);
  });
});
