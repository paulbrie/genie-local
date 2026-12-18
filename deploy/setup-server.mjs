#!/usr/bin/env node
//
// setup-server.mjs — first-boot setup UI served at the domain root during install.
//
// deploy/install.sh stands nginx up first (public :3000) proxying the domain ROOT
// to this server (internal :3001). Two phases on the same page:
//
//   1. Confirm the public host. The host the request arrived on (via nginx's
//      X-Forwarded-Host / Host) is auto-detected; the operator confirms it. On
//      confirm we write it to SETUP_HOST_FILE and install.sh continues.
//   2. Live progress. install.sh appends "key|state" lines to SETUP_PROGRESS_FILE
//      as it works (deps → db → migrate → services → build → start → ready). The
//      page polls /setup/status and renders each stage until admin is ready — at
//      which point install.sh flips nginx to /admin and retires this server, and
//      the page (detecting the status endpoint going away) redirects to /admin.
//
// GET /setup/status is the thing to poll, for a person's page and a machine alike (deploy/README.md). Its "state":
//
//   awaiting-host   the installer waits for the host to be confirmed here
//   installing      the installer runs ("current" is the stage under way)
//   ready           the admin is up; nginx is about to serve /admin at the root (this server then goes)
//   failed          the install failed ("current" is the stage, installer.detail how it ended); not running
//   stopped         the installer is gone without saying how it ended (killed outright, a reboot)
//
// The installer counts as gone when the pid in SETUP_INSTALLER_PID_FILE ("<pid> <start time>", written by
// install.sh) is no longer that process; with no such file (an older install.sh), when the progress file hasn't
// changed for SETUP_STALE_SEC (20 min) past the host's confirmation. A page whose installer is gone says so, with
// the command to run it again and where its log is, and refuses a host confirmation nobody would act on.
//
// It ends by itself once its installer is gone: SETUP_LINGER_SEC (an hour) after that when the install failed or
// stopped, so the person who confirmed the host can still read where it broke and what to do; a minute after when
// it was ready (the page has gone to /admin). A re-run of install.sh stops it at once. nginx then answers 503 at
// the root with what to do (install.sh's genie-setup site).
//
// Zero dependencies (node: builtins only). Runs on Node 20+.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const env = process.env;
const num = (v, d) => (Number.isFinite(Number(v)) && String(v).trim() !== "" ? Number(v) : d);

const PORT = Number(env.SETUP_PORT || 3001);
const HOST_FILE = env.SETUP_HOST_FILE || "/tmp/genie-setup/host";
const SETUP_DIR = path.dirname(HOST_FILE);
const PROGRESS_FILE = env.SETUP_PROGRESS_FILE || `${SETUP_DIR}/progress`;
const USER_FILE = env.SETUP_USER_FILE || `${SETUP_DIR}/admin-user`;
const PASS_FILE = env.SETUP_PASS_FILE || `${SETUP_DIR}/admin-pass`;
const DEV_FILE = env.SETUP_DEV_FILE || `${SETUP_DIR}/start-dev`;
const INSTALLER_PID_FILE = env.SETUP_INSTALLER_PID_FILE || `${SETUP_DIR}/installer.pid`;
const WIZARD_PID_FILE = env.SETUP_WIZARD_PID_FILE || `${SETUP_DIR}/wizard.pid`;
const LOG_FILE = env.SETUP_LOG || "";
const RERUN = env.SETUP_RERUN || "";
const LINGER_MS = num(env.SETUP_LINGER_SEC, 3600) * 1000;
const READY_LINGER_MS = num(env.SETUP_READY_LINGER_SEC, 60) * 1000;
const STALE_MS = num(env.SETUP_STALE_SEC, 1200) * 1000;
const CHECK_MS = num(env.SETUP_CHECK_MS, 5000);

// One-time setup code printed by install.sh on the operator's console and saved to SETUP_CODE_FILE (root-only)
// until setup finishes; read from there (a unit's environment is anyone's to read). The wizard is on the public
// port, so without it whoever opens the page first would pick the admin credentials. Named but unreadable: no start.
const SETUP_CODE_FILE = env.SETUP_CODE_FILE || "";
function loadToken() {
  if (env.SETUP_TOKEN) return env.SETUP_TOKEN;
  if (!SETUP_CODE_FILE) return "";
  let code = "";
  try {
    code = fs.readFileSync(SETUP_CODE_FILE, "utf8").trim();
  } catch {
    /* below */
  }
  if (!/^[0-9a-f]{8,64}$/.test(code)) {
    console.error(`setup-server: no setup code in ${SETUP_CODE_FILE}; not starting an ungated setup form.`);
    process.exit(1);
  }
  return code;
}
const SETUP_TOKEN = loadToken();
const CODE_WHERE = SETUP_CODE_FILE ? `the installer's console, or ${SETUP_CODE_FILE}` : "the installer's console";

function tokenOk(given) {
  if (!SETUP_TOKEN) return true;
  const a = Buffer.from(String(given || ""));
  const b = Buffer.from(SETUP_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Canonical ordered stages, in install.sh's order (its STAGE_ORDER). install.sh emits "key|state"
// (running|done|failed); stages not yet seen render as pending. Labels live here (not in bash).
const STAGES = [
  ["host", "Confirm public host"],
  ["deps", "Install dependencies"],
  ["db", "Configure database"],
  ["migrate", "Run database migrations"],
  ["services", "Install services & nginx"],
  ["build", "Build admin (production)"],
  ["start", "Start admin"],
  // install.sh's self-check: admin.service runs server.mjs and the terminals' socket answers (nginx's half runs
  // after the hand-over, in the log only).
  ["selfcheck", "Check terminals"],
  ["ready", "Hand over to /admin"],
];
const LABEL = Object.fromEntries(STAGES);

// A conservative hostname check (letters/digits/dots/hyphens, has a dot).
const HOST_RE = /^(?=.{1,253}$)([a-zA-Z0-9-]{1,63}\.)+[a-zA-Z0-9-]{1,63}$/;
const USER_RE = /^[A-Za-z0-9._-]{1,32}$/;
// Ample but shell/dotenv-safe password set — deliberately excludes quotes, $,
// backtick, backslash, #, ; and whitespace so the value can be written verbatim
// into .env.local without escaping. 8–64 chars.
const PASS_ALLOWED = "!@%^&*()_+-=[]{}.,:?";
const PASS_RE = /^[A-Za-z0-9!@%^&*()_+\-=[\]{}.,:?]{8,64}$/;

function detectHost(req) {
  const raw = (req.headers["x-forwarded-host"] || req.headers["host"] || "")
    .toString()
    .split(",")[0]
    .trim();
  return raw.replace(/:\d+$/, "");
}

function confirmedHost() {
  try {
    return fs.readFileSync(HOST_FILE, "utf8").trim();
  } catch {
    return "";
  }
}

/** Latest state per stage key from the progress file (last line wins), the installer's own line, and its age. */
function readProgress() {
  const states = {};
  let detail = "";
  let mtimeMs = null;
  try {
    mtimeMs = fs.statSync(PROGRESS_FILE).mtimeMs;
    for (const line of fs.readFileSync(PROGRESS_FILE, "utf8").split("\n")) {
      const [key, st, ...rest] = line.split("|");
      if (!key || !st) continue;
      states[key.trim()] = st.trim();
      if (key.trim() === "installer") detail = rest.join("|").trim();
    }
  } catch {
    /* file not created yet */
  }
  return { states, detail, mtimeMs };
}

/**
 * Is the installer that started this page still running? true / false, or null when there's no pid file to tell.
 * The file holds "<pid> <start time>" (field 22 of /proc/<pid>/stat), so a pid given since to another process,
 * or a zombie, doesn't count.
 */
function installerAlive() {
  let pid, start;
  try {
    [pid, start] = fs.readFileSync(INSTALLER_PID_FILE, "utf8").trim().split(/\s+/);
  } catch {
    return null;
  }
  if (!/^\d+$/.test(pid || "")) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
    if (fields[0] === "Z") return false;
    return !start || fields[19] === start;
  } catch {
    return false;
  }
}

function statusPayload() {
  const { states, detail, mtimeMs } = readProgress();
  const host = confirmedHost();
  const ready = states.ready === "done";
  let running = installerAlive();
  const basis = running === null ? "progress" : "pid";
  if (running === null) {
    // No pid file: judge by the progress file's age, never while a person is expected (the host) or when done.
    running = !(host && !ready && mtimeMs !== null && Date.now() - mtimeMs > STALE_MS);
  }
  const failedKey = STAGES.find(([k]) => states[k] === "failed")?.[0] ?? null;
  const runningKey = [...STAGES].reverse().find(([k]) => states[k] === "running")?.[0] ?? null;
  let state;
  if (ready) state = "ready";
  else if (states.installer === "failed" || (failedKey && !running)) state = "failed";
  else if (!running) state = "stopped";
  else if (!host) state = "awaiting-host";
  else state = "installing";
  const current = state === "failed" ? failedKey ?? runningKey : state === "ready" ? "ready" : runningKey;
  const stages = STAGES.map(([key, label]) => {
    let st = states[key] || "pending";
    // A stage left "running" by an installer that's gone isn't running.
    if (st === "running" && !running && !ready) st = "stopped";
    return { key, label, state: st };
  });
  const again = RERUN ? ` Run it again on the server: ${RERUN} (or re-apply the Genie Local recipe from the Genie manager); it picks up the host and login confirmed here.` : " Run the installer again on the server; it picks up the host and login confirmed here.";
  const where = LOG_FILE ? ` Its log: ${LOG_FILE}.` : "";
  let message;
  if (state === "ready") message = "Admin is ready.";
  else if (state === "awaiting-host") message = "Waiting for the public host to be confirmed on this page.";
  else if (state === "installing") message = `Installing: ${LABEL[current] || "working"}.`;
  else if (state === "failed")
    message = `Setup failed at “${LABEL[current] || current || "?"}”${detail ? ` (${detail})` : ""}.${running ? "" : ` The installer is not running.${again}${where}`}`;
  else message = `The installer is not running: it stopped before finishing.${again}${where}`;
  return {
    state,
    message,
    ready,
    host,
    current,
    stages,
    installer: {
      running,
      basis,
      detail: detail || null,
      lastProgressAt: mtimeMs === null ? null : new Date(mtimeMs).toISOString(),
    },
    log: LOG_FILE || null,
    rerun: RERUN || null,
  };
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]),
  );
}

function send(res, status, body, type = "text/html; charset=utf-8") {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
}

const STYLE = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
         background: #0b0c10; color: #e6e6e6; display: flex; min-height: 100vh; align-items: center; justify-content: center; padding: 24px; }
  .card { width: 100%; max-width: 560px; background: #15171e; border: 1px solid #262a35; border-radius: 14px; padding: 32px; }
  h1 { margin: 0 0 4px; font-size: 22px; }
  p.sub { margin: 0 0 24px; color: #9aa4b2; }
  .host { font-size: 20px; font-weight: 600; color: #7dd3fc; word-break: break-all; }
  label { display: block; font-size: 13px; color: #9aa4b2; margin: 20px 0 6px; }
  input { width: 100%; padding: 11px 13px; font-size: 15px; border-radius: 9px; border: 1px solid #333846; background: #0e1016; color: #e6e6e6; }
  input:focus { outline: none; border-color: #3b82f6; }
  button { margin-top: 22px; width: 100%; padding: 12px; font-size: 15px; font-weight: 600; border: 0; border-radius: 9px; background: #3b82f6; color: #fff; cursor: pointer; }
  button:hover { background: #2f6fe0; }
  .row { display: flex; align-items: flex-end; justify-content: space-between; gap: 8px; }
  .row label { margin-bottom: 6px; }
  button.small { width: auto; margin: 0 0 6px; padding: 4px 10px; font-size: 12px; font-weight: 500; background: #262a35; color: #cbd5e1; }
  button.small:hover { background: #333846; }
  ul.info { color: #9aa4b2; font-size: 13px; padding-left: 18px; margin: 20px 0 0; }
  ul.info li { margin: 3px 0; }
  .err { background: #3b1d1d; border: 1px solid #5b2626; color: #fca5a5; padding: 10px 12px; border-radius: 9px; margin-bottom: 16px; font-size: 14px; }
  code { color: #cbd5e1; word-break: break-all; }
  ol.stages { list-style: none; padding: 0; margin: 24px 0 0; }
  ol.stages li { display: flex; align-items: center; gap: 12px; padding: 9px 0; border-top: 1px solid #21252f; font-size: 15px; }
  ol.stages li:first-child { border-top: 0; }
  .icon { width: 20px; height: 20px; flex: 0 0 20px; display: inline-flex; align-items: center; justify-content: center; border-radius: 50%; font-size: 13px; font-weight: 700; }
  .pending .icon { color: #5b6472; border: 2px solid #2b303b; }
  .pending { color: #6b7280; }
  .running .icon { color: #0b0c10; background: #3b82f6; animation: pulse 1s ease-in-out infinite; }
  .done .icon { color: #0b0c10; background: #34d399; }
  .failed .icon { color: #fff; background: #ef4444; }
  .failed { color: #fca5a5; }
  .stopped .icon { color: #0b0c10; background: #f59e0b; }
  .stopped { color: #fcd34d; }
  @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: .45; } }
  .banner { margin-top: 22px; padding: 12px 14px; border-radius: 9px; font-weight: 600; text-align: center; }
  .banner[hidden] { display: none; }
  .banner.ok { background: #103527; border: 1px solid #1c5b41; color: #6ee7b7; }
  .banner.bad { background: #3b1d1d; border: 1px solid #5b2626; color: #fca5a5; font-weight: 500; text-align: left; }
`;

const ICON = { pending: "", running: "", done: "✓", failed: "✗", stopped: "■" };

function stagesHtml(s) {
  return s.stages
    .map((st) => `<li class="${esc(st.state)}"><span class="icon">${ICON[st.state] || ""}</span>${esc(st.label)}</li>`)
    .join("");
}

// The banner is in the page only when there's something to say: "ready", or the failure. (A hidden "Admin is
// ready" in every page was read as the install being done by a scraper on 2026-12-18.)
function bannerHtml(s) {
  if (s.state === "ready")
    return `<div class="banner ok" id="banner" role="status" data-state="ready">✓ ${esc(s.message)} Redirecting…</div>`;
  if (s.state === "failed" || s.state === "stopped")
    return `<div class="banner bad" id="banner" role="alert" data-state="${s.state}">${esc(s.message)}</div>`;
  return `<div class="banner" id="banner" role="status" data-state="" hidden></div>`;
}

function wizardPage({ host, username, startdev, error, token }) {
  const detected = host && HOST_RE.test(host);
  const user = username && USER_RE.test(username) ? username : "admin";
  const devChecked = startdev ? " checked" : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Genie Server Setup</title><style>${STYLE}</style></head>
<body data-state="awaiting-host">
  <form class="card" method="POST" action="/setup/confirm" autocomplete="off">
    <h1>Genie Server Setup</h1>
    <p class="sub">Confirm the public address and choose the admin login. Setup then
      runs to completion on this page.</p>
    ${error ? `<div class="err">${esc(error)}</div>` : ""}
    <div>Detected public host:</div>
    <div class="host">${detected ? esc(host) : "could not detect — enter it below"}</div>
    ${SETUP_TOKEN ? `<label for="token">Setup code (in ${esc(CODE_WHERE)})</label>
    <input id="token" name="token" value="${esc(token || "")}" autocomplete="off" spellcheck="false" required />` : ""}
    <label for="host">Public hostname (no scheme, no path)</label>
    <input id="host" name="host" value="${detected ? esc(host) : ""}" placeholder="app.example.com" autocomplete="off" spellcheck="false" required />
    <label for="username">Admin username</label>
    <input id="username" name="username" value="${esc(user)}" autocomplete="off" spellcheck="false" required />
    <div class="row">
      <label for="password">Admin password</label>
      <span>
        <button type="button" class="small" id="pw-gen" title="A random 20-character password, shown so you can save it">Generate</button>
        <button type="button" class="small" id="pw-show">Show</button>
        <button type="button" class="small" id="pw-copy" hidden>Copy</button>
      </span>
    </div>
    <input id="password" name="password" type="password" minlength="8" maxlength="64" autocomplete="new-password" required />
    <label for="password2">Confirm admin password</label>
    <input id="password2" name="password2" type="password" minlength="8" maxlength="64" autocomplete="new-password" required />
    <p class="hint" style="color:#6b7280;font-size:12px;margin:8px 0 0">8–64 characters — letters, digits, and <code>${esc(PASS_ALLOWED)}</code></p>
    <label style="display:flex;align-items:flex-start;gap:10px;margin:22px 0 0;cursor:pointer;color:#e6e6e6">
      <input type="checkbox" name="startdev" value="1"${devChecked} style="width:auto;margin-top:3px" />
      <span>Keep the dev instance (<code>/admin-dev</code>) always running — start it now and on boot.
        <span style="display:block;color:#6b7280;font-size:12px">Off by default: it stays on-demand (start it later from the admin UI).</span></span>
    </label>
    <button type="submit">Confirm &amp; start setup →</button>
    <ul class="info">
      <li>Admin dashboard will be served at <code>https://${detected ? esc(host) : "&lt;host&gt;"}/admin</code></li>
      <li>You'll sign in with these credentials once setup finishes</li>
    </ul>
  </form>
  <script>
    // Generate: a random password from the allowed set (crypto RNG, no modulo bias), put in both fields and shown
    // so it can be copied before submitting.
    (function () {
      var ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789" + ${JSON.stringify(PASS_ALLOWED)};
      var pw = document.getElementById("password"), pw2 = document.getElementById("password2");
      var show = document.getElementById("pw-show"), copy = document.getElementById("pw-copy");
      function reveal(on) { pw.type = pw2.type = on ? "text" : "password"; show.textContent = on ? "Hide" : "Show"; }
      function generate(n) {
        var out = "", limit = 256 - (256 % ALPHABET.length), buf = new Uint8Array(1);
        while (out.length < n) { crypto.getRandomValues(buf); if (buf[0] < limit) out += ALPHABET[buf[0] % ALPHABET.length]; }
        return out;
      }
      document.getElementById("pw-gen").onclick = function () {
        pw.value = pw2.value = generate(20);
        reveal(true);
        copy.hidden = false;
      };
      show.onclick = function () { reveal(pw.type === "password"); };
      copy.onclick = function () {
        var done = function () { copy.textContent = "Copied"; setTimeout(function () { copy.textContent = "Copy"; }, 1500); };
        if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(pw.value).then(done);
        else { pw.type = "text"; pw.select(); document.execCommand("copy"); done(); }
      };
      pw.oninput = function () { copy.hidden = !pw.value; };
    })();
  </script>
</body></html>`;
}

// The host was never confirmed and the installer is gone: no form (nobody would act on it), what to do instead.
function notRunningPage(s) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Genie Server Setup</title><style>${STYLE}</style></head>
<body data-state="${esc(s.state)}">
  <div class="card">
    <h1>Genie Server Setup</h1>
    <p class="sub">The installer is not running, so there is nothing to confirm here now.</p>
    <div class="banner bad" id="banner" role="alert" data-state="${esc(s.state)}">${esc(s.message)}</div>
  </div>
</body></html>`;
}

function progressPage(s) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Setting up Genie…</title><style>${STYLE}</style></head>
<body data-state="${esc(s.state)}">
  <div class="card">
    <h1>Setting up your server</h1>
    <p class="sub" id="sub">${s.state === "installing" ? "Installing and configuring — leave this page open." : esc(s.message)}</p>
    <ol class="stages" id="stages">${stagesHtml(s)}</ol>
    ${bannerHtml(s)}
  </div>
  <script>
    var ICON = ${JSON.stringify(ICON)};
    var sawStart = false, ready = false, last = null;
    function esc(t) { var d = document.createElement("div"); d.textContent = t; return d.innerHTML; }
    function banner(kind, text, state) {
      var b = document.getElementById("banner");
      b.className = "banner " + kind; b.hidden = false; b.textContent = text; b.dataset.state = state;
      b.setAttribute("role", kind === "ok" ? "status" : "alert");
    }
    function render(s) {
      document.body.dataset.state = s.state;
      document.getElementById("stages").innerHTML = s.stages.map(function (st) {
        return '<li class="' + esc(st.state) + '"><span class="icon">' + (ICON[st.state] || "") + "</span>" + esc(st.label) + "</li>";
      }).join("");
      if (s.stages.some(function (x) { return x.key === "start" && (x.state === "running" || x.state === "done"); })) sawStart = true;
      var sub = document.getElementById("sub");
      if (s.state === "ready") {
        if (!ready) { ready = true; banner("ok", "\\u2713 " + s.message + " Redirecting\\u2026", "ready"); }
        sub.textContent = "All set.";
      } else if (s.state === "failed" || s.state === "stopped") {
        banner("bad", s.message, s.state);
        sub.textContent = s.installer.running ? "Setup hit an error." : "Setup stopped: the installer is not running.";
      } else {
        sub.textContent = "Installing and configuring \\u2014 leave this page open.";
      }
    }
    function goAdmin() { window.location.assign("/admin"); }
    async function poll() {
      var wait = 900;
      try {
        var r = await fetch("/setup/status", { cache: "no-store" });
        if (r.status === 503 && !ready) {
          // nginx's answer when this server is gone: the installer stopped, the page with it.
          document.body.dataset.state = "stopped";
          banner("bad", "The setup page stopped: the installer is not running." +
            (last && last.rerun ? " Run it again on the server: " + last.rerun + "." : "") +
            (last && last.log ? " Its log: " + last.log + "." : ""), "stopped");
          wait = 5000;
        } else {
          if (!r.ok) throw new Error("status " + r.status);
          last = await r.json();
          render(last);
        }
      } catch (e) {
        // Status endpoint gone → install flipped nginx to /admin. Hand off.
        if (sawStart || ready) { goAdmin(); return; }
      }
      setTimeout(poll, wait);
    }
    poll();
  </script>
</body></html>`;
}

function successRedirectPage(host) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>Continuing…</title>
<meta http-equiv="refresh" content="0; url=/"><style>${STYLE}</style></head>
<body><div class="card"><h1>✓ Host confirmed: ${esc(host)}</h1>
<p class="sub">Starting setup…</p></div></body></html>`;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (req.method === "GET" && url.pathname === "/setup/status") {
    return send(res, 200, JSON.stringify(statusPayload()), "application/json; charset=utf-8");
  }

  if (req.method === "POST" && url.pathname === "/setup/confirm") {
    if (confirmedHost()) return send(res, 409, "Setup already confirmed.", "text/plain");
    const s = statusPayload();
    if (!s.installer.running) return send(res, 409, notRunningPage(s));
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 4096) req.destroy();
    });
    req.on("end", () => {
      const p = new URLSearchParams(body);
      const host = (p.get("host") || "").trim().toLowerCase();
      const username = (p.get("username") || "").trim();
      const password = p.get("password") || "";
      const password2 = p.get("password2") || "";
      const startdev = p.get("startdev") === "1";
      const token = p.get("token") || "";
      const fail = (msg) => send(res, 400, wizardPage({ host, username, startdev, error: msg, token }));

      if (!tokenOk(token)) return fail(`Invalid setup code — copy it from ${CODE_WHERE}.`);

      if (!HOST_RE.test(host)) return fail(`"${esc(host)}" is not a valid hostname.`);
      if (!USER_RE.test(username)) return fail("Username: 1–32 chars (letters, digits, . _ -).");
      if (!PASS_RE.test(password))
        return fail(`Password must be 8–64 chars using letters, digits, and ${esc(PASS_ALLOWED)}.`);
      if (password !== password2) return fail("Passwords do not match.");

      try {
        fs.mkdirSync(SETUP_DIR, { recursive: true, mode: 0o700 });
        // Write everything else first, then the host LAST — install.sh waits on
        // the host file, so this guarantees the other values are present when it
        // proceeds. install.sh keeps the password file until admin/.env.local
        // holds it, then removes it.
        fs.writeFileSync(USER_FILE, username + "\n", { mode: 0o600 });
        fs.writeFileSync(PASS_FILE, password + "\n", { mode: 0o600 });
        fs.writeFileSync(DEV_FILE, (startdev ? "1" : "0") + "\n", { mode: 0o600 });
        fs.writeFileSync(HOST_FILE, host + "\n", { mode: 0o600 });
      } catch (e) {
        return fail("Could not persist setup values: " + e.message);
      }
      // Do NOT exit — we stay up to stream progress. Send the operator to the
      // progress view (GET / renders progress once the host is confirmed).
      send(res, 200, successRedirectPage(host));
    });
    return;
  }

  // Any other GET → wizard (host not yet confirmed), progress (confirmed), or what to do (installer gone).
  if (req.method === "GET") {
    const s = statusPayload();
    if (s.host) return send(res, 200, progressPage(s));
    if (!s.installer.running) return send(res, 200, notRunningPage(s));
    return send(res, 200, wizardPage({ host: detectHost(req), error: null, token: url.searchParams.get("token") }));
  }

  send(res, 405, "Method Not Allowed", "text/plain");
});

// Gone by itself once its installer is (see the header): LINGER after a failure or a stop, READY_LINGER after ready.
let goneSince = null;
function checkInstaller() {
  const s = statusPayload();
  if (s.installer.running) {
    goneSince = null;
    return;
  }
  goneSince ??= Date.now();
  const linger = s.state === "ready" ? READY_LINGER_MS : LINGER_MS;
  if (Date.now() - goneSince < linger) return;
  console.error(`setup-server: the installer is gone (install ${s.state}) since ${Math.round((Date.now() - goneSince) / 1000)} s; exiting.`);
  try {
    if (fs.readFileSync(WIZARD_PID_FILE, "utf8").split(/\s+/)[0] === String(process.pid)) fs.rmSync(WIZARD_PID_FILE);
  } catch {
    /* no pid file of ours */
  }
  server.close();
  process.exit(0);
}

server.on("error", (e) => {
  console.error(`setup-server: ${e.code === "EADDRINUSE" ? `port ${PORT} in use` : e.message}`);
  process.exit(1);
});

server.listen(PORT, "127.0.0.1", () => {
  console.error(`setup-server: listening on 127.0.0.1:${PORT} (nginx proxies the domain root here).`);
  setInterval(checkInstaller, CHECK_MS);
});
