/**
 * The Nginx routes as data (T242): parsing with includes, the routes, `ss`, the
 * problems (the drones/Access 4001 case), the port-change guard, the generated
 * include and its diff, and the rollback when nginx -t refuses.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import {
  applyWithRollback, diffLines, expandIncludes, extractRoutes, findProblems, listenerDetail, listenerName, parseNginx, parseProxyPass, parseSsListeners,
  portAllowed, portChangeConflicts, renderProjectsConfText, serviceOfCgroup, type AppRow, type ListenerInfo,
} from "./nginx-routes";

const NGINX_CONF = `
user www-data;
http {
  include /etc/nginx/conf.d/*.conf;   # maps
  include /etc/nginx/sites-enabled/*;
}`;
const FT_ADMIN = `
server {
    listen 3000;
    listen [::]:3000;
    server_name _;
    location /admin { proxy_pass http://127.0.0.1:3002; }
    location = / { return 302 /admin; }
    location /vscode/ {
        auth_request /vscode-authcheck;
        proxy_pass http://127.0.0.1:13337/;
    }
    location = /vscode-authcheck { internal; proxy_pass http://127.0.0.1:3002/admin/api/authcheck; }
    location @vscode_login { return 302 /admin/login; }
    location /projects/oracle/auth/ { proxy_pass http://127.0.0.1:8080/auth/; }
    location /projects/oracle { proxy_pass http://127.0.0.1:3020; }
    include /opt/project/admin/nginx/projects.conf;
}`;
const TLS_SITE = `
server {
  listen 443 ssl default_server;
  server_name app.example.com www.example.com;
  ssl_certificate /etc/ssl/a.pem;
  location / { root /var/www/html; try_files $uri =404; }
  location /sock { proxy_pass http://unix:/run/app.sock:/; }
}`;
const PROJECTS = `# GENERATED
# acccess/(root) — app basePath must be '/projects/acccess'
location /projects/acccess { proxy_pass http://127.0.0.1:4001; }
# eu-funding-drones/(root)
location /projects/eu-funding-drones { proxy_pass http://127.0.0.1:4001; }
location /projects/garden { proxy_pass http://127.0.0.1:4000; }
`;
const FILES: Record<string, string> = {
  "/etc/nginx/conf.d/connection_upgrade.conf": "map $http_upgrade $connection_upgrade { default upgrade; '' close; }",
  "/etc/nginx/sites-enabled/ft-admin": FT_ADMIN,
  "/etc/nginx/sites-enabled/tls": TLS_SITE,
  "/opt/project/admin/nginx/projects.conf": PROJECTS,
};
const resolve = async (pattern: string) => {
  const re = new RegExp(`^${pattern.replace(/[.]/g, "\\.").replace(/\*/g, "[^/]*")}$`);
  return Object.keys(FILES).filter((f) => re.test(f)).sort().map((file) => ({ file, text: FILES[file] }));
};
const GENERATED = (f: string) => f.endsWith("/projects.conf");

async function load() {
  const top = await expandIncludes(parseNginx(NGINX_CONF, "/etc/nginx/nginx.conf"), resolve);
  return extractRoutes(top, GENERATED);
}

const APPS: AppRow[] = [
  { appId: 1, project: "acccess", app: "", port: 4001, mount: "/projects/acccess", running: true },
  { appId: 2, project: "eu-funding-drones", app: "", port: 4001, mount: "/projects/eu-funding-drones", running: false },
  { appId: 3, project: "garden", app: "", port: 4000, mount: "/projects/garden", running: false },
  { appId: 4, project: "chetani", app: "", port: null, mount: "/projects/chetani", running: false },
];
const SS = `LISTEN 0 511 *:4001 *:* users:(("next-server (v1",pid=1852670,fd=22))
LISTEN 0 511 127.0.0.1:3002 0.0.0.0:* users:(("node",pid=900,fd=20))
LISTEN 0 4096 0.0.0.0:3000 0.0.0.0:*
LISTEN 0 4096 [::]:3000 [::]:*
LISTEN 0 511 *:7301 *:* users:(("next-server (v1",pid=777,fd=21))`;
const LISTENERS: ListenerInfo[] = parseSsListeners(SS).map((l) => ({
  ...l,
  cwd: l.pid === 1852670 ? "/opt/project/projects/acccess" : l.pid === 777 ? "/opt/project/projects/chetani" : null,
  project: l.pid === 1852670 ? "acccess" : l.pid === 777 ? "chetani" : null,
}));

describe("the nginx routes (T242)", () => {
  it("parses directives, blocks, comments and quotes, and follows includes with their files", async () => {
    const top = parseNginx(`a b "c d";  # x\nhttp { e 'f;g'; }`, "f");
    assert.deepEqual(top.map((d) => [d.name, d.args, d.line]), [["a", ["b", "c d"], 1], ["http", [], 2]]);
    assert.deepEqual(top[1].block?.[0].args, ["f;g"]);
    const { servers, routes } = await load();
    assert.equal(servers.length, 2);
    assert.equal(routes.filter((r) => r.generated).length, 3);
    assert.ok(routes.every((r) => r.file.startsWith("/")));
  });

  it("tells listen, names and TLS, and each location's upstream", async () => {
    const { servers, routes } = await load();
    const [ft, tls] = servers;
    assert.deepEqual(ft.listen.map((l) => l.port), [3000, 3000]);
    assert.deepEqual(ft.names, ["_"]);
    assert.equal(ft.tls, false);
    assert.deepEqual(tls.names, ["app.example.com", "www.example.com"]);
    assert.ok(tls.tls && tls.listen[0].ssl && tls.listen[0].defaultServer);
    const by = (p: string) => routes.find((r) => r.path === p)!;
    assert.deepEqual(by("/admin").upstream, { kind: "proxy", scheme: "http", host: "127.0.0.1", port: 3002, uri: "", raw: "http://127.0.0.1:3002" });
    assert.equal(by("/").modifier, "=");
    assert.deepEqual(by("/").upstream, { kind: "redirect", status: 302, to: "/admin" });
    assert.equal(by("@vscode_login").modifier, "@");
    assert.equal(by("/vscode-authcheck").upstream.kind, "proxy");
    assert.deepEqual(by("/sock").upstream, { kind: "socket", path: "/run/app.sock", raw: "http://unix:/run/app.sock:/" });
    assert.equal(routes.find((r) => r.serverId === tls.id && r.path === "/")!.upstream.kind, "static");
    assert.equal(parseProxyPass("http://$backend").kind, "other");
    assert.deepEqual(parseProxyPass("https://example.com/x"), { kind: "proxy", scheme: "https", host: "example.com", port: 443, uri: "/x", raw: "https://example.com/x" });
  });

  it("reads ss: a port once, the pid and process when they are ours", () => {
    const l = parseSsListeners(SS);
    assert.deepEqual(l.map((x) => x.port), [3000, 3002, 4001, 7301]);
    assert.deepEqual(l.find((x) => x.port === 4001), { addr: "*", port: 4001, pid: 1852670, process: "next-server (v1" });
    assert.equal(l.find((x) => x.port === 3000)!.pid, null);
  });

  it("names what listens by its project, its systemd unit, its directory or command: never a thread's name", () => {
    const l = (x: Partial<ListenerInfo>): ListenerInfo => ({ addr: "*", port: 1, pid: 1, process: "MainThread", cwd: null, project: null, ...x });
    assert.equal(serviceOfCgroup("0::/system.slice/admin-dev.service\n"), "admin-dev");
    assert.equal(serviceOfCgroup("0::/user.slice/user-1000.slice/session-3.scope"), null);
    // a project's dev server runs in admin's unit (the runner spawned it): the project first
    assert.equal(listenerName(l({ cwd: "/opt/project/projects/acccess", project: "acccess", service: "admin" })), "acccess");
    assert.equal(listenerName(l({ cwd: "/opt/project/admin", service: "admin" })), "admin");
    assert.equal(listenerName(l({ cwd: "/opt/project/admin", service: "admin-dev" })), "admin-dev");
    assert.equal(listenerName(l({ cwd: "/opt/project", service: "code-server" })), "code-server");
    assert.equal(listenerName(l({ cwd: "/srv/tool" })), "tool");
    assert.equal(listenerName(l({ command: "/usr/bin/redis-server *:6379" })), "redis-server");
    // a tool started from the admin's terminal (its unit not set: not the unit's own server), run by node
    assert.equal(listenerName(l({ cwd: "/opt/project/admin", command: "/usr/bin/node /opt/tools/agent-browser.js" })), "agent-browser.js");
    assert.equal(listenerName(l({ pid: null, process: null })), "a process");
    assert.equal(listenerDetail(l({ service: "admin-dev", pid: 42 })), "admin-dev.service · pid 42");
    assert.equal(listenerDetail(l({ command: "/usr/bin/node /opt/project/admin/server.mjs", pid: 42 })), "node server.mjs · pid 42");
    assert.equal(listenerDetail(l({ pid: 42 })), "pid 42");
    assert.equal(listenerDetail(l({ pid: null, process: null })), "not ours");
  });

  it("flags the drones/Access 4001 case, dead routes, unrouted servers, duplicate paths and ports out of range", async () => {
    const { servers, routes } = await load();
    const problems = findProblems({ routes, servers, listeners: LISTENERS, apps: [...APPS, { appId: 5, project: "x", app: "", port: 80, mount: "/projects/x", running: false }] });
    const dup = problems.find((p) => p.kind === "duplicate-port" && p.port === 4001)!;
    assert.equal(dup.level, "error");
    assert.deepEqual(dup.appIds, [1, 2]);
    assert.equal(dup.routeIds!.length, 2);
    // garden routed to 4000, stopped: info; oracle's 3020 and 8080, hand-written, nothing there: warn
    assert.equal(problems.find((p) => p.kind === "dead-route" && p.port === 4000)!.level, "info");
    assert.equal(problems.find((p) => p.kind === "dead-route" && p.port === 3020)!.level, "warn");
    // chetani listens on 7301 with no route (its port isn't set)
    assert.match(problems.find((p) => p.kind === "unrouted")!.message, /chetani listens on :7301/);
    assert.ok(problems.some((p) => p.kind === "port-range" && p.port === 80));
    assert.equal(problems[0].level, "error");
    // a hand-written route on an app's port, another project's (oracle and trafficsim2 on 3020)
    const shared = findProblems({ routes, servers, listeners: LISTENERS, apps: [...APPS, { appId: 6, project: "trafficsim2", app: "", port: 3020, mount: "/projects/trafficsim2", running: false }] });
    assert.match(shared.find((p) => p.kind === "duplicate-port" && p.port === 3020)!.message, /2 projects \(oracle, trafficsim2\)|2 projects \(trafficsim2, oracle\)/);
    const twice = extractRoutes(parseNginx(`server { location /a { proxy_pass http://127.0.0.1:1; } location /a { return 404; } }`, "f"), () => false);
    assert.equal(findProblems({ ...twice, listeners: [], apps: [] }).filter((p) => p.kind === "duplicate-path").length, 1);
  });

  it("guards a port change: another app's port, a live process's, outside the range; a running app warned", () => {
    assert.match(portChangeConflicts(2, 4001, APPS, LISTENERS)[0].message, /already acccess\/\(root\)'s/);
    assert.ok(portChangeConflicts(2, 4001, APPS, LISTENERS).every((c) => c.level === "block"));
    assert.deepEqual(portChangeConflicts(2, 4006, APPS, LISTENERS), []);
    assert.match(portChangeConflicts(3, 7301, APPS, LISTENERS)[0].message, /held now by next-server.*chetani's/);
    assert.equal(portChangeConflicts(4, 7301, APPS, LISTENERS)[0].level, "warn"); // chetani's own server
    assert.equal(portChangeConflicts(3, 3002, APPS, LISTENERS)[0].level, "block");
    assert.match(portChangeConflicts(1, 4006, APPS, LISTENERS).map((c) => c.message).join(), /restart it/);
    assert.equal(portAllowed(4006), null);
    assert.ok(portAllowed(3000) && portAllowed(22) && portAllowed(70000));
    assert.equal(portChangeConflicts(99, 4006, APPS, LISTENERS)[0].level, "block");
  });

  it("renders the generated include as before, a shared port flagged, unsafe slugs and mounts dropped", () => {
    const text = renderProjectsConfText(APPS.map(({ project, app, port, mount }) => ({ project, app, port, mount })));
    assert.match(text, /^# GENERATED from the admin DB/);
    assert.match(text, /location \/projects\/acccess \{ proxy_hide_header Service-Worker-Allowed; proxy_pass http:\/\/127\.0\.0\.1:4001; \}/);
    assert.match(text, /# DUPLICATE PORT 4001: shared with eu-funding-drones\/\(root\)/);
    assert.match(text, /# DUPLICATE PORT 4001: shared with acccess\/\(root\)/);
    assert.ok(!text.includes("chetani"));
    const clean = renderProjectsConfText([{ project: "garden", app: "", port: 4000, mount: "/projects/garden" }, { project: "a;b", app: "", port: 1, mount: "/x" }, { project: "c", app: "", port: 2, mount: "/x { }" }]);
    assert.ok(!clean.includes("DUPLICATE") && !clean.includes("a;b") && !clean.includes("{ }"));
  });

  it("routes an app run by a command with its prefix stripped, behind the admin's login, refusing other sites' origins", () => {
    const auth = { check: "http://127.0.0.1:3002/admin/api/authcheck", login: "/admin/login", hosts: ["paul.cloud.example", "bad host;"] };
    const text = renderProjectsConfText(
      [
        { project: "garden", app: "", port: 4000, mount: "/projects/garden" },
        { project: "rts", app: "", port: 4173, mount: "/projects/rts", gated: true },
      ],
      auth,
    );
    // the npm app as before; the shared check once, before the apps
    assert.match(text, /location \/projects\/garden \{ proxy_hide_header Service-Worker-Allowed; proxy_pass http:\/\/127\.0\.0\.1:4000; \}/);
    assert.equal(text.split("location = /__spiridus/app-auth {").length, 2);
    assert.ok(text.indexOf("/__spiridus/app-auth {") < text.indexOf("/projects/garden"));
    assert.match(text, /proxy_pass http:\/\/127\.0\.0\.1:3002\/admin\/api\/authcheck;/);
    assert.match(text, /location @spiridus_app_login \{ return 302 \/admin\/login; \}/);
    // the gated one
    assert.match(text, /location = \/projects\/rts \{ return 302 \/projects\/rts\/\$is_args\$args; \}/);
    const block = text.slice(text.indexOf("location /projects/rts/ {"));
    const lines = block.slice(0, block.indexOf("\n}") + 2).split("\n").map((l) => l.trim());
    assert.deepEqual(lines.slice(0, 6), [
      "location /projects/rts/ {",
      'set $spiridus_origin "$http_origin $http_host";',
      'if ($spiridus_origin !~* "^( [^ ]+|https?://([^ ]+) \\2|https?://(paul\\.cloud\\.example) [^ ]+)$") { return 403; }',
      "auth_request /__spiridus/app-auth;",
      "error_page 401 = @spiridus_app_login;",
      "proxy_set_header Host 127.0.0.1:4173;",
    ]);
    for (const l of [
      "proxy_set_header Origin http://127.0.0.1:4173;",
      "proxy_set_header Connection $connection_upgrade;",
      "proxy_redirect / /projects/rts/;",
      "proxy_cookie_path / /projects/rts/;",
      "proxy_pass http://127.0.0.1:4173/;",
    ]) assert.ok(lines.includes(l), l);
    assert.ok(!text.includes("bad host"));
    // the origin check: no Origin, the request's own host, the public host; never another site
    const re = new RegExp("^( [^ ]+|https?://([^ ]+) \\2|https?://(paul\\.cloud\\.example) [^ ]+)$", "i");
    assert.ok(re.test(" paul.cloud.example"));
    assert.ok(re.test("https://paul.cloud.example paul.cloud.example"));
    assert.ok(re.test("http://127.0.0.1:8091 127.0.0.1:8091"));
    assert.ok(re.test("https://paul.cloud.example 10.0.0.5:3000"));
    assert.ok(!re.test("https://evil.example paul.cloud.example"));
    assert.ok(!re.test("https://paul.cloud.example.evil.example paul.cloud.example"));
    assert.ok(!re.test("null paul.cloud.example"));
    assert.ok(!re.test("http://127.0.0.1:8091 127.0.0.1:8092"));
  });

  it("leaves an app run by a command unrouted when there's no admin to check the sign-in with, and no shared check without one", () => {
    const rows = [{ project: "rts", app: "", port: 4173, mount: "/projects/rts", gated: true }];
    for (const auth of [undefined, { check: "http://evil.example/x", login: "/admin/login", hosts: [] }, { check: "http://127.0.0.1:3002/admin/api/authcheck", login: "/admin; x", hosts: [] }]) {
      const text = renderProjectsConfText(rows, auth);
      assert.ok(!text.includes("location /projects/rts"), JSON.stringify(auth));
      assert.match(text, /# rts\/\(root\) — run by a command, not routed/);
    }
    assert.ok(!renderProjectsConfText([{ project: "garden", app: "", port: 4000, mount: "/projects/garden" }], { check: "http://127.0.0.1:3002/admin/api/authcheck", login: "/admin/login", hosts: [] }).includes("app-auth"));
  });

  /** The include's Cookie rules replayed: the header a project's server (or the admin) gets for `cookie` at `uri`. */
  function cookieSent(text: string, uri: string, cookie: string): string {
    const lines = text.split("\n");
    assert.ok(lines.includes('if ($uri ~ "^/(projects|__spiridus)/") { set $spiridus_cookie_x "P;$http_cookie"; }'));
    let out = cookie;
    let x = /^\/(projects|__spiridus)\//.test(uri) ? `P;${cookie}` : "";
    for (const l of lines) {
      const strip = /^if \(\$spiridus_cookie_x ~ "(.+)"\) \{ set \$spiridus_cookie_x \$spiridus_ck_a\$spiridus_ck_b; \}$/.exec(l);
      const last = /^if \(\$spiridus_cookie_x ~ "(.+)"\) \{ set \$spiridus_cookie \$spiridus_ck_a; \}$/.exec(l);
      const m = (strip ?? last) && new RegExp((strip ?? last)![1]).exec(x);
      if (strip && m) x = m.groups!.spiridus_ck_a + m.groups!.spiridus_ck_b;
      if (last && m) out = m.groups!.spiridus_ck_a;
    }
    return out;
  }

  it("keeps the admin's cookies (the session, the projects' gate) from every project's server, and nothing else", () => {
    const text = renderProjectsConfText([{ project: "garden", app: "", port: 4000, mount: "/projects/garden" }]);
    assert.equal(text.split("proxy_set_header Cookie $spiridus_cookie;").length, 2);
    assert.ok(text.indexOf("set $spiridus_cookie $http_cookie;") < text.indexOf("location"));
    const cases: [string, string, string][] = [
      ["/projects/garden/", "theme=dark; admin_session=S; spiridus_gate=G; app_sid=1", "theme=dark; app_sid=1"],
      ["/projects/garden/", "admin_session=S", ""],
      ["/projects/garden/", "admin_session=S; spiridus_gate=G", ""],
      ["/projects/garden/", "spiridus_gate=G; a=1", "a=1"],
      ["/projects/garden/", "a=1;admin_session=S;b=2", "a=1;b=2"],
      // one the page added of the same name, under a longer path: every one goes
      ["/projects/garden/", "spiridus_gate=x; a=1; spiridus_gate=G; b=2; admin_session=y; admin_session=S", "b=2"],
      // a name that only ends like one of them stays
      ["/projects/garden/", "my_admin_session=1; xspiridus_gate=2", "my_admin_session=1; xspiridus_gate=2"],
      ["/projects/garden/", "", ""],
      ["/__spiridus/app-auth", "admin_session=S; a=1", "a=1"],
      // the admin, its other instance and /vscode/ keep the header as it came
      ["/admin/api/x", "admin_session=S; spiridus_gate=G", "admin_session=S; spiridus_gate=G"],
      ["/admin-dev/", "admin_session=S", "admin_session=S"],
      ["/vscode/", "admin_session=S", "admin_session=S"],
    ];
    for (const [uri, cookie, expected] of cases) assert.equal(cookieSent(text, uri, cookie), expected, `${uri} ${cookie}`);
    assert.ok(!renderProjectsConfText([]).includes("spiridus_cookie"));
  });

  it("routes a project for those signed in only behind the sign-in, its prefix kept, by the projects' check", () => {
    const auth = { check: "http://127.0.0.1:3002/admin/api/authcheck/projects", login: "/admin/login", hosts: ["paul.cloud.example"] };
    const rows = [
      { project: "garden", app: "", port: 4000, mount: "/projects/garden" },
      { project: "robotic-arm", app: "", port: 3025, mount: "/projects/robotic-arm", signin: true },
    ];
    const text = renderProjectsConfText(rows, auth);
    assert.match(text, /location \/projects\/garden \{ proxy_hide_header Service-Worker-Allowed; proxy_pass http:\/\/127\.0\.0\.1:4000; \}/);
    assert.equal(text.split("location = /__spiridus/app-auth {").length, 2);
    assert.match(text, /proxy_pass http:\/\/127\.0\.0\.1:3002\/admin\/api\/authcheck\/projects;/);
    assert.match(text, /# robotic-arm\/\(root\) — app basePath must be '\/projects\/robotic-arm'; for those signed in to the admin/);
    const from = text.slice(text.indexOf("location /projects/robotic-arm {"));
    assert.deepEqual(from.slice(0, from.indexOf("\n}") + 2).split("\n").map((l) => l.trim()), [
      "location /projects/robotic-arm {",
      "auth_request /__spiridus/app-auth;",
      "error_page 401 = @spiridus_app_login;",
      "proxy_hide_header Service-Worker-Allowed;",
      "proxy_pass http://127.0.0.1:3025;",
      "}",
    ]);
    // no admin to check with: no route at all, rather than an open one
    for (const none of [undefined, { ...auth, check: "http://evil.example/x" }]) {
      const t = renderProjectsConfText(rows, none);
      assert.ok(!t.includes("location /projects/robotic-arm"), JSON.stringify(none));
      assert.match(t, /# robotic-arm\/\(root\) — for those signed in only, not routed/);
      assert.match(t, /location \/projects\/garden \{/);
    }
    // off (the default): as before
    assert.ok(!renderProjectsConfText(rows.map((r) => ({ ...r, signin: false })), auth).includes("app-auth"));
  });

  it("sends an app run by a command the browser's cookies less the admin's, and hides its worker scope", () => {
    const auth = { check: "http://127.0.0.1:3002/admin/api/authcheck/projects", login: "/admin/login", hosts: [] };
    const text = renderProjectsConfText([{ project: "rts", app: "", port: 4173, mount: "/projects/rts", gated: true }], auth);
    const from = text.slice(text.indexOf("location /projects/rts/ {"));
    const lines = from.slice(0, from.indexOf("\n}") + 2).split("\n").map((l) => l.trim());
    assert.ok(lines.includes("proxy_set_header Cookie $spiridus_cookie;"));
    assert.ok(lines.includes("proxy_hide_header Service-Worker-Allowed;"));
  });

  describe("WebSocket handshakes", () => {
    const auth = { check: "http://127.0.0.1:3002/admin/api/authcheck", login: "/admin/login", hosts: ["paul.cloud.example"] };
    const rows = [
      { project: "garden", app: "", port: 4000, mount: "/projects/garden" },
      { project: "rts", app: "", port: 4173, mount: "/projects/rts", gated: true },
    ];
    const blockOf = (text: string, head: string) => {
      const from = text.slice(text.indexOf(head));
      return from.slice(0, from.indexOf("\n}") + 2).split("\n").map((l) => l.trim());
    };
    const originRule = (text: string) => {
      const m = /^if \(\$spiridus_ws_check ~\* "(.+)"\) \{ set \$spiridus_ws_origin ""; \}$/m.exec(text);
      assert.ok(m, "the Origin rule");
      return new RegExp(m[1], "i");
    };

    it("drops the Origin of a project's dev-resource handshake from this server's own pages, and of nothing else", () => {
      const text = renderProjectsConfText(rows, auth, { guard: null, hosts: ["paul.cloud.example", "bad host;"] });
      // once, at the server's level, before the locations
      const at = text.indexOf("set $spiridus_ws_origin $http_origin;");
      assert.ok(at > 0 && at < text.indexOf("location"));
      assert.equal(text.split("proxy_set_header Origin $spiridus_ws_origin;").length, 2);
      assert.match(text, /^set \$spiridus_ws_upstream "";$/m);
      assert.match(text, /^proxy_set_header X-Spiridus-Upstream \$spiridus_ws_upstream;$/m);
      assert.ok(!text.includes("bad host"));
      const re = originRule(text);
      const drops = [
        "websocket https://paul.cloud.example paul.cloud.example /projects/garden/_next/webpack-hmr",
        "websocket https://paul.cloud.example paul.cloud.example /projects/garden/_next/hmr?id=1",
        "WebSocket http://box.test:18443 box.test:18443 /projects/a/b/__nextjs_original-stack-frame",
        // the box's own other name
        "websocket https://paul.cloud.example 10.0.0.5:3000 /projects/garden/_next/hmr",
      ];
      for (const s of drops) assert.ok(re.test(s), s);
      const keeps = [
        // another site, or one that only starts like this one
        "websocket https://evil.example paul.cloud.example /projects/garden/_next/hmr",
        "websocket https://paul.cloud.example.evil.example paul.cloud.example /projects/garden/_next/hmr",
        "websocket https://box.test box.test.evil.example /projects/garden/_next/hmr",
        "websocket null paul.cloud.example /projects/garden/_next/hmr",
        // no upgrade, another upgrade, no Origin
        " https://paul.cloud.example paul.cloud.example /projects/garden/_next/hmr",
        "h2c https://paul.cloud.example paul.cloud.example /projects/garden/_next/hmr",
        "websocket  paul.cloud.example /projects/garden/_next/hmr",
        // an app's own socket, or the admin's
        "websocket https://paul.cloud.example paul.cloud.example /projects/garden/socket",
        "websocket https://paul.cloud.example paul.cloud.example /admin/_next/webpack-hmr",
        "websocket https://paul.cloud.example paul.cloud.example /admin/pty",
      ];
      for (const s of keeps) assert.ok(!re.test(s), s);
      // no guard: the locations as before
      assert.match(text, /^location \/projects\/garden \{ proxy_hide_header Service-Worker-Allowed; proxy_pass http:\/\/127\.0\.0\.1:4000; \}$/m);
      assert.ok(!text.includes("if ($http_upgrade") && !text.includes("@spiridus_ws"));
    });

    it("with the guard, sends each project's handshakes to it, and to the app when it can't be reached", () => {
      const text = renderProjectsConfText(rows, auth, { guard: 2999, hosts: ["paul.cloud.example"] });
      assert.deepEqual(blockOf(text, "location /projects/garden {"), [
        "location /projects/garden {",
        'if ($http_upgrade ~* "^websocket$") {',
        'set $spiridus_ws_upstream "4000";',
        "proxy_pass http://127.0.0.1:2999;",
        "error_page 502 = @spiridus_ws/projects/garden;",
        "}",
        "proxy_hide_header Service-Worker-Allowed;",
        "proxy_pass http://127.0.0.1:4000;",
        "}",
      ]);
      assert.match(text, /^location @spiridus_ws\/projects\/garden \{ set \$spiridus_ws_upstream ""; proxy_pass http:\/\/127\.0\.0\.1:4000; \}$/m);
      // the gated one: its own variable (an auth_request's subrequest runs the server's `set`s again), signed in first
      const gated = blockOf(text, "location /projects/rts/ {");
      assert.deepEqual(gated.slice(0, 11), [
        "location /projects/rts/ {",
        'set $spiridus_origin "$http_origin $http_host";',
        'set $spiridus_ws_gated "";',
        'if ($spiridus_origin !~* "^( [^ ]+|https?://([^ ]+) \\2|https?://(paul\\.cloud\\.example) [^ ]+)$") { return 403; }',
        'if ($http_upgrade ~* "^websocket$") {',
        'set $spiridus_ws_gated "4173 /projects/rts";',
        "proxy_pass http://127.0.0.1:2999;",
        "error_page 401 = @spiridus_app_login;",
        "error_page 502 = @spiridus_ws/projects/rts;",
        "}",
        "auth_request /__spiridus/app-auth;",
      ]);
      assert.ok(gated.includes("proxy_set_header X-Spiridus-Upstream $spiridus_ws_gated;"));
      assert.ok(gated.includes("proxy_set_header Origin http://127.0.0.1:4173;"));
      const fallback = blockOf(text, "location @spiridus_ws/projects/rts {");
      assert.equal(fallback[1], "rewrite ^/projects/rts(/.*)$ $1 break;");
      assert.ok(fallback.includes('proxy_set_header X-Spiridus-Upstream "";'));
      assert.ok(fallback.includes("proxy_set_header Host 127.0.0.1:4173;"));
      assert.ok(gated.includes("proxy_set_header X-Forwarded-Host $host;") && fallback.includes("proxy_set_header X-Forwarded-Host $host;"));
      assert.equal(fallback.at(-2), "proxy_pass http://127.0.0.1:4173;");
      // no `proxy_set_header` in an `if` (nginx refuses it there)
      for (const block of text.split('if ($http_upgrade ~* "^websocket$") {').slice(1)) assert.ok(!block.slice(0, block.indexOf("}")).includes("proxy_set_header"));
    });

    it("with the guard, a project for those signed in only: its handshakes there once signed in, its own variable and headers", () => {
      const text = renderProjectsConfText([...rows, { project: "privy", app: "", port: 3025, mount: "/projects/privy", signin: true }], auth, { guard: 2999, hosts: ["paul.cloud.example"] });
      const block = blockOf(text, "location /projects/privy {");
      assert.deepEqual(block.slice(0, 10), [
        "location /projects/privy {",
        'set $spiridus_ws_gated "";',
        'if ($http_upgrade ~* "^websocket$") {',
        'set $spiridus_ws_gated "3025";',
        "proxy_pass http://127.0.0.1:2999;",
        "error_page 401 = @spiridus_app_login;",
        "error_page 502 = @spiridus_ws/projects/privy;",
        "}",
        "auth_request /__spiridus/app-auth;",
        "error_page 401 = @spiridus_app_login;",
      ]);
      // proxy_set_header here replaces the server's: all of them again, the include's Origin and Cookie too
      for (const l of [
        "proxy_set_header Host $host;",
        "proxy_set_header X-Forwarded-Proto https;",
        "proxy_set_header X-Forwarded-Host $host;",
        "proxy_set_header Connection $connection_upgrade;",
        "proxy_set_header Origin $spiridus_ws_origin;",
        "proxy_set_header Cookie $spiridus_cookie;",
        "proxy_set_header X-Spiridus-Upstream $spiridus_ws_gated;",
        "proxy_hide_header Service-Worker-Allowed;",
      ]) assert.ok(block.includes(l), l);
      assert.equal(block.at(-2), "proxy_pass http://127.0.0.1:3025;");
      const fallback = blockOf(text, "location @spiridus_ws/projects/privy {");
      assert.ok(fallback.includes('proxy_set_header X-Spiridus-Upstream "";') && fallback.includes("proxy_set_header Cookie $spiridus_cookie;"));
      assert.equal(fallback.at(-2), "proxy_pass http://127.0.0.1:3025;");
      assert.ok(fallback.includes("proxy_set_header X-Forwarded-Host $host;"));
      for (const b of text.split('if ($http_upgrade ~* "^websocket$") {').slice(1)) assert.ok(!b.slice(0, b.indexOf("}")).includes("proxy_set_header"));
    });

    it("never routes to a guard port that isn't one", () => {
      for (const guard of [0, -1, 70000, 3.5]) {
        assert.ok(!renderProjectsConfText(rows, auth, { guard, hosts: [] }).includes("if ($http_upgrade"), String(guard));
      }
    });

    it("lists an app once on the routes page, its fallback and the guard aside", () => {
      const text = renderProjectsConfText(rows.slice(0, 1), auth, { guard: 2999, hosts: [] });
      const { routes } = extractRoutes(parseNginx(`server { listen 3000; ${text} }`, "/opt/project/admin/nginx/projects.conf"), () => true);
      assert.deepEqual(routes.map((r) => `${r.modifier}${r.path} ${r.upstream.kind === "proxy" ? r.upstream.port : r.upstream.kind}`), ["/projects/garden 4000"]);
      const dead = findProblems({ routes, servers: [], listeners: [], apps: [{ appId: 1, project: "garden", app: "", port: 4000, mount: "/projects/garden", running: false }] });
      assert.equal(dead.filter((p) => p.kind === "dead-route").length, 1);
    });
  });

  it("knows a stopped gated app's route by its mount with a slash", () => {
    const top = parseNginx(`server { listen 3000; location /projects/rts/ { auth_request /__spiridus/app-auth; proxy_pass http://127.0.0.1:4173/; } }`, "/opt/project/admin/nginx/projects.conf");
    const { servers, routes } = extractRoutes(top, () => true);
    const apps: AppRow[] = [{ appId: 9, project: "rts", app: "", port: 4173, mount: "/projects/rts", running: false }];
    const dead = findProblems({ routes, servers, listeners: [], apps }).find((p) => p.kind === "dead-route");
    assert.equal(dead?.level, "info");
    assert.deepEqual(dead?.appIds, [9]);
  });

  it("diffs line by line", () => {
    const d = diffLines("a\nb\nc", "a\nB\nc\nd");
    assert.deepEqual(d.map((x) => x.op + x.text), [" a", "-b", "+B", " c", "+d"]);
  });

  it("applies, and puts the previous include back when nginx -t refuses", async () => {
    let file: string | null = "old";
    const io = (ok: boolean) => ({
      read: async () => file,
      write: async (t: string) => { file = t; },
      reload: async () => { if (!ok) throw new Error("nginx: [emerg] duplicate location"); return "nginx reloaded"; },
    });
    assert.deepEqual(await applyWithRollback("new", io(true)), { ok: true, message: "nginx reloaded" });
    assert.equal(file, "new");
    const r = await applyWithRollback("bad", io(false));
    assert.equal(r.ok, false);
    assert.equal(r.rolledBack, true);
    assert.match(r.message, /duplicate location/);
    assert.equal(file, "new");
  });
});
