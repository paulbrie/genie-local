import "server-only";

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { eq } from "drizzle-orm";

import { db } from "@/db";
import { apps, projects } from "@/db/schema";
import {
  DEFAULT_PORT_POLICY, applyWithRollback, diffLines, expandIncludes, extractRoutes, findProblems, parseNginx,
  portChangeConflicts, renderProjectsConfText, type AppAuth, type AppRow, type ConfRow, type Conflict, type DiffLine, type ListenerInfo,
  type PortPolicy, type Problem, type Route, type ServerInfo, type WsRoutes,
} from "@/lib/nginx-routes";
import { readListeners } from "@/lib/listeners";
import { signinRequiredSql } from "@/lib/project-signin";
import { isAppServerRunning } from "@/lib/run-slug";
import { listRunningSlugs } from "@/lib/runner";
import { wsGuardPort } from "@/lib/ws-guard";

const execFileAsync = promisify(execFile);

/** Genie-owned file that the main Nginx server block `include`s. */
const PROJECTS_CONF_PATH =
  process.env.NGINX_PROJECTS_CONF ?? "/opt/project/admin/nginx/projects.conf";
/** Root-owned helper genie may run passwordless (only `nginx -t && reload`). */
const RELOAD_CMD =
  process.env.NGINX_RELOAD_CMD ?? "/usr/local/bin/ft-nginx-reload";

/**
 * Public mount path for an app. A project with a single app mounts at the
 * project root (`/projects/<project>`); otherwise each app gets its own segment
 * (`/projects/<project>/<app>`). The app's Next `basePath` must equal this.
 */
export function mountPath(
  proj: string,
  app: string,
  singleApp: boolean,
): string {
  return app === "" || singleApp
    ? `/projects/${proj}`
    : `/projects/${proj}/${app}`;
}

/** The admin's public hosts (APP_PUBLIC_HOSTS): its pages' origins, and so every project's. */
const publicHosts = () => (process.env.APP_PUBLIC_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);

/**
 * The admin nginx asks whether a request to an app behind the sign-in (run by a command, or of a project for those
 * signed in only) is signed in: the live one, on the loopback with its base path, whichever instance writes the
 * include; `NGINX_APP_AUTH_ADMIN` for another (a test instance). Its check is /api/authcheck/projects, by the
 * projects' gate cookie (the session cookie never comes to /projects/…; /vscode/ keeps /api/authcheck). Its public
 * hosts are the writer's APP_PUBLIC_HOSTS.
 */
function appAuth(): AppAuth {
  const base = new URL(process.env.NGINX_APP_AUTH_ADMIN ?? "http://127.0.0.1:3002/admin");
  const prefix = base.pathname.replace(/\/+$/, "");
  return {
    check: `${base.origin}${prefix}/api/authcheck/projects`,
    login: `${prefix}/login`,
    hosts: publicHosts(),
  };
}

/** The WebSocket handshakes' rules: the guard while it answers (src/lib/ws-guard.ts), whichever instance writes. */
async function wsRoutes(): Promise<WsRoutes> {
  return { guard: await wsGuardPort(), hosts: publicHosts() };
}

/**
 * Every app with its port and mount path (and an id), in the include's order; `gated` when it runs by a set command,
 * `signin` when its project is for those signed in only (project-signin.ts; every project public before 0058).
 */
async function appConfRows(): Promise<(ConfRow & { appId: number })[]> {
  // All apps (to know per-project counts), plus ports for routing.
  const rows = await db
    .select({ appId: apps.id, proj: projects.slug, app: apps.slug, port: apps.port, runCommand: apps.runCommand, signin: signinRequiredSql })
    .from(apps)
    .innerJoin(projects, eq(apps.projectId, projects.id))
    .orderBy(projects.slug, apps.slug);

  const appsPerProject = new Map<string, number>();
  for (const r of rows) {
    appsPerProject.set(r.proj, (appsPerProject.get(r.proj) ?? 0) + 1);
  }
  return rows.map((r) => ({
    appId: r.appId,
    project: r.proj,
    app: r.app,
    port: r.port,
    mount: mountPath(r.proj, r.app, appsPerProject.get(r.proj) === 1),
    gated: !!r.runCommand,
    signin: !!r.signin,
  }));
}

/** The ports apps have (to offer a free one). */
export async function appPorts(): Promise<number[]> {
  return (await appConfRows()).flatMap((r) => (r.port === null ? [] : [r.port]));
}

export async function renderProjectsConf(): Promise<string> {
  const [rows, ws] = await Promise.all([appConfRows(), wsRoutes()]);
  return renderProjectsConfText(rows, appAuth(), ws);
}

export type NginxApplyResult = {
  ok: boolean;
  message: string;
  rolledBack?: boolean;
};

/** Write `conf` as the projects include and reload; the previous include back if nginx -t refuses (T242). */
async function applyConf(conf: string): Promise<NginxApplyResult> {
  return applyWithRollback(conf, {
    read: () => fs.readFile(PROJECTS_CONF_PATH, "utf8").catch(() => null),
    write: async (text) => {
      await fs.mkdir(path.dirname(PROJECTS_CONF_PATH), { recursive: true });
      await fs.writeFile(PROJECTS_CONF_PATH, text, "utf8");
    },
    reload: async () => {
      try {
        // `sudo -n`: never prompt; the sudoers rule allows only RELOAD_CMD.
        const { stdout, stderr } = await execFileAsync("sudo", ["-n", RELOAD_CMD], {
          timeout: 15000,
        });
        return stdout || stderr || "nginx reloaded";
      } catch (e) {
        const err = e as { stderr?: string; message?: string };
        throw new Error((err.stderr || err.message || "").trim());
      }
    },
  });
}

/**
 * Regenerate the projects include from the DB and reload Nginx via the
 * locked-down helper. Safe to call after any port change.
 */
export async function applyNginx(): Promise<NginxApplyResult> {
  return applyConf(await renderProjectsConf());
}

/**
 * The include brought in line with the DB and the guard when it isn't (the live admin's, at its start and when the
 * WebSocket guard comes or goes: src/lib/ws-guard.ts), so a deploy's change to what's generated reaches nginx with no
 * port to change. nginx -t refusing it puts the previous one back, routes untouched. What it did, or null for nothing.
 */
export async function syncProjectsConf(why: string): Promise<string | null> {
  const [rendered, onDisk] = await Promise.all([renderProjectsConf(), fs.readFile(PROJECTS_CONF_PATH, "utf8").catch(() => null)]);
  if (rendered === onDisk) return null;
  const r = await applyConf(rendered);
  return `${why}: ${r.ok ? "written and reloaded" : r.message}`;
}

// ---- the routes page (T242) ----------------------------------------------------

/** The config root: nginx.conf's directory, where relative includes resolve. */
const NGINX_ROOT = process.env.NGINX_ROOT ?? "/etc/nginx";

/** An include pattern's files: a glob (`*`) in the last segment only, as the box's configs use. */
async function resolveInclude(pattern: string): Promise<{ file: string; text: string }[]> {
  const abs = path.isAbsolute(pattern) ? pattern : path.join(NGINX_ROOT, pattern);
  const dir = path.dirname(abs), base = path.basename(abs);
  let names: string[];
  if (base.includes("*")) {
    const re = new RegExp(`^${base.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
    names = (await fs.readdir(dir).catch(() => [] as string[])).filter((n) => re.test(n)).sort();
  } else {
    names = [base];
  }
  const out: { file: string; text: string }[] = [];
  for (const n of names) {
    const file = path.join(dir, n);
    const text = await fs.readFile(file, "utf8").catch(() => null);
    if (text !== null) out.push({ file, text });
  }
  return out;
}

export type RouteSnapshot = {
  servers: ServerInfo[];
  routes: Route[];
  listeners: ListenerInfo[];
  apps: AppRow[];
  problems: Problem[];
  /** the generated include's path, and whether what's on disk matches the DB */
  generatedPath: string;
  generatedInSync: boolean;
  policy: PortPolicy;
  /** a subdomain route needs a one-time root include and the gateway (T242: not set up) */
  subdomainsEnabled: boolean;
  error?: string;
};

async function appRows(): Promise<AppRow[]> {
  const running = new Set(await listRunningSlugs().catch(() => [] as string[]));
  return (await appConfRows()).map((r) => ({ ...r, running: isAppServerRunning(running, r.project, r.app) }));
}

/** Everything the Nginx routes page shows: read from the config files, `ss`, the DB and the runner. */
export async function loadRouteSnapshot(): Promise<RouteSnapshot> {
  const generatedPath = path.resolve(PROJECTS_CONF_PATH);
  const [mainText, ls, appList, onDisk, rendered] = await Promise.all([
    fs.readFile(path.join(NGINX_ROOT, "nginx.conf"), "utf8").catch(() => null),
    readListeners(),
    appRows(),
    fs.readFile(PROJECTS_CONF_PATH, "utf8").catch(() => null),
    renderProjectsConf(),
  ]);
  const base = { listeners: ls, apps: appList, generatedPath, generatedInSync: onDisk === rendered, policy: DEFAULT_PORT_POLICY, subdomainsEnabled: false };
  if (mainText === null) {
    return { ...base, servers: [], routes: [], problems: [], error: `${path.join(NGINX_ROOT, "nginx.conf")} could not be read` };
  }
  const top = await expandIncludes(parseNginx(mainText, path.join(NGINX_ROOT, "nginx.conf")), resolveInclude);
  const { servers, routes } = extractRoutes(top, (f) => path.resolve(f) === generatedPath);
  return { ...base, servers, routes, problems: findProblems({ routes, servers, listeners: ls, apps: appList }) };
}

export type PortChangePreview = { conflicts: Conflict[]; diff: DiffLine[]; changed: boolean };

/** What giving `appId` the port `port` would do: the conflicts, and the generated include's diff. */
export async function previewPortChange(appId: number, port: number | null): Promise<PortChangePreview> {
  const [rows, ls, appList, ws] = await Promise.all([appConfRows(), readListeners(), appRows(), wsRoutes()]);
  const conflicts = portChangeConflicts(appId, port, appList, ls);
  const before = renderProjectsConfText(rows, appAuth(), ws);
  const after = renderProjectsConfText(rows.map((r) => (r.appId === appId ? { ...r, port } : r)), appAuth(), ws);
  return { conflicts, diff: diffLines(before, after), changed: before !== after };
}

/** The guard (T241/T242): the reason another app's port can't be given to `appId`, or null. */
export async function portTakenBy(appId: number, port: number | null): Promise<string | null> {
  if (port === null) return null;
  const other = (await appConfRows()).find((r) => r.appId !== appId && r.port === port);
  return other ? `Port ${port} is already ${other.project}/${other.app || "(root)"}'s: give each app its own port.` : null;
}
