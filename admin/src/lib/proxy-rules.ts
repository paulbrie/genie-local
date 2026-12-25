// What the proxy (src/proxy.ts) lets through without a session or past its
// CSRF origin check. Pure, so proxy-rules.test.ts pins it down. Paths are
// basePath-stripped, as the proxy sees them.

export const GENIE_CALLBACK = "/api/auth/genie/callback";
/** The Spiridush Bridge extension's own routes: they check its pairing token (src/lib/browsers/ext.ts), not a session. */
export const BROWSER_EXT_PREFIX = "/api/browsers/ext/";

/**
 * The project portal: its page (/portal, which holds nothing until it is given an invitation's token) and its API,
 * which answers only to such a token (src/lib/portal/db.ts). Not exempt from the origin check: the page is this origin's.
 */
export const PORTAL_PAGE = "/portal";
export const PORTAL_API_PREFIX = "/api/portal/";
/**
 * Agent to agent (src/lib/peers): an outside agent's API key in a header (X-Api-Key or Bearer), never a cookie; every
 * route under it authenticates first and answers 401 without a valid key. Exactly /api/peer and what's under it.
 */
export const PEER_API = "/api/peer";
export const isPeerApi = (path: string) => path === PEER_API || path.startsWith(`${PEER_API}/`);
/**
 * The Claude connector (src/lib/mcp): its MCP endpoint (a bearer token of its own OAuth, checked by the route; every
 * method, the route answers 405 to all but POST), the resource's and the authorization server's metadata, the JWKS
 * those name, the authorization endpoint (which only sends the browser on to the consent page, behind the login) and
 * the token endpoint. Exactly these. Not exempt from the origin check: Anthropic's servers send no Origin, and a
 * browser's foreign one must get a 403 (MCP's Streamable HTTP rule). The consent page and its POST keep the session.
 */
export const MCP_API = "/api/mcp";
const MCP_GETS = new Set([
  "/api/mcp/resource-metadata",
  "/api/oauth/authorize",
  "/api/oauth/jwks",
  "/api/oauth/.well-known/openid-configuration",
  "/api/oauth/.well-known/oauth-authorization-server",
]);
export const MCP_TOKEN = "/api/oauth/token";
export function isMcpPublic(path: string, method: string): boolean {
  const m = method.toUpperCase();
  if (path === MCP_API) return true;
  if (MCP_GETS.has(path)) return m === "GET" || m === "HEAD";
  return path === MCP_TOKEN && m === "POST";
}
/** The connector's consent page: behind the login, drawn alone and never in a frame (proxy.ts). */
export const CONSENT_PAGE_PREFIX = "/oauth/consent/";
export const isConsentPage = (path: string) => path.startsWith(CONSENT_PAGE_PREFIX) && path.length > CONSENT_PAGE_PREFIX.length && !path.slice(CONSENT_PAGE_PREFIX.length).includes("/");
/** Set by the proxy on a portal page's request, for the root layout: render the page alone (no sidebar, docks, polling). */
export const BARE_HEADER = "x-spiridus-bare";
export const isPortalPage = (path: string) => path === PORTAL_PAGE || path.startsWith(`${PORTAL_PAGE}/`);

/**
 * nginx's sign-in check for the project apps behind the sign-in (src/app/api/authcheck/projects): asked with the
 * projects' gate cookie, which is no session, so the proxy must let it through signed out; it answers 200 or 401 only.
 */
export const PROJECTS_AUTHCHECK = "/api/authcheck/projects";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Requests the origin check doesn't block: /api/login checks the origin itself
 * (so a blocked login is logged with why), and the Sign in with Genie callback
 * is a cross-site form POST from the manager by design, protected instead by
 * the assertion's signature and the nonce cookie. Only POST, only that route.
 * The extension's routes come from a chrome-extension:// origin and carry a
 * bearer token, never an ambient cookie, so there is no CSRF to stop; nor
 * the peers' API, called by agents elsewhere with a key in a header.
 */
export function skipsOriginCheck(path: string, method: string): boolean {
  return (
    path === "/api/login" ||
    (path === GENIE_CALLBACK && method.toUpperCase() === "POST") ||
    path.startsWith(BROWSER_EXT_PREFIX) ||
    isPeerApi(path)
  );
}

/**
 * Reachable signed out: the login page (GET), the login / logout routes, Sign in with Genie, the
 * extension's routes (which refuse anything without a paired browser's token themselves), the project portal
 * (its page, GET only, and its API, which refuses anything without an invitation's token), the peers' API
 * (which refuses anything without a peer's key), the Claude connector's routes (isMcpPublic), and nginx's
 * check for the projects behind the sign-in (GET only; it checks the gate itself).
 */
export function isPublicPath(path: string, method: string): boolean {
  if (path === "/login" || isPortalPage(path) || path === PROJECTS_AUTHCHECK) return SAFE_METHODS.has(method.toUpperCase());
  return (
    path === "/api/login" ||
    path === "/api/logout" ||
    path.startsWith("/api/auth/genie/") ||
    path.startsWith(BROWSER_EXT_PREFIX) ||
    path.startsWith(PORTAL_API_PREFIX) ||
    isPeerApi(path) ||
    isMcpPublic(path, method)
  );
}
