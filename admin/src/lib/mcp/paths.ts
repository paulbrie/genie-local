// The Claude connector's consent page by its path (no imports: the login page and Sign in with Genie's routes use it).
// See AGENTS.md "The Claude connector".

/** The consent page's path for an authorization request (its id is in the path: the proxy's login keeps only the path). */
export const CONSENT_PATH_RE = /^\/oauth\/consent\/ar_[A-Za-z0-9_-]{32}$/;
export const consentPath = (requestId: string) => `/oauth/consent/${requestId}`;

/** `next` as Sign in with Genie keeps it: a consent page's path, or null for anything else (never another page or site). */
export const signInReturn = (next: string | null | undefined): string | null => (next && CONSENT_PATH_RE.test(next) ? next : null);
