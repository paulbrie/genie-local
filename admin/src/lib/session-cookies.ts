// Which cookies a sign-in sets, where, and how they are cleared. Pure (no crypto, no env), so
// session-cookies.test.ts pins it down; the routes and the proxy hand in the tokens (src/lib/session.ts).
//
// The project apps under /projects/* share the admin's origin. The session cookie used to be Path=/, so every
// project's server received it with each request, and could act as the owner on the admin with it. Now:
// - the session (`admin_session`) is set on the admin's own surfaces only: this instance's base path, the other
//   instance's (/admin and /admin-dev: one sign-in covers both, as before) and /vscode (code-server, gated by nginx's
//   auth_request against /api/authcheck with it). A browser never sends it to /projects/…;
// - the projects' gate (`spiridus_gate`, Path=/projects) only says "signed in" to nginx's check for the project apps
//   behind the sign-in (/api/authcheck/projects). It is signed with a key of its own, so it is never a session: the
//   admin, its sockets and /vscode refuse it. A copy on the instance's own base path lets the admin see that a browser
//   has it (a cookie at /projects never comes to /admin); nginx takes it out of every request to a project's server;
// - the session cookie of before (Path=/) is cleared at each sign-in, and by the proxy the first time a browser that
//   still has one comes back (refreshesCookies): nobody is signed out by the change.
// Path isn't a wall inside one origin (RFC 6265 §8.5): a project page's script still reaches /admin with the session
// attached. Only a separate address for the projects ends that; this keeps the cookies out of the projects' servers.

export const SESSION_COOKIE_NAME = "admin_session";
export const GATE_COOKIE = "spiridus_gate";
export const GATE_PATH = "/projects";
/** Where the session cookie was set before: cleared at each sign-in and sign-out. */
export const LEGACY_SESSION_PATH = "/";
/** The admin's surfaces on this host besides the instance's own base path (ft-admin: /admin, /admin-dev, /vscode/). */
export const ADMIN_SURFACES = ["/admin", "/admin-dev", "/vscode"] as const;

const SAFE_PATH = /^\/[A-Za-z0-9._-]+$/;

/**
 * The paths the session cookie is set on: the instance's base path first, then the other surfaces, each once. Throws
 * when the instance's own base path isn't a single safe segment (empty, or nested): it would set no cookie on its own
 * path, and its login would loop. The other surfaces are constants and always pass.
 */
export function sessionPaths(basePath: string): string[] {
  const own = basePath.replace(/\/+$/, "");
  if (!SAFE_PATH.test(own)) {
    throw new Error(`APP_BASE_PATH ${JSON.stringify(basePath)} must be a single path segment such as /admin: the session cookie can't be set on it`);
  }
  return [own, ...ADMIN_SURFACES.filter((p) => p !== own)];
}

export type CookieOpts = { path: string; maxAge: number; secure: boolean };

/** One Set-Cookie value: httpOnly, SameSite=Lax, Secure when the public origin is https. */
export function serializeCookie(name: string, value: string, o: CookieOpts): string {
  return [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${o.path}`,
    `Max-Age=${Math.max(0, Math.floor(o.maxAge))}`,
    "HttpOnly",
    "SameSite=Lax",
    ...(o.secure ? ["Secure"] : []),
  ].join("; ");
}

/** Seconds left until `exp` (ms), never less than 0. */
export function secondsLeft(exp: number, now = Date.now()): number {
  return Math.max(0, Math.floor((exp - now) / 1000));
}

/** The paths the gate is set on: /projects, for nginx's check, and the instance's own base path, for its proxy. */
export function gatePaths(basePath: string): string[] {
  return [GATE_PATH, ...sessionPaths(basePath).slice(0, 1)].filter((p, i, all) => all.indexOf(p) === i);
}

/**
 * The Set-Cookie values of a signed-in browser: the session on each of `sessionPaths` (the instance's own first:
 * the scripts that sign in with the password, cos-tui, boards-mcp, browsers-mcp, take the first Set-Cookie), the
 * one of before cleared, then the projects' gate on `gatePaths`. Each lives `maxAge` seconds, the session's own time
 * left.
 */
export function signInCookies(o: { session: string; gate: string; maxAge: number; secure: boolean; basePath: string }): string[] {
  return [
    ...sessionPaths(o.basePath).map((path) => serializeCookie(SESSION_COOKIE_NAME, o.session, { path, maxAge: o.maxAge, secure: o.secure })),
    serializeCookie(SESSION_COOKIE_NAME, "", { path: LEGACY_SESSION_PATH, maxAge: 0, secure: o.secure }),
    ...gatePaths(o.basePath).map((path) => serializeCookie(GATE_COOKIE, o.gate, { path, maxAge: o.maxAge, secure: o.secure })),
  ];
}

/**
 * The Set-Cookie values that sign a browser out: the session wherever it may be (the old Path=/ too), and the gate
 * wherever either instance may have put it (/projects and each admin surface; clearing one that isn't there is a no-op).
 */
export function signOutCookies(o: { secure: boolean; basePath: string }): string[] {
  const clear = (name: string, path: string) => serializeCookie(name, "", { path, maxAge: 0, secure: o.secure });
  return [
    ...[...sessionPaths(o.basePath), LEGACY_SESSION_PATH].map((path) => clear(SESSION_COOKIE_NAME, path)),
    ...[GATE_PATH, ...sessionPaths(o.basePath)].map((path) => clear(GATE_COOKIE, path)),
  ];
}

/**
 * Add them to a response's headers. Last, after any `res.cookies` call: Next's ResponseCookies keeps one cookie per
 * name and rewrites every Set-Cookie header on each set or delete, which would drop these.
 */
export function appendCookies(headers: Headers, cookies: string[]): void {
  for (const c of cookies) headers.append("Set-Cookie", c);
}

/** nginx's checks (/api/authcheck and /api/authcheck/projects): their answers' headers never reach the browser. */
const AUTHCHECK = "/api/authcheck";

/**
 * Whether the proxy may set a signed-in browser's cookies again here, when the gate on its base path is missing or
 * isn't this session's (a browser signed in before the change, or on the other instance, or again by an older admin):
 * a GET or HEAD the browser makes, not one of nginx's checks. Never a POST: login, logout and the callback set their
 * own. `path` basePath-stripped.
 */
export function refreshesCookies(path: string, method: string): boolean {
  const m = method.toUpperCase();
  if (m !== "GET" && m !== "HEAD") return false;
  return path !== AUTHCHECK && !path.startsWith(`${AUTHCHECK}/`);
}
