/**
 * Custom Next.js server for the admin app.
 *
 * Replaces `next start` / `next dev` so we can host a persistent WebSocket in
 * the SAME process/port as Next — used for real-PTY terminals (xterm ⇄ WS ⇄
 * `tmux attach`), giving genie-level typing latency in place of the old
 * HTTP-poll + tmux capture-pane model.
 *
 * Boot (unchanged ports/paths — driven by the systemd units' env):
 *   prod  admin.service      NODE_ENV=production PORT=3001 APP_BASE_PATH=/admin      APP_DIST_DIR=.next-prod
 *   dev   admin-dev.service  (NODE_ENV unset)    PORT=3002 APP_BASE_PATH=/admin-dev  APP_DIST_DIR=.next-dev
 *
 * basePath/distDir/allowedDevOrigins all still come from next.config.ts (read
 * from the same env), so nothing about the built app changes.
 *
 * WebSocket routing: nginx already sets Upgrade/Connection at the server level
 * and proxies /admin* → this port, so `wss://<host><basePath>/pty` arrives here
 * as an HTTP upgrade. We authenticate it with the admin_session cookie (the Next
 * "proxy"/middleware does NOT run for raw upgrades) and hand it to the PTY
 * bridge; every OTHER upgrade (Next's dev HMR socket) is forwarded to Next.
 *
 * This file runs raw (no Next compile) — plain ESM, current Node only.
 */
import { createServer } from "node:http";
import { createRequire } from "node:module";
import next from "next";

import { WebSocketServer } from "ws";

import { handlePtyConnection, verifySessionToken, getCookie, reapOrphanedAttaches } from "./server/pty.mjs";
import { flushBoards, handleBoardConnection } from "./server/boards.mjs";
import { handleBrowserConnection } from "./server/browser-bridge.mjs";
import { startOllamaGateway } from "./server/ollama-gateway.mjs";
import { clientIpOf } from "./src/lib/activity-core.mjs";
import { publicHostOf } from "./src/lib/clean-env.mjs";

// Browser terminals of a previous run of this server are still attached to
// their tmux sessions (see reapOrphanedAttaches): detach them.
reapOrphanedAttaches();

const require = createRequire(import.meta.url);

const port = parseInt(process.env.PORT || "3001", 10);
const dev = process.env.NODE_ENV !== "production";

// Load .env / .env.local into process.env exactly as `next start`/`next dev` do —
// BEFORE next.config.ts is evaluated (it reads PUBLIC_HOST for allowedDevOrigins)
// and before the PTY cookie auth needs APP_ENC_KEY. That verify runs outside Next,
// so it can't rely on Next having injected the env itself.
require("@next/env").loadEnvConfig(process.cwd(), dev);
// The box's public host for everything the admin starts (projects' next.config reads PUBLIC_HOST): .env.local's, else
// the unit's APP_PUBLIC_HOSTS, the only one install.sh writes (src/lib/clean-env.mjs, publicHostOf).
const publicHost = publicHostOf(process.env);
if (publicHost) process.env.PUBLIC_HOST = publicHost;

const basePath = process.env.APP_BASE_PATH || "/admin";
const PTY_PATH = `${basePath}/pty`;
// Real-time whiteboards (/boards): one socket per open board, ?board=<id>.
const BOARDS_PATH = `${basePath}/boards-ws`;
// The Spiridush Bridge Chrome extension (server/browser-bridge.mjs): one socket per paired browser.
const BROWSER_PATH = `${basePath}/browser-ws`;

// Loopback by default: nginx is the only public entry point (and the only place
// TLS + the Secure cookie flag are guaranteed). Override with HOST if needed.
const hostname = process.env.HOST || "127.0.0.1";
const app = next({ dev, hostname, port });

// The pty WebSocket is a full shell, so besides the cookie we require the
// handshake's Origin to be one of this app's public hosts (or the Host itself).
const PUBLIC_HOSTS = (process.env.APP_PUBLIC_HOSTS ?? "")
  .split(",")
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);
function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  let host;
  try {
    host = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  const reqHost = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "").toLowerCase();
  return host === reqHost || PUBLIC_HOSTS.includes(host) || PUBLIC_HOSTS.includes(host.replace(/:\d+$/, ""));
}

// getUpgradeHandler() touches the prepared server, so prepare() must run first.
await app.prepare();
const handle = app.getRequestHandler();
const nextUpgrade = app.getUpgradeHandler();

const server = createServer((req, res) => handle(req, res));

// noServer: we own the upgrade routing (Next HMR vs our /pty) below.
const wss = new WebSocketServer({ noServer: true });
const boardsWss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
// Screenshots and page HTML come back through it, so frames can be large.
const browserWss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
// This box's own Ollama (loopback :11434): a paired computer's local models, through the hub (server/ollama-gateway.mjs).
startOllamaGateway();

// Open terminal and board sockets are re-checked every so often: a session that has expired, or whose person was
// disabled or removed on the Users page, is closed (4401) rather than kept until the tab goes away.
const sessionOf = new WeakMap();
const RECHECK_MS = 30_000;
setInterval(() => {
  for (const ws of [...wss.clients, ...boardsWss.clients]) {
    verifySessionToken(sessionOf.get(ws))
      .then((ok) => {
        if (!ok) ws.close(4401, "signed out");
      })
      .catch(() => {});
  }
}, RECHECK_MS).unref();

server.on("upgrade", (req, socket, head) => {
  let pathname;
  try {
    pathname = new URL(req.url, "http://localhost").pathname;
  } catch {
    socket.destroy();
    return;
  }

  // The extension's Origin is chrome-extension://…, and it has no admin_session cookie: it authenticates
  // inside the socket, with a pairing code or the token it got for one (browser-bridge.mjs).
  if (pathname === BROWSER_PATH) {
    const ip = clientIpOf(req.headers["x-real-ip"], req.headers["x-forwarded-for"]) ?? req.socket.remoteAddress ?? "?";
    browserWss.handleUpgrade(req, socket, head, (ws) => handleBrowserConnection(ws, String(ip)));
    return;
  }

  if (pathname === PTY_PATH || pathname === BOARDS_PATH) {
    if (!originAllowed(req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    // Same-origin browser WS sends the admin_session cookie on the handshake.
    // Auth is enforced HERE because middleware/proxy.ts never sees an upgrade.
    const token = getCookie(req.headers.cookie);
    verifySessionToken(token)
      .then((ok) => {
        if (!ok) {
          socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }
        if (pathname === BOARDS_PATH) {
          const boardId = Number(new URL(req.url, "http://localhost").searchParams.get("board"));
          if (!Number.isInteger(boardId) || boardId <= 0) {
            socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
            socket.destroy();
            return;
          }
          boardsWss.handleUpgrade(req, socket, head, (ws) => {
            sessionOf.set(ws, token);
            handleBoardConnection(ws, boardId);
          });
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          sessionOf.set(ws, token);
          handlePtyConnection(ws, req);
        });
      })
      .catch(() => socket.destroy());
    return;
  }

  // Next's own upgrades (webpack-hmr in dev). In prod there are none.
  if (dev) nextUpgrade(req, socket, head);
  else socket.destroy();
});

// Boards keep their docs in memory and save a moment after each edit: flush
// them before a restart takes the process down.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.once(sig, () => {
    const exit = () => process.exit(0);
    setTimeout(exit, 3000).unref();
    flushBoards().finally(exit);
  });
}

server.listen(port, hostname, () => {
  // eslint-disable-next-line no-console
  console.log(`> admin server on :${port} (dev=${dev}) basePath=${basePath} pty=${PTY_PATH} boards=${BOARDS_PATH} browsers=${BROWSER_PATH}`);
});
