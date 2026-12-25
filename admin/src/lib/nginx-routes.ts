/**
 * The Nginx routes, as data (T242): every server block (its listen ports, names
 * and TLS) and every location in it (path → upstream), parsed from the config
 * files with their includes followed; what listens on each upstream port (from
 * `ss`); the problems at a glance (a port two apps share, a route to a port
 * nothing listens on, a project server nothing routes to, a port outside the
 * allowed range, a path twice in one server); the conflict checks before a port
 * change; the generated projects.conf rendered from the apps' ports, and a line
 * diff to preview it; applying it with a rollback when `nginx -t` fails.
 *
 * Pure (no fs, no DB, no child processes): the server side feeds it
 * (src/lib/nginx.ts), so all of it is unit-tested (nginx-routes.test.ts).
 */

// ---- parsing ---------------------------------------------------------------

/** One directive: `name args…;` or `name args… { block }`, with where it was written. */
export type Directive = {
  name: string;
  args: string[];
  block?: Directive[];
  file: string;
  line: number;
};

type Token = { t: string; kind: "word" | "{" | "}" | ";"; line: number };

function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  let line = 1;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === "\n") {
      line++;
      i++;
    } else if (c === " " || c === "\t" || c === "\r") {
      i++;
    } else if (c === "#") {
      while (i < n && text[i] !== "\n") i++;
    } else if (c === "{" || c === "}" || c === ";") {
      out.push({ t: c, kind: c, line });
      i++;
    } else if (c === '"' || c === "'") {
      // A quoted word: up to the matching quote, `\` escaping the next char.
      const q = c;
      const start = line;
      let s = "";
      i++;
      while (i < n && text[i] !== q) {
        if (text[i] === "\\" && i + 1 < n) {
          s += text[i + 1];
          i += 2;
          continue;
        }
        if (text[i] === "\n") line++;
        s += text[i++];
      }
      i++;
      out.push({ t: s, kind: "word", line: start });
    } else {
      let s = "";
      while (i < n && !/[\s{};#"']/.test(text[i])) s += text[i++];
      // (a `#` or quote inside a word, e.g. a regex: keep it in the word)
      if (i < n && (text[i] === "#" || text[i] === '"' || text[i] === "'") && s !== "") {
        while (i < n && !/[\s{};]/.test(text[i])) s += text[i++];
      }
      out.push({ t: s, kind: "word", line });
    }
  }
  return out;
}

/** Parse one config file's text into its directives (blocks nested). Lenient: an unclosed block ends at the file's end. */
export function parseNginx(text: string, file: string): Directive[] {
  const toks = tokenize(text);
  let k = 0;
  function list(): Directive[] {
    const out: Directive[] = [];
    let words: Token[] = [];
    while (k < toks.length) {
      const tok = toks[k++];
      if (tok.kind === "word") {
        words.push(tok);
      } else if (tok.kind === ";") {
        if (words.length) out.push({ name: words[0].t, args: words.slice(1).map((w) => w.t), file, line: words[0].line });
        words = [];
      } else if (tok.kind === "{") {
        const head = words[0];
        const block = list();
        if (head) out.push({ name: head.t, args: words.slice(1).map((w) => w.t), block, file, line: head.line });
        words = [];
      } else {
        return out; // "}"
      }
    }
    return out;
  }
  return list();
}

/** Reads the files an `include` pattern names (a glob in its last segment), relative ones against the config root. */
export type IncludeResolver = (pattern: string) => Promise<{ file: string; text: string }[]>;

/**
 * The directives with every `include` replaced by the included files' directives
 * (recursively, at most 8 deep), each keeping the file it came from.
 */
export async function expandIncludes(dirs: Directive[], resolve: IncludeResolver, depth = 0): Promise<Directive[]> {
  const out: Directive[] = [];
  for (const d of dirs) {
    if (d.name === "include" && !d.block && d.args[0] && depth < 8) {
      for (const f of await resolve(d.args[0])) {
        out.push(...(await expandIncludes(parseNginx(f.text, f.file), resolve, depth + 1)));
      }
    } else if (d.block) {
      out.push({ ...d, block: await expandIncludes(d.block, resolve, depth) });
    } else {
      out.push(d);
    }
  }
  return out;
}

// ---- the routes ------------------------------------------------------------

export type Listen = { addr: string | null; port: number; ssl: boolean; defaultServer: boolean };
export type ServerInfo = {
  id: string;
  file: string;
  line: number;
  listen: Listen[];
  /** server_name values; `_` (the catch-all) kept as is */
  names: string[];
  /** TLS here: a `listen … ssl` or an ssl_certificate */
  tls: boolean;
};

export type Upstream =
  | { kind: "proxy"; scheme: string; host: string; port: number; uri: string; raw: string }
  | { kind: "socket"; path: string; raw: string }
  | { kind: "redirect"; status: number; to: string }
  | { kind: "static"; root: string }
  | { kind: "internal" }
  | { kind: "other"; raw: string };

export type Route = {
  id: string;
  serverId: string;
  /** "", "=", "~", "~*", "^~", or "@" for a named location */
  modifier: string;
  path: string;
  upstream: Upstream;
  file: string;
  line: number;
  /** from the generated include (apps.port), not a hand-written file */
  generated: boolean;
};

const DEFAULT_PORT: Record<string, number> = { http: 80, https: 443 };

/** proxy_pass's target: host and port (or a unix socket), or `other` when it has variables. */
export function parseProxyPass(raw: string): Upstream {
  const sock = /^https?:\/\/unix:([^:]+):?(.*)$/.exec(raw);
  if (sock) return { kind: "socket", path: sock[1], raw };
  const m = /^(https?):\/\/(\[[^\]]+\]|[^/:$]+)(?::(\d+))?(\/.*)?$/.exec(raw);
  if (!m || raw.includes("$")) return { kind: "other", raw };
  return { kind: "proxy", scheme: m[1], host: m[2], port: m[3] ? Number(m[3]) : DEFAULT_PORT[m[1]], uri: m[4] ?? "", raw };
}

function parseListen(args: string[]): Listen | null {
  const a = args[0];
  if (!a || a.startsWith("unix:")) return null;
  // "3000", "[::]:3000", "127.0.0.1:8080", "*:80"
  const m = /^(?:(\[[^\]]+\]|[^:]+):)?(\d+)$/.exec(a);
  if (!m) return null;
  return { addr: m[1] ?? null, port: Number(m[2]), ssl: args.includes("ssl"), defaultServer: args.includes("default_server") };
}

function upstreamOf(block: Directive[]): Upstream {
  const find = (name: string) => block.find((d) => d.name === name);
  const pp = find("proxy_pass");
  if (pp?.args[0]) return parseProxyPass(pp.args[0]);
  const ret = find("return");
  if (ret) {
    const [code, to] = ret.args;
    return { kind: "redirect", status: Number(code) || 302, to: to ?? "" };
  }
  if (find("internal")) return { kind: "internal" };
  const root = find("alias") ?? find("root");
  if (root?.args[0]) return { kind: "static", root: root.args[0] };
  const other = block.find((d) => /_pass$/.test(d.name) || d.name === "try_files");
  return { kind: "other", raw: other ? `${other.name} ${other.args.join(" ")}` : "" };
}

/**
 * Every server block and its locations, from the (include-expanded) top-level
 * directives: the `http` block's servers, or servers at the top (a sites file
 * parsed alone). `isGenerated(file)` tells the generated include's locations.
 */
export function extractRoutes(top: Directive[], isGenerated: (file: string) => boolean): { servers: ServerInfo[]; routes: Route[] } {
  const servers: ServerInfo[] = [];
  const routes: Route[] = [];
  const http = top.find((d) => d.name === "http" && d.block);
  const serverDirs = (http?.block ?? top).filter((d) => d.name === "server" && d.block);
  serverDirs.forEach((s, si) => {
    const block = s.block ?? [];
    const listen = block.filter((d) => d.name === "listen").map((d) => parseListen(d.args)).filter((l): l is Listen => l !== null);
    const names = block.filter((d) => d.name === "server_name").flatMap((d) => d.args);
    const tls = listen.some((l) => l.ssl) || block.some((d) => d.name === "ssl_certificate");
    const id = `s${si}`;
    servers.push({ id, file: s.file, line: s.line, listen: listen.length ? listen : [{ addr: null, port: 80, ssl: false, defaultServer: false }], names, tls });
    const walk = (dirs: Directive[]) => {
      for (const d of dirs) {
        if (d.name !== "location" || !d.block) continue;
        const [a, b] = d.args;
        // (an app's WebSocket fallback, the twin of its own route: not a route of its own)
        if (b === undefined && a?.startsWith(`${WS_FALLBACK_PREFIX}/`)) continue;
        const modifier = b !== undefined ? a : a?.startsWith("@") ? "@" : "";
        const p = b !== undefined ? b : a ?? "";
        routes.push({ id: `${id}:${d.file}:${d.line}`, serverId: id, modifier, path: p, upstream: upstreamOf(d.block), file: d.file, line: d.line, generated: isGenerated(d.file) });
        walk(d.block); // nested locations
      }
    };
    walk(block);
  });
  return { servers, routes };
}

// ---- what listens ----------------------------------------------------------

export type Listener = { addr: string; port: number; pid: number | null; process: string | null };

/** `ss -ltnH -p` → one entry per listening port (the first holder; pids only for our own processes). */
export function parseSsListeners(stdout: string): Listener[] {
  const out: Listener[] = [];
  const seen = new Set<number>();
  for (const line of stdout.split("\n")) {
    const cols = line.trim().split(/\s+/);
    const local = cols[3];
    if (!local) continue;
    const port = Number(local.slice(local.lastIndexOf(":") + 1));
    if (!Number.isInteger(port) || seen.has(port)) continue;
    seen.add(port);
    const pm = /pid=(\d+)/.exec(line);
    const nm = /users:\(\("([^"]*)"/.exec(line);
    out.push({ addr: local.slice(0, local.lastIndexOf(":")), port, pid: pm ? Number(pm[1]) : null, process: nm ? nm[1] : null });
  }
  return out.sort((a, b) => a.port - b.port);
}

// ---- the admin's apps, and the problems ------------------------------------

/** An admin app, as the routes see it: its port, its mount path, whether its server runs. */
export type AppRow = { appId: number; project: string; app: string; port: number | null; mount: string; running: boolean };
/**
 * A listener, told (for our own processes; others' are unreadable): its project (from its working directory), the
 * systemd unit it runs in (from its cgroup), and its command (argv[0..1]).
 */
export type ListenerInfo = Listener & { cwd: string | null; project: string | null; service?: string | null; command?: string | null };

/** The systemd unit a /proc/<pid>/cgroup names (`0::/system.slice/admin-dev.service` → "admin-dev"), or null. */
export function serviceOfCgroup(text: string): string | null {
  for (const line of text.split("\n")) {
    const m = /\/([^/]+)\.service$/.exec(line.slice(line.lastIndexOf(":") + 1).trim());
    if (m) return m[1];
  }
  return null;
}

/** The line under a listener's name: its systemd unit, else its command (short), else `ss`'s process name, never a thread's; and its pid. */
export function listenerDetail(l: ListenerInfo): string {
  const base = (p: string | undefined) => p?.split("/").filter(Boolean).pop();
  const [argv0, argv1] = l.command?.split(" ") ?? [];
  const what = l.service
    ? `${l.service}.service`
    : argv0
      ? [base(argv0), base(argv1)].filter(Boolean).join(" ")
      : l.process && l.process !== "MainThread" ? l.process : null;
  return [what ?? (l.pid ? null : "not ours"), l.pid ? `pid ${l.pid}` : null].filter(Boolean).join(" · ");
}

const INTERPRETERS = new Set(["node", "nodejs", "bun", "deno", "python", "python3", "ruby", "perl", "java", "sh", "bash"]);

/**
 * What listens, named, never by a thread's name ("MainThread" is what `ss` shows for node): its project; else its
 * systemd unit (admin, admin-dev, code-server; set only for the unit's own server, see readListeners, so a project's
 * server or a tool started from the admin's terminals isn't called "admin"); else its command (the script, past an
 * interpreter); else its working directory's name; else the process name `ss` gave.
 */
export function listenerName(l: ListenerInfo): string {
  if (l.project) return l.project;
  if (l.service) return l.service;
  const base = (p: string | null | undefined) => p?.split("/").filter(Boolean).pop() ?? null;
  const [argv0, argv1] = l.command?.split(" ") ?? [];
  const cmd = INTERPRETERS.has(base(argv0) ?? "") ? base(argv1) : base(argv0);
  return cmd ?? base(l.cwd) ?? l.process ?? "a process";
}

export type Problem = {
  kind: "duplicate-port" | "dead-route" | "unrouted" | "port-range" | "duplicate-path";
  level: "error" | "warn" | "info";
  message: string;
  port?: number;
  routeIds?: string[];
  appIds?: number[];
};

/** The ports an app may take: inside the range, none of the box's own. */
export type PortPolicy = { min: number; max: number; reserved: number[] };
export const DEFAULT_PORT_POLICY: PortPolicy = { min: 3001, max: 9999, reserved: [3000, 3002, 3003, 5432, 6379, 8880] };

export function portAllowed(port: number, policy: PortPolicy = DEFAULT_PORT_POLICY): string | null {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return `${port} is not a port`;
  if (port < policy.min || port > policy.max) return `${port} is outside the apps' range (${policy.min}–${policy.max})`;
  if (policy.reserved.includes(port)) return `${port} is reserved (Nginx, the admin, Postgres, Redis or the TTS)`;
  return null;
}

const isLocal = (host: string) => host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "0.0.0.0";
/** the project a path is under (`/projects/<name>…`), for telling apps apart on shared ports */
const projectOfPath = (p: string) => /^\/projects\/([^/]+)/.exec(p)?.[1] ?? null;
const appLabel = (a: Pick<AppRow, "project" | "app">) => `${a.project}/${a.app || "(root)"}`;

/** Every problem, most serious first. */
export function findProblems(input: { routes: Route[]; servers: ServerInfo[]; listeners: ListenerInfo[]; apps: AppRow[]; policy?: PortPolicy }): Problem[] {
  const { routes, servers, listeners, apps } = input;
  const policy = input.policy ?? DEFAULT_PORT_POLICY;
  const out: Problem[] = [];
  const byPort = new Map(listeners.map((l) => [l.port, l]));

  // two apps on one port (the admin's own data: the drones/Access 4001 case)
  const appsByPort = new Map<number, AppRow[]>();
  for (const a of apps) if (a.port !== null) appsByPort.set(a.port, [...(appsByPort.get(a.port) ?? []), a]);
  for (const [port, list] of appsByPort) {
    if (list.length < 2) continue;
    out.push({
      kind: "duplicate-port", level: "error", port, appIds: list.map((a) => a.appId),
      routeIds: routes.filter((r) => r.upstream.kind === "proxy" && r.upstream.port === port).map((r) => r.id),
      message: `Port ${port} is given to ${list.length} apps (${list.map(appLabel).join(", ")}): one server answers for all of them.`,
    });
  }
  // a hand-written route sharing a port with another project's routes
  const projectsByPort = new Map<number, Set<string>>();
  for (const r of routes) {
    if (r.upstream.kind !== "proxy" || !isLocal(r.upstream.host)) continue;
    const pr = projectOfPath(r.path);
    if (!pr) continue;
    projectsByPort.set(r.upstream.port, (projectsByPort.get(r.upstream.port) ?? new Set()).add(pr));
  }
  // (and each app on its port, routed or not)
  for (const a of apps) if (a.port !== null) projectsByPort.set(a.port, (projectsByPort.get(a.port) ?? new Set()).add(a.project));
  for (const [port, prs] of projectsByPort) {
    // (two apps on it: already said, above)
    if (prs.size < 2 || (appsByPort.get(port)?.length ?? 0) >= 2) continue;
    out.push({
      kind: "duplicate-port", level: "warn", port,
      routeIds: routes.filter((r) => r.upstream.kind === "proxy" && r.upstream.port === port).map((r) => r.id),
      message: `Port ${port} serves the paths of ${prs.size} projects (${[...prs].join(", ")}).`,
    });
  }
  // the same path twice in one server
  const seenPath = new Map<string, Route>();
  for (const r of routes) {
    const key = `${r.serverId} ${r.modifier} ${r.path}`;
    const was = seenPath.get(key);
    if (was) {
      out.push({ kind: "duplicate-path", level: "error", routeIds: [was.id, r.id], message: `${r.modifier ? `${r.modifier} ` : ""}${r.path} is defined twice in one server (${was.file}:${was.line} and ${r.file}:${r.line}); nginx -t refuses that.` });
    } else seenPath.set(key, r);
  }
  // a route to a port nothing listens on
  for (const r of routes) {
    if (r.upstream.kind !== "proxy" || !isLocal(r.upstream.host) || byPort.has(r.upstream.port)) continue;
    // (an app run by a command is routed at its mount with a slash: generatedAppBlock)
    const app = apps.find((a) => a.port === (r.upstream as { port: number }).port && (a.mount === r.path || `${a.mount}/` === r.path));
    out.push({
      kind: "dead-route", level: app && !app.running ? "info" : "warn", port: r.upstream.port, routeIds: [r.id], appIds: app ? [app.appId] : undefined,
      message: `${r.path} → :${r.upstream.port}: nothing listens there${app ? (app.running ? "" : ` (${appLabel(app)} is stopped)`) : ""}.`,
    });
  }
  // a project's server that no route reaches
  const routedPorts = new Set(routes.flatMap((r) => (r.upstream.kind === "proxy" && isLocal(r.upstream.host) ? [r.upstream.port] : [])));
  const serverPorts = new Set(servers.flatMap((s) => s.listen.map((l) => l.port)));
  for (const l of listeners) {
    if (!l.project || routedPorts.has(l.port) || serverPorts.has(l.port)) continue;
    out.push({ kind: "unrouted", level: "info", port: l.port, message: `${l.project} listens on :${l.port}${l.process ? ` (${l.process}, pid ${l.pid})` : ""}, but no route leads there.` });
  }
  // a port outside the range
  for (const a of apps) {
    if (a.port === null) continue;
    const why = portAllowed(a.port, policy);
    if (why) out.push({ kind: "port-range", level: "warn", port: a.port, appIds: [a.appId], message: `${appLabel(a)}: ${why}.` });
  }
  const rank = { error: 0, warn: 1, info: 2 };
  return out.sort((a, b) => rank[a.level] - rank[b.level] || (a.port ?? 0) - (b.port ?? 0));
}

/** A reason a port change can't go ahead (`block`), or one to know first (`warn`). */
export type Conflict = { level: "block" | "warn"; message: string };

/** Before giving `appId` the port `port`: another app has it, a live process holds it, it's outside the range. */
export function portChangeConflicts(appId: number, port: number | null, apps: AppRow[], listeners: ListenerInfo[], policy: PortPolicy = DEFAULT_PORT_POLICY): Conflict[] {
  const me = apps.find((a) => a.appId === appId);
  if (!me) return [{ level: "block", message: "No such app." }];
  if (port === null) return me.port === null ? [] : [{ level: "warn", message: `${me.mount} will no longer be routed.` }];
  const out: Conflict[] = [];
  const why = portAllowed(port, policy);
  if (why) out.push({ level: "block", message: why });
  for (const other of apps) {
    if (other.appId !== appId && other.port === port) out.push({ level: "block", message: `Port ${port} is already ${appLabel(other)}'s.` });
  }
  const l = listeners.find((x) => x.port === port);
  if (l && l.project !== me.project) {
    out.push({ level: "block", message: `Port ${port} is held now by ${l.process ?? "a process"}${l.pid ? ` (pid ${l.pid})` : ""}${l.project ? `, ${l.project}'s` : ""}.` });
  } else if (l && port !== me.port) {
    out.push({ level: "warn", message: `${me.project}'s own server already listens on ${port}.` });
  }
  if (me.running && port !== me.port) out.push({ level: "warn", message: `${appLabel(me)} runs on ${me.port}: restart it to move it to ${port}.` });
  return out;
}

// ---- the generated include ---------------------------------------------------

/**
 * One app's line in the generated include: its mount path and port. `gated`: the app runs by a command set in the
 * admin (no package.json, apps.run_command), so it knows nothing of the prefix nor of a public host: see
 * gatedAppBlock. `signin`: its project is for those signed in to the admin only (projects.signin_required, the Access
 * tab; off unless the owner turns it on): see signinAppBlock. A gated app is behind the sign-in either way.
 */
export type ConfRow = { project: string; app: string; port: number | null; mount: string; gated?: boolean; signin?: boolean };

/**
 * Where nginx asks whether a request is signed in to the admin (`check`, the live admin's /api/authcheck/projects on
 * the loopback: the session cookie never comes to /projects/…, the projects' gate cookie does; session-cookies.ts),
 * where it sends one that isn't (`login`), and the admin's public hosts (APP_PUBLIC_HOSTS), whose origin is a gated
 * app's own as well as the request's Host.
 */
export type AppAuth = { check: string; login: string; hosts: string[] };

const SAFE_CHECK = /^http:\/\/127\.0\.0\.1:\d{1,5}\/[A-Za-z0-9._/-]*$/;
const SAFE_HOST = /^[A-Za-z0-9.-]+(?::\d{1,5})?$/;
/** The internal location nginx asks, and the named one a signed-out request goes to. */
export const APP_AUTH_LOCATION = "/__spiridus/app-auth";
const APP_LOGIN_LOCATION = "@spiridus_app_login";

function validAuth(auth: AppAuth | undefined): AppAuth | null {
  if (!auth || !SAFE_CHECK.test(auth.check) || !SAFE_MOUNT.test(auth.login) || auth.login.includes("..")) return null;
  return { ...auth, hosts: auth.hosts.filter((h) => SAFE_HOST.test(h)) };
}

/**
 * How the include treats WebSocket handshakes (AGENTS.md, "WebSocket handshakes"): `guard`, the port of the
 * handshake guard (server/ws-guard.mjs) when it answers, else null; `hosts`, the admin's public hosts
 * (APP_PUBLIC_HOSTS), whose pages are this server's own.
 */
export type WsRoutes = { guard: number | null; hosts: string[] };

/** The Origin a request goes on with (wsServerBlock): the browser's, but for a project's dev resources from here. */
const WS_ORIGIN_VAR = "$spiridus_ws_origin";
/**
 * The app a handshake is for, for the guard (X-Spiridus-Upstream): "" (so not sent, and never the browser's) but in
 * a project's handshake. An npm app's, at the server's level; a gated app's has its own, set in its location: an
 * auth_request's subrequest shares the request's variables and runs the server's `set`s again, which would empty it.
 * (proxy_set_header isn't allowed in an `if`, so a variable carries it there.)
 */
const WS_UPSTREAM_VAR = "$spiridus_ws_upstream";
const WS_GATED_VAR = "$spiridus_ws_gated";
/** The named location a project's handshakes fall back to when the guard can't be reached. */
export const WS_FALLBACK_PREFIX = "@spiridus_ws";

/**
 * Once, at the server's level (the include sits in its server block): a WebSocket handshake to a project's own dev
 * resources (a path with /_next or /__nextjs, as Next's blockCrossSite tells them) from a page of this server's own
 * origin (the Origin's host is the request's Host, or one of the admin's public hosts) goes to the app without its
 * Origin, which Next takes as same-site. Next 16 refuses an Origin not in the app's allowedDevOrigins, which every app
 * started without PUBLIC_HOST lacks, and its refusal isn't an HTTP answer. Another site's Origin, and every other
 * request, keep theirs: `$spiridus_ws_origin` is the Origin sent, unchanged. proxy_set_header here adds to the server's
 * list, so the locations that inherit it (all but those with their own, which set Origin themselves) send the same
 * headers as before, the Origin through this; and X-Spiridus-Upstream, empty but in an npm app's handshake.
 */
function wsServerBlock(ws: WsRoutes): string[] {
  const hosts = ws.hosts.filter((h) => SAFE_HOST.test(h)).map((h) => h.replace(/\./g, "\\."));
  const origin = `https?://(([^ /]+) \\2${hosts.length ? `|(${hosts.join("|")}) [^ ]+` : ""})`;
  return [
    "# WebSocket handshakes (the admin's AGENTS.md, \"WebSocket handshakes\"): to a project's dev resources from this",
    "# server's own pages, without the Origin Next would refuse; with the guard up, each project's go through it.",
    `set ${WS_ORIGIN_VAR} $http_origin;`,
    `set ${WS_UPSTREAM_VAR} "";`,
    'set $spiridus_ws_check "$http_upgrade $http_origin $http_host $request_uri";',
    `if ($spiridus_ws_check ~* "^websocket ${origin} /projects/[^ ]*/(_next|__nextjs)") { set ${WS_ORIGIN_VAR} ""; }`,
    `proxy_set_header Origin ${WS_ORIGIN_VAR};`,
    `proxy_set_header X-Spiridus-Upstream ${WS_UPSTREAM_VAR};`,
    "",
  ];
}

/** The Cookie header sent on to a project's server: the browser's, less the admin's own (cookieServerBlock). */
const COOKIE_VAR = "$spiridus_cookie";
/** The admin's cookies (session-cookies.ts): its session, and the projects' gate. */
const ADMIN_COOKIES = ["admin_session", "spiridus_gate"];

/**
 * Once, at the server's level: the Cookie header of a request under /projects/ goes on without the admin's cookies.
 * The session no longer has Path=/, but a browser signed in before still sends its old one there until the admin sets
 * its cookies again; the gate is sent there by design, for nginx's check, and is of no use to the app. Every
 * occurrence of each name goes (a page can add its own of the same name under a longer path: two `if`s per name, one
 * for one occurrence, one from the first to the last, which takes what lies between too). Under /__spiridus/ as well:
 * the sign-in check's subrequest shares these variables and runs the server's `set`s again, so it must come to the
 * same answer. Any other request (the admin, /vscode/) keeps its header as it came. proxy_set_header here adds to the
 * server's list, as the WebSocket rules' do; a location with headers of its own sends `$spiridus_cookie` itself.
 */
function cookieServerBlock(): string[] {
  // Named captures: nginx copies $1… into a `set` URL-escaped when the request's path has a %-escape or a "+", which
  // would turn the header's "; " into "%3B%20"; a named one is a plain variable.
  const strip = ADMIN_COOKIES.flatMap((name) => [
    `if ($spiridus_cookie_x ~ "^(?<spiridus_ck_a>P.*?); *${name}=.*; *${name}=[^;]*(?<spiridus_ck_b>.*)$") { set $spiridus_cookie_x $spiridus_ck_a$spiridus_ck_b; }`,
    `if ($spiridus_cookie_x ~ "^(?<spiridus_ck_a>P.*); *${name}=[^;]*(?<spiridus_ck_b>.*)$") { set $spiridus_cookie_x $spiridus_ck_a$spiridus_ck_b; }`,
  ]);
  return [
    "# The admin's own cookies (its session, the projects' gate) never go on to a project's server.",
    `set ${COOKIE_VAR} $http_cookie;`,
    'set $spiridus_cookie_x "";',
    'if ($uri ~ "^/(projects|__spiridus)/") { set $spiridus_cookie_x "P;$http_cookie"; }',
    ...strip,
    `if ($spiridus_cookie_x ~ "^P;? *(?<spiridus_ck_a>.*)$") { set ${COOKIE_VAR} $spiridus_ck_a; }`,
    `proxy_set_header Cookie ${COOKIE_VAR};`,
    "",
  ];
}

/**
 * A project's response may not widen a service worker's scope (`Service-Worker-Allowed`): one registered from a
 * project's page could otherwise claim the whole origin, /admin included, and serve the admin's pages as it pleases
 * for as long as it stays registered. Without the header a worker's scope is at most its script's folder, under the
 * project's own path. Per location, as code-server (/vscode/) sends it for its own worker.
 */
const HIDE_SW_SCOPE = "proxy_hide_header Service-Worker-Allowed;";

/**
 * The lines that send a location's WebSocket handshakes to the guard (one `if` on `Upgrade: websocket`, so another
 * upgrade, h2c, goes on as before; a proxy_pass with no URI, as nginx allows there): `variable` set to the app it's
 * for ("<port>", or "<port> <prefix>" for a stripped one), and, when the guard can't be reached (nginx's own 502), the
 * app's fallback location, straight to the app as before. `keep`: the location's own error_page lines, which one in
 * the `if` would replace.
 */
function wsGuardLines(guard: number, variable: string, upstream: string, mount: string, keep: string[] = []): string[] {
  return [
    '    if ($http_upgrade ~* "^websocket$") {',
    `        set ${variable} "${upstream}";`,
    `        proxy_pass http://127.0.0.1:${guard};`,
    ...keep.map((l) => `        ${l.trim()}`),
    `        error_page 502 = ${WS_FALLBACK_PREFIX}${mount};`,
    "    }",
  ];
}

/**
 * An app run by a command, behind the admin's login. It was written to be opened at http://127.0.0.1:<port>/ by the
 * person at the machine (rts' serve.mjs refuses any other Host or Origin, the only guard on APIs that start a coding
 * agent with the box's login), so here:
 * - the prefix is stripped (`proxy_pass …/`), its own redirects and cookies put back under it;
 * - a request whose Origin is another website's is refused (403), never presented as the app's own: allowed are no
 *   Origin, the request's own host (`$http_host`) and the admin's public hosts. One `if` with `return` only, the one
 *   use of `if` in a location that is safe with a proxy_pass that has a URI;
 * - then only someone signed in to the admin gets through (`auth_request` against the projects' gate cookie, which
 *   only a session's sign-in sets; anyone else is sent to its login): outside users of the portal have no session;
 * - and only then Host and Origin are the app's loopback address, so its "local only" checks pass. Its CLI-only
 *   routes (those that want no Origin) are thereby closed from here.
 * proxy_set_header here replaces the server's, so the forwarding, WebSocket and Cookie headers are set again.
 * With the guard (`guard`), its WebSocket handshakes go there once signed in (auth_request and its error_page hold in
 * the `if` too), the prefix stripped by the guard; the fallback strips it with a rewrite.
 */
function gatedAppBlock(r: ConfRow & { port: number }, auth: AppAuth, guard: number | null = null): string[] {
  const local = `127.0.0.1:${r.port}`;
  const hosts = auth.hosts.map((h) => h.replace(/\./g, "\\."));
  const origins = `^( [^ ]+|https?://([^ ]+) \\2${hosts.length ? `|https?://(${hosts.join("|")}) [^ ]+` : ""})$`;
  const login = `    error_page 401 = ${APP_LOGIN_LOCATION};`;
  const headers = [
    `    proxy_set_header Host ${local};`,
    `    proxy_set_header Origin http://${local};`,
    "    proxy_set_header X-Real-IP $remote_addr;",
    "    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;",
    "    proxy_set_header X-Forwarded-Host $host;",
    `    proxy_set_header X-Forwarded-Prefix ${r.mount};`,
    "    proxy_set_header Upgrade $http_upgrade;",
    "    proxy_set_header Connection $connection_upgrade;",
    `    proxy_set_header Cookie ${COOKIE_VAR};`,
  ];
  return [
    `location = ${r.mount} { return 302 ${r.mount}/$is_args$args; }`,
    `location ${r.mount}/ {`,
    `    set $spiridus_origin "$http_origin $http_host";`,
    ...(guard ? [`    set ${WS_GATED_VAR} "";`] : []),
    `    if ($spiridus_origin !~* "${origins}") { return 403; }`,
    ...(guard ? wsGuardLines(guard, WS_GATED_VAR, `${r.port} ${r.mount}`, r.mount, [login]) : []),
    `    auth_request ${APP_AUTH_LOCATION};`,
    login,
    ...headers,
    ...(guard ? [`    proxy_set_header X-Spiridus-Upstream ${WS_GATED_VAR};`] : []),
    `    ${HIDE_SW_SCOPE}`,
    `    proxy_pass http://${local}/;`,
    // (after proxy_pass: `default` is made from it)
    "    proxy_redirect default;",
    `    proxy_redirect / ${r.mount}/;`,
    `    proxy_cookie_path / ${r.mount}/;`,
    "}",
    ...(guard
      ? [
          `location ${WS_FALLBACK_PREFIX}${r.mount} {`,
          `    rewrite ^${r.mount.replace(/\./g, "\\.")}(/.*)$ $1 break;`,
          ...headers,
          '    proxy_set_header X-Spiridus-Upstream "";',
          `    proxy_pass http://${local};`,
          "}",
        ]
      : []),
  ];
}

/** An app of its own (npm): the prefix kept; with the guard, its handshakes through it, and the fallback. */
function appBlock(r: ConfRow & { port: number }, guard: number | null): string[] {
  const target = `http://127.0.0.1:${r.port}`;
  // No trailing slash on proxy_pass -> the full request URI is preserved.
  if (!guard) return [`location ${r.mount} { ${HIDE_SW_SCOPE} proxy_pass ${target}; }`];
  return [
    `location ${r.mount} {`,
    ...wsGuardLines(guard, WS_UPSTREAM_VAR, String(r.port), r.mount),
    `    ${HIDE_SW_SCOPE}`,
    `    proxy_pass ${target};`,
    "}",
    // (the server's X-Spiridus-Upstream, emptied: the app never sees it)
    `location ${WS_FALLBACK_PREFIX}${r.mount} { set ${WS_UPSTREAM_VAR} ""; proxy_pass ${target}; }`,
  ];
}

/**
 * An app of its own (npm) of a project for those signed in only (`signin`): as appBlock (the prefix kept, the app's
 * Host and Origin rules its own), but only a request the sign-in check accepts gets through (`auth_request`, as an app
 * run by a command; signed out, the admin's login). With the guard, its handshakes go there once signed in (the check
 * and its error_page hold in the `if` too), the app named in a variable of the location's own: the check's subrequest
 * runs the server's `set`s again, which would empty the server's. So the location sends its own headers: the
 * server's again (ft-admin's, the include's Origin and Cookie) and that one.
 */
function signinAppBlock(r: ConfRow & { port: number }, guard: number | null = null): string[] {
  const target = `http://127.0.0.1:${r.port}`;
  const login = `    error_page 401 = ${APP_LOGIN_LOCATION};`;
  if (!guard) {
    return [
      `location ${r.mount} {`,
      `    auth_request ${APP_AUTH_LOCATION};`,
      login,
      `    ${HIDE_SW_SCOPE}`,
      `    proxy_pass ${target};`,
      "}",
    ];
  }
  // (as ft-admin's server block sends them, then the include's own)
  const headers = [
    "    proxy_set_header Host $host;",
    "    proxy_set_header X-Real-IP $remote_addr;",
    "    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;",
    "    proxy_set_header X-Forwarded-Host $host;",
    "    proxy_set_header X-Forwarded-Proto https;",
    "    proxy_set_header Upgrade $http_upgrade;",
    "    proxy_set_header Connection $connection_upgrade;",
    `    proxy_set_header Origin ${WS_ORIGIN_VAR};`,
    `    proxy_set_header Cookie ${COOKIE_VAR};`,
  ];
  return [
    `location ${r.mount} {`,
    `    set ${WS_GATED_VAR} "";`,
    ...wsGuardLines(guard, WS_GATED_VAR, String(r.port), r.mount, [login]),
    `    auth_request ${APP_AUTH_LOCATION};`,
    login,
    ...headers,
    `    proxy_set_header X-Spiridus-Upstream ${WS_GATED_VAR};`,
    `    ${HIDE_SW_SCOPE}`,
    `    proxy_pass ${target};`,
    "}",
    `location ${WS_FALLBACK_PREFIX}${r.mount} {`,
    ...headers,
    '    proxy_set_header X-Spiridus-Upstream "";',
    `    proxy_pass ${target};`,
    "}",
  ];
}

/** The two locations every gated app shares: the sign-in check (a subrequest, no body) and the way to the login. */
function appAuthBlock(auth: AppAuth): string[] {
  return [
    "# Apps behind the sign-in (run by a command, or of a project for those signed in only): nginx asks the admin",
    "# whether the request is signed in, by the projects' gate cookie (the session cookie never comes here).",
    `location = ${APP_AUTH_LOCATION} {`,
    "    internal;",
    `    proxy_pass ${auth.check};`,
    "    proxy_pass_request_body off;",
    '    proxy_set_header Content-Length "";',
    "}",
    `location ${APP_LOGIN_LOCATION} { return 302 ${auth.login}; }`,
    "",
  ];
}

// Slugs come from directory names; only allow a safe charset in generated
// config to prevent any Nginx directive injection.
const SAFE_SLUG = /^[A-Za-z0-9._-]+$/;
const SAFE_MOUNT = /^\/[A-Za-z0-9._/-]*$/;

function isValidPort(p: number | null): p is number {
  return typeof p === "number" && Number.isInteger(p) && p >= 1 && p <= 65535;
}

/**
 * The generated projects.conf for these apps (sorted as given). A port two apps
 * share is written once per app, as before, but flagged in a comment above each
 * (T242): the admin refuses new duplicates; old ones show on the Nginx page.
 * `ws`: the WebSocket handshakes' rules (wsServerBlock), and their guard when it's up; none without it.
 */
export function renderProjectsConfText(rows: ConfRow[], appAuth?: AppAuth, ws?: WsRoutes): string {
  const auth = validAuth(appAuth);
  const guard = ws?.guard && isValidPort(ws.guard) ? ws.guard : null;
  const count = new Map<number, string[]>();
  for (const r of rows) if (isValidPort(r.port)) count.set(r.port, [...(count.get(r.port) ?? []), `${r.project}/${r.app || "(root)"}`]);
  const head = [
    "# GENERATED from the admin DB (apps.port). Do not edit by hand;",
    "# it is overwritten whenever a port is changed in the admin UI.",
    "# The prefix is PRESERVED (no strip): each app must set its Next basePath",
    "# to the mount path shown in the comment. Except an app run by a command:",
    "# its prefix is stripped, and only those signed in to the admin reach it.",
    "# A project marked for those signed in only (the Access tab) keeps its",
    "# prefix, and only those signed in to the admin reach it too.",
    "",
  ];
  const blocks: string[] = [];
  // (an app behind the sign-in: the shared check and login locations are written once, before the apps)
  let behindSignIn = false;
  for (const r of rows) {
    if (!isValidPort(r.port)) continue;
    if (!SAFE_SLUG.test(r.project)) continue;
    if (r.app !== "" && !SAFE_SLUG.test(r.app)) continue;
    if (!SAFE_MOUNT.test(r.mount) || r.mount.includes("..")) continue;
    const shared = count.get(r.port) ?? [];
    if (shared.length > 1) blocks.push(`# DUPLICATE PORT ${r.port}: shared with ${shared.filter((x) => x !== `${r.project}/${r.app || "(root)"}`).join(", ")} — give each app its own`);
    if (r.gated) {
      // (no way to ask about the sign-in: no route at all, rather than an open one)
      if (!auth) {
        blocks.push(`# ${r.project}/${r.app || "(root)"} — run by a command, not routed: no admin to check the sign-in with`, "");
        continue;
      }
      behindSignIn = true;
      blocks.push(`# ${r.project}/${r.app || "(root)"} — run by a command: prefix stripped, for those signed in to the admin`, ...gatedAppBlock({ ...r, port: r.port }, auth, guard), "");
      continue;
    }
    if (r.signin) {
      // (as a gated app: no way to ask about the sign-in, no route at all rather than an open one)
      if (!auth) {
        blocks.push(`# ${r.project}/${r.app || "(root)"} — for those signed in only, not routed: no admin to check the sign-in with`, "");
        continue;
      }
      behindSignIn = true;
      blocks.push(`# ${r.project}/${r.app || "(root)"} — app basePath must be '${r.mount}'; for those signed in to the admin`, ...signinAppBlock({ ...r, port: r.port }, guard), "");
      continue;
    }
    blocks.push(`# ${r.project}/${r.app || "(root)"} — app basePath must be '${r.mount}'`, ...appBlock({ ...r, port: r.port }, guard), "");
  }
  return [
    ...head,
    ...(ws && blocks.length ? wsServerBlock(ws) : []),
    ...(blocks.length ? cookieServerBlock() : []),
    ...(behindSignIn && auth ? appAuthBlock(auth) : []),
    ...blocks,
  ].join("\n");
}

export type DiffLine = { op: " " | "+" | "-"; text: string };

/** A line diff (LCS), for previewing the generated include before it is applied. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split("\n"), b = after.split("\n");
  const n = a.length, m = b.length;
  const L: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ op: " ", text: a[i] }); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) out.push({ op: "-", text: a[i++] });
    else out.push({ op: "+", text: b[j++] });
  }
  while (i < n) out.push({ op: "-", text: a[i++] });
  while (j < m) out.push({ op: "+", text: b[j++] });
  return out;
}

// ---- applying ----------------------------------------------------------------

export type ApplyIO = {
  read: () => Promise<string | null>;
  write: (text: string) => Promise<void>;
  /** `nginx -t && reload`, via the root helper; throws with nginx's report when the test fails */
  reload: () => Promise<string>;
};
export type ApplyResult = { ok: boolean; message: string; rolledBack?: boolean };

/**
 * Write the new include and reload; if the reload fails (nginx -t refused it, so
 * the running config is unchanged), put the previous file back, so the next
 * reload by anyone doesn't pick up the bad one.
 */
export async function applyWithRollback(next: string, io: ApplyIO): Promise<ApplyResult> {
  const prev = await io.read();
  try {
    await io.write(next);
  } catch (e) {
    return { ok: false, message: `writing the include failed: ${e instanceof Error ? e.message : String(e)}` };
  }
  try {
    return { ok: true, message: (await io.reload()).trim() || "nginx reloaded" };
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    if (prev === null) return { ok: false, message: `nginx reload failed: ${why}` };
    try {
      await io.write(prev);
      return { ok: false, rolledBack: true, message: `nginx reload failed, the previous include is back: ${why}` };
    } catch (e2) {
      return { ok: false, message: `nginx reload failed (${why}) and restoring the previous include failed too: ${e2 instanceof Error ? e2.message : String(e2)}` };
    }
  }
}
