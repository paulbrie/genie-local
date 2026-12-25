// CSRF origin check, shared by the proxy (every state-changing request) and the
// login route (which checks it itself so a rejected login is logged with why).

import { publicHostsOf, sameOriginHost } from "@/lib/request-host.mjs";

const PUBLIC_HOSTS = publicHostsOf();

/**
 * A state-changing request must come from this app's own origin. Browsers
 * always send Origin on cross-origin POST/PUT/PATCH/DELETE; requests without it
 * (curl, server-side agents) carry no ambient cookie risk. Its host and port
 * must be exactly the Host the request was sent to, or one of APP_PUBLIC_HOSTS
 * (request-host.mjs: X-Forwarded-Host isn't read).
 */
export function originAllowed(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  return sameOriginHost(origin, req.headers.get("host"), PUBLIC_HOSTS);
}
