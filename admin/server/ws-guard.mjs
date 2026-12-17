/**
 * The WebSocket handshake guard: every WebSocket handshake to a project's app (/projects/…) comes here from nginx
 * (the generated include, src/lib/nginx-routes.ts), and leaves with an HTTP answer within a few seconds, whatever the
 * app does. Chrome opens WebSockets to one IP:port one at a time while a handshake is pending, and all of the owner's
 * servers share one public address: one handshake left unanswered, in any tab, held every admin terminal at
 * "Connecting…", on the sibling servers too. nginx can't do this itself: its proxy_read_timeout is both the wait for
 * the answer and the idle limit of the open socket.
 *
 * For each handshake: the request goes on to the app nginx named (X-Spiridus-Upstream: "<port>", or "<port>
 * <prefix>" for an app run by a command, whose prefix is stripped here as nginx would have), as it came, less that
 * header. The app's answer passes as soon as its head is whole and HTTP; from then on bytes are copied both ways with
 * no clock of the guard's own (nginx's 300 s idle limit stays the only one, as before). Otherwise the guard answers:
 * 502 when the app writes something that isn't HTTP (Next 16's raw "Unauthorized" for an Origin it refuses) or
 * closes without a word, 504 when it says nothing for WS_GUARD_HANDSHAKE_MS (3 s); and for WS_GUARD_SILENT_TTL_MS
 * (20 s) after that, the same port and path get WS_GUARD_RETRY_MS (300 ms) to answer, so a page retrying a dead path
 * doesn't hold the queue 3 s at every try, and one that came back goes through. GET /__spiridus/ws-guard says which
 * guard this is.
 *
 * Run by the live admin (src/lib/ws-guard.ts), apart from it, so a deploy doesn't cut the apps' sockets: a new
 * version listens beside the old one (SO_REUSEPORT), then tells it (SIGTERM) to stop taking connections; the old one
 * leaves once its last socket has closed. Plain Node, nothing but its core (src/lib/ws-guard-core.mjs).
 *
 * WS_GUARD_PORT (2999, on 127.0.0.1 only), WS_GUARD_VERSION (the admin's hash of these files), WS_GUARD_REPLACES
 * (the pid of the guard it takes over from).
 */
import net from "node:net";

import {
  HEALTH_PATH, MAX_HEAD, UPSTREAM_HEADER, failureText, guardAnswer, headEnd, headerValue, parseRequestHead,
  parseUpstream, pathOf, readAnswer, recentlySilent, stripTarget, upstreamHead,
} from "../src/lib/ws-guard-core.mjs";

const PORT = Number(process.env.WS_GUARD_PORT || 2999);
const HANDSHAKE_MS = Number(process.env.WS_GUARD_HANDSHAKE_MS || 3000);
const SILENT_TTL_MS = Number(process.env.WS_GUARD_SILENT_TTL_MS ?? 20_000);
const RETRY_MS = Math.min(Number(process.env.WS_GUARD_RETRY_MS || 300), HANDSHAKE_MS);
const VERSION = process.env.WS_GUARD_VERSION || "unversioned";
/** nginx writes the whole head at once; a connection that doesn't is dropped. */
const REQUEST_HEAD_MS = 10_000;
/** A guard told to leave goes, at the latest, this long after (an app socket that never ends). */
const DRAIN_MAX_MS = 24 * 3600_000;
const started = new Date().toISOString();

/** Open connections: handshakes under way and sockets passed through. */
let open = 0;
let tunnels = 0;
let draining = false;
/** port + path → when it last went unanswered */
const silentAt = new Map();

// One line per kind of failure, port and path a minute (a page retrying would fill the log), with the count since.
const logged = new Map();
function note(status, kind, port, target, ms) {
  const key = `${kind} ${port} ${pathOf(target)}`;
  const now = Date.now();
  const was = logged.get(key);
  if (was && now - was.at < 60_000) {
    was.more++;
    return;
  }
  logged.set(key, { at: now, more: 0 });
  const more = was?.more ? ` (and ${was.more} more since)` : "";
  console.log(`${new Date(now).toISOString()} ${status} ${kind} :${port} ${pathOf(target)} after ${ms} ms${more}`);
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of logged) if (now - v.at > 120_000) logged.delete(k);
  for (const [k, at] of silentAt) if (now - at > SILENT_TTL_MS) silentAt.delete(k);
}, 60_000).unref();

function settle() {
  if (draining && open === 0) {
    console.log(`${new Date().toISOString()} drained, leaving (pid ${process.pid})`);
    process.exit(0);
  }
}

/** The guard's own answer, then the connection ends (cut 5 s later if nginx doesn't close its side). */
function reply(client, status, body, type) {
  client.resume();
  client.end(guardAnswer(status, body, type));
  setTimeout(() => client.destroy(), 5000).unref();
}

/** One side of a passed-through socket closed: end the other once what's buffered has gone (cut 5 s later). */
function endAfter(sock) {
  if (sock.destroyed) return;
  if (!sock.writableEnded) sock.end();
  setTimeout(() => sock.destroy(), 5000).unref();
}

function onConnection(client) {
  open++;
  client.setNoDelay(true);
  client.once("close", () => {
    open--;
    settle();
  });
  client.on("error", () => client.destroy());
  let buf = Buffer.alloc(0);
  const headTimer = setTimeout(() => client.destroy(), REQUEST_HEAD_MS);
  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const end = headEnd(buf);
    if (end < 0) {
      if (buf.length > MAX_HEAD) {
        clearTimeout(headTimer);
        client.off("data", onData);
        reply(client, 431, "Request head too large.");
      }
      return;
    }
    clearTimeout(headTimer);
    client.off("data", onData);
    client.pause();
    handle(client, buf.subarray(0, end).toString("latin1"), buf.subarray(end));
  };
  client.on("data", onData);
}

function handle(client, headText, rest) {
  const req = parseRequestHead(headText);
  if (!req) return reply(client, 400, "Not an HTTP request.");
  const named = headerValue(req.headers, UPSTREAM_HEADER);
  if (named === null && req.method === "GET" && req.target === HEALTH_PATH) {
    const state = { guard: "spiridus-ws-guard", version: VERSION, pid: process.pid, started, port: PORT, handshakeMs: HANDSHAKE_MS, open, tunnels, draining };
    return reply(client, 200, JSON.stringify(state), "application/json");
  }
  const up = parseUpstream(named);
  if (!up) return reply(client, 400, `No usable ${UPSTREAM_HEADER} header: this listener only takes nginx's WebSocket handshakes.`);
  const target = stripTarget(req.target, up.strip);
  if (target === null) return reply(client, 400, "The request isn't under the app's prefix.");
  const key = `${up.port} ${pathOf(target)}`;
  const t0 = Date.now();
  const again = recentlySilent(silentAt, key, t0, SILENT_TTL_MS);

  const upstream = net.connect(up.port, "127.0.0.1");
  upstream.setNoDelay(true);
  /** "waiting" for the app's answer, "passing" bytes once it answered, "over" once the guard answered or nginx left */
  let state = "waiting";
  let ubuf = Buffer.alloc(0);
  const fail = (status, kind) => {
    if (state !== "waiting") return;
    state = "over";
    clearTimeout(timer);
    if (kind === "silent" || kind === "silent-again") silentAt.set(key, Date.now());
    note(status, kind, up.port, target, Date.now() - t0);
    client.unpipe(upstream);
    upstream.destroy();
    if (!client.destroyed) reply(client, status, failureText(kind, up.port, again ? RETRY_MS : HANDSHAKE_MS));
  };
  const timer = setTimeout(() => fail(504, again ? "silent-again" : "silent"), again ? RETRY_MS : HANDSHAKE_MS);

  upstream.once("connect", () => {
    if (state !== "waiting") return;
    upstream.write(upstreamHead(req, target), "latin1");
    if (rest.length) upstream.write(rest);
    client.pipe(upstream, { end: false });
    client.resume();
  });
  const onAnswer = (chunk) => {
    ubuf = Buffer.concat([ubuf, chunk]);
    const a = readAnswer(ubuf);
    if (a === "more") return;
    if (a === "not-http" || a === "too-big") return fail(502, a);
    // The app answered: its answer goes to nginx as it is, and from here the guard only copies bytes, both ways,
    // until either side ends.
    state = "passing";
    clearTimeout(timer);
    silentAt.delete(key);
    upstream.off("data", onAnswer);
    tunnels++;
    client.write(ubuf);
    upstream.pipe(client, { end: false });
  };
  upstream.on("data", onAnswer);
  upstream.on("error", (e) => {
    if (state === "waiting") fail(502, e.code === "ECONNREFUSED" ? "refused" : e.code || "error");
  });
  upstream.once("close", () => {
    if (state === "waiting") fail(502, "closed");
    else if (state === "passing") {
      tunnels--;
      state = "over";
      endAfter(client);
    }
  });
  client.once("close", () => {
    clearTimeout(timer);
    if (state === "passing") {
      state = "over";
      tunnels--;
      endAfter(upstream);
    } else {
      state = "over";
      upstream.destroy();
    }
  });
}

const server = net.createServer(onConnection);
server.on("error", (e) => {
  console.error(`${new Date().toISOString()} can't listen on 127.0.0.1:${PORT}: ${e.message}`);
  process.exit(1);
});
server.listen({ port: PORT, host: "127.0.0.1", reusePort: true }, () => {
  console.log(`${new Date().toISOString()} guard ${VERSION} (pid ${process.pid}) on 127.0.0.1:${PORT}, ${HANDSHAKE_MS} ms to answer`);
  // The guard this one replaces: it stops taking connections now and leaves once its sockets are done.
  const old = Number(process.env.WS_GUARD_REPLACES);
  if (Number.isInteger(old) && old > 1 && old !== process.pid) {
    try {
      process.kill(old, "SIGTERM");
    } catch {
      /* gone already */
    }
  }
});

function drain() {
  if (draining) return;
  draining = true;
  console.log(`${new Date().toISOString()} told to leave: no new connections, ${open} still open`);
  server.close();
  setTimeout(() => process.exit(0), DRAIN_MAX_MS).unref();
  settle();
}
process.on("SIGTERM", drain);
process.on("SIGINT", drain);
