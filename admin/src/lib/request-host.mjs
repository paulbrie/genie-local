// The host a request was sent to, and the check that a browser's Origin is this admin's: plain JS so server.mjs (the
// WebSocket handshakes) and the Next code (proxy.ts, the login route, the links the admin hands out) read them alike.
//
// The admin listens on the loopback only, so a request comes through this box's nginx (ft-admin), which sends `Host
// $host` and, since 2026-12-24, `X-Forwarded-Host $host`: one value twice, the name the client addressed (lowercase,
// no port). So Host is the header read here, never X-Forwarded-Host: it has nothing Host hasn't, and where the two
// differ it isn't nginx's. A site written before then passes on whatever a client put in it (and Next only fills it
// in from Host when it's missing), and so does a location with proxy_set_header lines of its own, which inherits
// none of the server's (/vscode-authcheck, the apps' auth_request).

// A name (letters, digits, dots, dashes, underscores) or a bracketed IPv6 address, and maybe a port.
const HOST_RE = /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/;

/** The host a request was sent to: its Host header, lowercase ("name" or "name:port"); "" when none or not a host. */
export function requestHost(host) {
  const v = String((Array.isArray(host) ? host[0] : host) ?? "").trim().toLowerCase();
  return HOST_RE.test(v) ? v : "";
}

/** APP_PUBLIC_HOSTS as a list, lowercase, each as written ("name", or "name:port" for a port that isn't the default). */
export function publicHostsOf(env = process.env) {
  return (env.APP_PUBLIC_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Whether a browser's Origin is this admin's: its host and port are exactly the ones the request was sent to, or
 * exactly one of the public hosts (a port the list doesn't name is another site's). No Origin, "null", or one
 * without a host: false.
 */
export function sameOriginHost(origin, host, publicHosts) {
  if (!origin) return false;
  let h;
  try {
    h = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  if (!h) return false;
  return h === requestHost(host) || publicHosts.includes(h);
}
