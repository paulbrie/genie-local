// The pure parts of the WebSocket handshake guard (server/ws-guard.mjs; why it exists: AGENTS.md, "WebSocket
// handshakes"). Chrome opens WebSockets to one IP:port one at a time while a handshake is pending, and every server of
// the owner's shares one public address, so a project's dev server that leaves a handshake unanswered (an upgrade on a
// path it doesn't know: silence; Next 16 refusing an Origin: "Unauthorized" written raw, not HTTP, which nginx passes
// on as HTTP/0.9 and the edge waits on) holds every admin terminal at "Connecting…", on the sibling servers too. nginx
// can't time a handshake out without cutting idle sockets as well (proxy_read_timeout is both), so nginx hands the
// projects' upgrades to the guard, which gives the upstream a few seconds to answer in HTTP and then answers itself.
//
// Plain Node ESM (the guard runs outside Next), with no state: the guard keeps the sockets and the clock.

/** The header nginx names the upstream in: "<port>", or "<port> <prefix>" for an app whose prefix is stripped. */
export const UPSTREAM_HEADER = "x-spiridus-upstream";
/** What the admin asks to know the guard is there, and which one (GET, no upgrade). */
export const HEALTH_PATH = "/__spiridus/ws-guard";
/** A request or answer head longer than this is refused. */
export const MAX_HEAD = 64 * 1024;

const SAFE_PREFIX = /^\/[A-Za-z0-9._/-]*$/;

/** Where a head ends in `buf` (just past its blank line), or -1 while it hasn't. */
export function headEnd(buf) {
  const i = buf.indexOf("\r\n\r\n");
  return i < 0 ? -1 : i + 4;
}

/**
 * A request head (the text up to and with its blank line): its request line and its header lines as written, or null
 * when it isn't one.
 */
export function parseRequestHead(text) {
  const lines = text.split("\r\n");
  const m = /^([A-Z]+) (\S+) (HTTP\/1\.[01])$/.exec(lines[0] ?? "");
  if (!m) return null;
  const headers = lines.slice(1).filter((l) => l !== "");
  if (headers.some((l) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+:/.test(l))) return null;
  return { method: m[1], target: m[2], version: m[3], headers };
}

/** A header's value (the first of that name), or null. */
export function headerValue(headers, name) {
  const lower = name.toLowerCase();
  for (const line of headers) {
    const i = line.indexOf(":");
    if (line.slice(0, i).toLowerCase() === lower) return line.slice(i + 1).trim();
  }
  return null;
}

/** The upstream nginx named: a loopback port, and the prefix to strip (as `proxy_pass http://…/;` does), or null. */
export function parseUpstream(value) {
  const m = /^(\d{1,5})(?: (\S+))?$/.exec(value ?? "");
  if (!m) return null;
  const port = Number(m[1]);
  if (port < 1 || port > 65535) return null;
  const strip = m[2] ?? null;
  if (strip !== null && (!SAFE_PREFIX.test(strip) || strip.includes("..") || strip.endsWith("/") || strip === "")) return null;
  return { port, strip };
}

/**
 * The request target with `prefix` taken off, as nginx's `location /p/ { proxy_pass http://…/; }` sends it
 * ("/projects/rts/ws?x" → "/ws?x"); null when the target isn't under the prefix.
 */
export function stripTarget(target, prefix) {
  if (!prefix) return target;
  if (target === prefix || target.startsWith(`${prefix}?`)) return `/${target.slice(prefix.length)}`;
  if (target.startsWith(`${prefix}/`)) return target.slice(prefix.length);
  return null;
}

/** The head the upstream gets: the same request, its target `target`, without the guard's own header. */
export function upstreamHead(req, target) {
  const lower = `${UPSTREAM_HEADER}:`;
  const headers = req.headers.filter((l) => !l.toLowerCase().startsWith(lower));
  return [`${req.method} ${target} ${req.version}`, ...headers, "", ""].join("\r\n");
}

const HTTP = "HTTP/1.";

/**
 * What the upstream has sent so far, read as the start of an HTTP answer: "more" (not all of its head yet),
 * "not-http" (Next's raw "Unauthorized", anything else that isn't a status line), "too-big", or `{ end, status }`
 * once the head is whole (`end` just past it).
 */
export function readAnswer(buf) {
  const start = buf.subarray(0, HTTP.length).toString("latin1");
  if (!HTTP.startsWith(start)) return "not-http";
  const lineEnd = buf.indexOf("\r\n");
  if (lineEnd >= 0) {
    const m = /^HTTP\/1\.[01] (\d{3})(?: |$)/.exec(buf.subarray(0, lineEnd).toString("latin1"));
    if (!m) return "not-http";
    const end = headEnd(buf);
    if (end >= 0) return { end, status: Number(m[1]) };
  }
  return buf.length > MAX_HEAD ? "too-big" : "more";
}

const REASON = { 200: "OK", 400: "Bad Request", 431: "Request Header Fields Too Large", 502: "Bad Gateway", 504: "Gateway Timeout" };

/** The guard's own answer: a whole HTTP response, then the connection closes. */
export function guardAnswer(status, body, type = "text/plain; charset=utf-8") {
  const text = Buffer.from(body, "utf8");
  return Buffer.concat([
    Buffer.from(
      `HTTP/1.1 ${status} ${REASON[status] ?? "Error"}\r\nContent-Type: ${type}\r\nContent-Length: ${text.length}\r\n` +
        "Cache-Control: no-store\r\nConnection: close\r\nX-Spiridus-Ws-Guard: 1\r\n\r\n",
      "latin1",
    ),
    text,
  ]);
}

/** Why the guard answered, in words (the answer's body, and the log). */
export function failureText(kind, port, ms) {
  switch (kind) {
    case "silent":
      return `The app on port ${port} didn't answer this WebSocket handshake within ${ms} ms (a path it has no socket on?).`;
    case "silent-again":
      return `The app on port ${port} left this WebSocket path unanswered moments ago, and again now within ${ms} ms.`;
    case "not-http":
      return `The app on port ${port} answered this WebSocket handshake with something that isn't HTTP (Next.js refusing the page's Origin writes "Unauthorized": is the public host in its allowedDevOrigins?).`;
    case "too-big":
      return `The app on port ${port} answered with a head over ${MAX_HEAD} bytes.`;
    case "closed":
      return `The app on port ${port} closed the connection without answering the WebSocket handshake.`;
    default:
      return `The app on port ${port} can't be reached (${kind}).`;
  }
}

/** The path a log line or the recent-silence memory names: no query string (it can carry a token). */
export function pathOf(target) {
  const q = target.indexOf("?");
  return q < 0 ? target : target.slice(0, q);
}

/**
 * Whether a handshake to `key` (port and path) is answered at once, without asking the upstream: it went unanswered
 * (timed out) less than `ttlMs` ago. A page whose socket keeps retrying a path nothing answers (an old dev client after
 * a Next upgrade) would otherwise hold the browser's queue a few seconds at every try.
 */
export function recentlySilent(silentAt, key, now, ttlMs) {
  const at = silentAt.get(key);
  if (at === undefined) return false;
  if (ttlMs <= 0 || now - at >= ttlMs) {
    silentAt.delete(key);
    return false;
  }
  return true;
}
