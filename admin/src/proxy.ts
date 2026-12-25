import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { recordProxyRequest } from "@/lib/activity";
import { originAllowed } from "@/lib/origin";
import { BARE_HEADER, isConsentPage, isPortalPage, isPublicPath, skipsOriginCheck } from "@/lib/proxy-rules";
import { gateFits, isSecureRequest, readGateToken, readSessionToken, SESSION_COOKIE, signedInCookies, verifySessionToken } from "@/lib/session";
import { appendCookies, GATE_COOKIE, refreshesCookies } from "@/lib/session-cookies";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** On to the app, without a bare-layout header a client sent itself: only the proxy says which page renders bare. */
function bareStripped(req: NextRequest) {
  if (!req.headers.has(BARE_HEADER)) return NextResponse.next();
  const headers = new Headers(req.headers);
  headers.delete(BARE_HEADER);
  return NextResponse.next({ request: { headers } });
}

/**
 * A signed-in browser whose projects' gate (its copy on this instance's base path) is missing or isn't this session's
 * (signed in before the session cookie left Path=/, on the other instance, or again by an older admin): its cookies
 * set again on this answer (session-cookies.ts), the same token, so the same session and nobody signed out; its
 * Path=/ cookie of before cleared, so the projects' servers stop receiving it. Once: the next request carries the gate.
 */
async function withCookiesRefreshed(req: NextRequest, path: string, method: string, token: string | undefined, res: NextResponse) {
  if (!token || !refreshesCookies(path, method)) return res;
  const [session, gate] = await Promise.all([readSessionToken(token), readGateToken(req.cookies.get(GATE_COOKIE)?.value)]);
  if (session && !gateFits(gate, session)) appendCookies(res.headers, await signedInCookies(token, isSecureRequest(req)));
  return res;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// Next 16 "Proxy" (the renamed Middleware). Runs before routes render and gates
// the whole app behind a signed session cookie.
//
// NOTE: with basePath '/admin', proxy sees the basePath-STRIPPED path
// (a request to /admin/db arrives here as '/db', /admin as '/').
export async function proxy(req: NextRequest) {
  const path = req.nextUrl.pathname;

  const method = req.method.toUpperCase();
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  const authed = await verifySessionToken(token);

  // /api/login checks the origin itself, so a blocked login is logged with why;
  // the Sign in with Genie callback is the manager's cross-site POST (proxy-rules.ts).
  if (!SAFE_METHODS.has(method) && !originAllowed(req) && !skipsOriginCheck(path, method)) {
    return NextResponse.json({ error: "forbidden origin" }, { status: 403 });
  }

  // Server Actions can be POSTed to ANY page path (incl. /login), so reject
  // them up front when there's no session. Each action also calls
  // requireAdmin() as defense in depth.
  if (req.headers.has("next-action") && !authed) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // Framework assets + HMR: always allowed. Anchored on purpose — a substring
  // match would let /api/foo/_next/... skip auth.
  if (path.startsWith("/_next/") || path === "/favicon.ico" || path === "/icon.svg") {
    return NextResponse.next();
  }

  // Activity for genie (page views, server actions, mutating /api calls) of
  // signed-in requests, plus the login page itself. Fire and forget: it never
  // throws and isn't awaited.
  if (authed || path === "/login") recordProxyRequest(req, path, method, authed ? (token ?? null) : null);

  // Login page (GET only) + auth endpoints (incl. Sign in with Genie): allowed unauthenticated.
  if (isPublicPath(path, method)) {
    // The portal's page is for people outside: the layout renders it alone, with none of the admin around it.
    if (isPortalPage(path)) {
      const headers = new Headers(req.headers);
      headers.set(BARE_HEADER, "1");
      const res = NextResponse.next({ request: { headers } });
      // framed only by this site and by an extension's page (the Spiridush Portal side panel): never by another website
      res.headers.set("Content-Security-Policy", "frame-ancestors 'self' chrome-extension:");
      return res;
    }
    return bareStripped(req);
  }

  if (authed) {
    // The Claude connector's consent page (src/lib/mcp): drawn alone, and never in a frame, so Approve is the owner's own click.
    if (isConsentPage(path)) {
      const headers = new Headers(req.headers);
      headers.set(BARE_HEADER, "1");
      const res = NextResponse.next({ request: { headers } });
      res.headers.set("Content-Security-Policy", "frame-ancestors 'none'");
      res.headers.set("X-Frame-Options", "DENY");
      return withCookiesRefreshed(req, path, method, token, res);
    }
    return withCookiesRefreshed(req, path, method, token, bareStripped(req));
  }

  // Agent path: the diagrams API accepts a shared key so a server-side agent can
  // create/update diagrams without a browser session. Only enabled when
  // DIAGRAMS_API_KEY is set; the header is compared in constant time.
  const apiKey = process.env.DIAGRAMS_API_KEY;
  if (
    apiKey &&
    path.startsWith("/api/diagrams") &&
    timingSafeEqual(req.headers.get("x-api-key") ?? "", apiKey)
  ) {
    return NextResponse.next();
  }

  // Same for boards: agents read and edit whiteboards with BOARDS_API_KEY.
  const boardsKey = process.env.BOARDS_API_KEY;
  if (
    boardsKey &&
    path.startsWith("/api/boards") &&
    timingSafeEqual(req.headers.get("x-api-key") ?? "", boardsKey)
  ) {
    return NextResponse.next();
  }

  // And for browsers: agents drive the tabs people share through the Spiridush Bridge extension with BROWSERS_API_KEY.
  const browsersKey = process.env.BROWSERS_API_KEY;
  if (
    browsersKey &&
    path.startsWith("/api/browsers") &&
    timingSafeEqual(req.headers.get("x-api-key") ?? "", browsersKey)
  ) {
    return NextResponse.next();
  }

  // API → 401 JSON; pages → redirect to this instance's login page.
  if (path.startsWith("/api/")) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  // Resolve the login URL against the CURRENT request's origin (req.url) rather
  // than a hardcoded host, so the redirect stays on whatever domain the user is
  // on. Use this instance's basePath so the dev instance lands on
  // /admin-dev/login, not prod's /admin/login (basePath is per-instance env).
  // `path` is basePath-stripped.
  const basePath = process.env.APP_BASE_PATH ?? "/admin";
  const loginUrl = new URL(`${basePath}/login`, req.url);
  if (path !== "/") loginUrl.searchParams.set("next", path);
  return NextResponse.redirect(loginUrl);
}
