// Concrete paths → their app-router patterns, for activity events: a page view
// records `/projects/[slug]/files`, never `/projects/genie-brand/files`, and the
// slug goes in its own `project` prop. Kept as a table (not read from the build)
// so the proxy needs no fs; activity-routes.test.ts walks src/app and fails when
// a page or route is added without its line here.

/** Every page.tsx under src/app, as its route. */
export const PAGE_ROUTES = [
  "/",
  "/agent-to-agent",
  "/agents",
  "/agents3d",
  "/boards",
  "/boards/[id]",
  "/browsers",
  "/chief",
  "/chrome",
  "/claude",
  "/comms",
  "/db",
  "/diagrams",
  "/docker",
  "/files",
  "/firewall",
  "/frontier",
  "/login",
  "/logins",
  "/logins/audit",
  "/logs",
  "/nginx",
  "/oauth/consent/[id]",
  "/portal",
  "/processes",
  "/projects",
  "/projects/[slug]",
  "/projects/[slug]/access",
  "/projects/[slug]/files",
  "/projects/[slug]/git",
  "/projects/[slug]/git/[hash]",
  "/projects/[slug]/memory",
  "/projects/[slug]/next",
  "/projects/[slug]/notes",
  "/projects/[slug]/production",
  "/projects/[slug]/railway",
  "/projects/[slug]/servers",
  "/projects/[slug]/vercel",
  "/remote-control",
  "/projects/[slug]/scripts",
  "/projects/[slug]/tasks",
  "/railway",
  "/recipes",
  "/services",
  "/settings",
  "/settings/email",
  "/settings/users",
  "/tasks",
  "/teams",
  "/terminals",
  "/users",
] as const;

/** Every route.ts under src/app/api, as its route. */
export const API_ROUTES = [
  "/api/activity",
  "/api/admin-update",
  "/api/agent-to-agent",
  "/api/agent-to-agent/[id]",
  "/api/agents3d",
  "/api/agents3d/browsers",
  "/api/agents3d/file",
  "/api/agents3d/panes",
  "/api/ask",
  "/api/auth/genie/callback",
  "/api/auth/genie/start",
  "/api/authcheck",
  "/api/authcheck/projects",
  "/api/boards",
  "/api/boards/[id]",
  "/api/boards/[id]/assets",
  "/api/boards/[id]/history",
  "/api/boards/[id]/ops",
  "/api/boards/[id]/star",
  "/api/boards/assets/[board]/[file]",
  "/api/browsers",
  "/api/browsers/[id]",
  "/api/browsers/[id]/command",
  "/api/browsers/[id]/events",
  "/api/browsers/[id]/models",
  "/api/browsers/[id]/ollama/[...path]",
  "/api/browsers/ext/key",
  "/api/browsers/ext/screen",
  "/api/browsers/ext/talk",
  "/api/browsers/ext/terminals",
  "/api/browsers/extension",
  "/api/browsers/pair-code",
  "/api/chief",
  "/api/chief/answers",
  "/api/chief/at-work",
  "/api/chief/attachments",
  "/api/chief/attachments/[id]",
  "/api/chief/attachments/[id]/complete",
  "/api/chief/attachments/[id]/parts/[n]",
  "/api/chief/chat",
  "/api/chief/chat/messages",
  "/api/chief/chat/seen",
  "/api/chief/count",
  "/api/chief/model",
  "/api/chief/project",
  "/api/chief/staff-terminal",
  "/api/chief/team",
  "/api/chief/threads",
  "/api/chief/threads/[id]",
  "/api/chief/tickets",
  "/api/chief/usage",
  "/api/chief/usage/total",
  "/api/chrome",
  "/api/chrome/kill",
  "/api/chrome/pages",
  "/api/chrome/screenshot",
  "/api/claude/comms",
  "/api/claude/login",
  "/api/claude/logs",
  "/api/claude/logs/tail",
  "/api/claude/memories",
  "/api/claude/memories/read",
  "/api/claude/sessions",
  "/api/claude/sessions/transcript",
  "/api/claude/team",
  "/api/client-hang",
  "/api/code-review",
  "/api/code-review/tickets",
  "/api/db/[id]/databases",
  "/api/db/[id]/queries",
  "/api/db/[id]/query",
  "/api/db/[id]/rows",
  "/api/db/[id]/tables",
  "/api/db/[id]/test",
  "/api/db/connections",
  "/api/db/connections/[id]",
  "/api/db/queries/[qid]",
  "/api/diagrams",
  "/api/diagrams/[id]",
  "/api/diagrams/validate",
  "/api/disk",
  "/api/disk/dir",
  "/api/disk-usage",
  "/api/docker",
  "/api/docker/action",
  "/api/docker/logs",
  "/api/docker/stats",
  "/api/feedback",
  "/api/files",
  "/api/files/archive",
  "/api/files/raw",
  "/api/files/upload",
  "/api/files/upload/[id]",
  "/api/firewall",
  "/api/firewall/allowlist",
  "/api/firewall/toggle",
  "/api/git",
  "/api/git/branch",
  "/api/git/checkout",
  "/api/git/commit",
  "/api/git/diff",
  "/api/git/fetch",
  "/api/git/import",
  "/api/git/init",
  "/api/git/merge",
  "/api/git/push",
  "/api/git/remote",
  "/api/git/worktrees",
  "/api/login",
  "/api/logout",
  "/api/logs",
  "/api/logs/server",
  "/api/logs/server/file",
  "/api/logs/server/journal",
  "/api/logs/server/journal/units",
  "/api/logs/server/trim",
  "/api/logs/tail",
  "/api/mcp",
  "/api/mcp/resource-metadata",
  "/api/narrate",
  "/api/nginx",
  "/api/nginx/file",
  "/api/oauth/.well-known/oauth-authorization-server",
  "/api/oauth/.well-known/openid-configuration",
  "/api/oauth/authorize",
  "/api/oauth/consent/[id]",
  "/api/oauth/jwks",
  "/api/oauth/token",
  "/api/peer",
  "/api/peer/[...rest]",
  "/api/peer/armata",
  "/api/peer/armata/[server]/v1/[op]",
  "/api/peer/armata/[server]/v1/[op]/[job]",
  "/api/peer/files",
  "/api/peer/files/[id]",
  "/api/peer/files/[id]/complete",
  "/api/peer/files/[id]/parts/[n]",
  "/api/peer/frontier",
  "/api/peer/frontier/[server]/v1/[op]",
  "/api/peer/frontier/[server]/v1/[op]/[job]",
  "/api/peer/messages",
  "/api/processes",
  "/api/portal-extension",
  "/api/portal/chat",
  "/api/portal/files/[id]",
  "/api/portal/logs",
  "/api/portal/me",
  "/api/portal/memory",
  "/api/portal/messages",
  "/api/portal/people",
  "/api/portal/restart",
  "/api/portal/tickets",
  "/api/portal/tickets/[id]",
  "/api/portal/tickets/[id]/comments",
  "/api/portal/tickets/[id]/discovery",
  "/api/portal/tickets/[id]/start",
  "/api/processes/kill",
  "/api/project-memory",
  "/api/project-memory/history",
  "/api/projects",
  "/api/projects/[slug]/rename",
  "/api/projects/[slug]/scripts",
  "/api/projects/[slug]/star",
  "/api/projects/[slug]/tasks",
  "/api/projects/[slug]/railway",
  "/api/projects/[slug]/servers",
  "/api/projects/[slug]/servers/log",
  "/api/projects/[slug]/vercel",
  "/api/projects/[slug]/tasks/[taskId]/attachments",
  "/api/projects/[slug]/tasks/[taskId]/discovery",
  "/api/projects/[slug]/tasks/events",
  "/api/railway/deployments",
  "/api/railway/logs",
  "/api/railway/projects",
  "/api/run-status",
  "/api/scan",
  "/api/services",
  "/api/services/action",
  "/api/services/logs",
  "/api/sessions",
  "/api/stats",
  "/api/stats/history",
  "/api/task-attachments/[id]",
  "/api/team/tasks",
  "/api/teams",
  "/api/terminals",
  "/api/terminals/[name]",
  "/api/terminals/[name]/chief",
  "/api/terminals/[name]/cockpit",
  "/api/terminals/[name]/image",
  "/api/terminals/pastes/[file]",
  "/api/voice/call",
  "/api/voice/call/[id]/end",
  "/api/voice/tool",
  "/api/widgets/cron",
  "/api/widgets/docker",
  "/api/widgets/errors",
  "/api/widgets/git",
  "/api/widgets/health",
  "/api/widgets/memory",
  "/api/widgets/signins",
  "/api/widgets/tickets",
] as const;

/**
 * Mutating /api calls that aren't someone doing something: the login routes
 * (auth.* events instead), the page-view beacon, and what the UI fires on its
 * own (Jarvis narration, speech, the diagram editor's live validation, each part of a chat attachment's upload: its
 * start and end are the actions; a voice call's tool calls, which its agent makes: the call's start and end are the
 * actions, and each tool call is in the Claude connector's audit).
 */
const NOT_ACTIONS = new Set([
  "/api/activity",
  "/api/chief/attachments/[id]/parts/[n]",
  "/api/client-hang",
  "/api/auth/genie/callback",
  "/api/login",
  "/api/logout",
  "/api/narrate",
  "/api/diagrams/validate",
  "/api/voice/tool",
]);

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

type Compiled = { pattern: string; parts: string[]; rank: number[] };

// Static segments beat dynamic ones beat catch-alls, left to right, so
// /api/boards/assets/x/y is the assets route and not /api/boards/[id]/….
function compile(routes: readonly string[]): Compiled[] {
  return routes
    .map((pattern) => {
      const parts = pattern.split("/").filter(Boolean);
      const rank = parts.map((p) => (p.startsWith("[...") || p.startsWith("[[...") ? 2 : p.startsWith("[") ? 1 : 0));
      return { pattern, parts, rank };
    })
    .sort((a, b) => {
      for (let i = 0; i < Math.max(a.rank.length, b.rank.length); i++) {
        const d = (a.rank[i] ?? -1) - (b.rank[i] ?? -1);
        if (d) return d;
      }
      return 0;
    });
}

const PAGES = compile(PAGE_ROUTES);
const APIS = compile(API_ROUTES);

export type RouteMatch = { pattern: string; params: Record<string, string> };

function match(path: string, table: Compiled[]): RouteMatch | null {
  let segs: string[];
  try {
    segs = path.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return null; // malformed %-escape
  }
  for (const r of table) {
    const params: Record<string, string> = {};
    let ok = true;
    let i = 0;
    for (; i < r.parts.length; i++) {
      const p = r.parts[i];
      const optional = p.startsWith("[[...");
      if (p.startsWith("[...") || optional) {
        if (!optional && i >= segs.length) ok = false;
        else params[p.replace(/^\[+\.\.\.|\]+$/g, "")] = segs.slice(i).join("/");
        i = segs.length;
        break;
      }
      if (i >= segs.length) {
        ok = false;
        break;
      }
      if (p.startsWith("[")) params[p.slice(1, -1)] = segs[i];
      else if (p !== segs[i]) {
        ok = false;
        break;
      }
    }
    if (ok && i === segs.length) return { pattern: r.pattern, params };
  }
  return null;
}

/** A page's pattern for a basePath-stripped pathname (no query), null if it isn't a page. */
export function matchPage(path: string): RouteMatch | null {
  return match(path, PAGES);
}

export function matchApi(path: string): RouteMatch | null {
  return match(path, APIS);
}

/** Props of a page.view for this pathname, null when it is no page of ours. */
export function pageViewProps(path: string): { path: string; project?: string } | null {
  const m = matchPage(path);
  if (!m) return null;
  return m.params.slug !== undefined && m.pattern.startsWith("/projects/[slug]")
    ? { path: m.pattern, project: m.params.slug }
    : { path: m.pattern };
}

/** Props of an action for a mutating /api request, null when it isn't one we record. */
export function apiActionProps(
  method: string,
  path: string,
): { name: string; project?: string } | null {
  const verb = method.toUpperCase();
  if (!MUTATING.has(verb)) return null;
  const m = matchApi(path);
  if (!m || NOT_ACTIONS.has(m.pattern)) return null;
  const name = `${verb} ${m.pattern}`;
  return m.params.slug !== undefined && m.pattern.startsWith("/api/projects/[slug]")
    ? { name, project: m.params.slug }
    : { name };
}
