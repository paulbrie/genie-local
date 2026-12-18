import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/**
 * One row per top-level project directory under PROJECTS_ROOT.
 * A project is a container that holds one or more apps (sub-projects).
 * `slug` is the directory name and the stable external identifier.
 */
export const projects = pgTable(
  "projects",
  {
    id: serial("id").primaryKey(),
    slug: text("slug").notNull(),
    path: text("path").notNull(),
    name: text("name"),
    archived: boolean("archived").notNull().default(false),
    // Warn when what the project runs passes this much memory (MB); null = no limit (src/lib/project-memory).
    memLimitMb: integer("mem_limit_mb"),
    // One ticket at a time: a second one isn't claimed, delegated or started while another is held (src/lib/project-lock.ts,
    // tools/local-genie-mcp). Off unless the owner turns it on (the Access tab).
    oneAtATime: boolean("one_at_a_time").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [uniqueIndex("projects_slug_uq").on(t.slug)],
);

/**
 * An app (sub-project) inside a project: an immediate subdirectory that has a
 * `.git` and/or `package.json` (e.g. shop/server-app, shop/server-admin). When a
 * project directory is itself an app, a single app with `slug = ''` is used.
 */
export const apps = pgTable(
  "apps",
  {
    id: serial("id").primaryKey(),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(), // dir name relative to the project; '' = root app
    path: text("path").notNull(),
    name: text("name"),
    isGit: boolean("is_git").notNull().default(false),
    // Local port this app's live server listens on; drives Nginx routing for
    // /projects/<project>/<app>/. Null = not routed yet.
    port: integer("port"),
    // How the runner starts its scripts (src/lib/run-isolation.ts): 'process' (on
    // the box, in a systemd scope of its own) or 'docker'; the image (null = Node
    // at the app's pinned / the host's major); caps in MB and cores (null = none).
    runIsolation: text("run_isolation").notNull().default("process"),
    runImage: text("run_image"),
    runMemMaxMb: integer("run_mem_max_mb"),
    runCpus: real("run_cpus"),
    // An app with no package.json: the command line its run starts (`sh -c`, in its folder, PORT from `port`), set by
    // someone signed in to the admin, never taken from the repository (src/lib/app-command-core.ts). Null = none. An
    // app with one is routed with its prefix stripped and only for those signed in (nginx-routes.ts, renderProjectsConfText).
    runCommand: text("run_command"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [uniqueIndex("apps_project_slug_uq").on(t.projectId, t.slug)],
);

/**
 * Point-in-time capture of one app's live signals. Rows accumulate so the
 * dashboard can show history/trends per app.
 */
export const statusSnapshots = pgTable("status_snapshots", {
  id: serial("id").primaryKey(),
  appId: integer("app_id")
    .notNull()
    .references(() => apps.id, { onDelete: "cascade" }),
  capturedAt: timestamp("captured_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  gitBranch: text("git_branch"),
  gitDirty: boolean("git_dirty"),
  ahead: integer("ahead"),
  behind: integer("behind"),
  lastCommitAt: timestamp("last_commit_at", { withTimezone: true }),
  lastCommitHash: text("last_commit_hash"),
  dirMtime: timestamp("dir_mtime", { withTimezone: true }),
  // bigint (mode: number): a project dir can exceed 2^31 bytes (~2.15 GB) — with
  // node_modules etc. — which overflows int4 and fails the snapshot insert.
  sizeBytes: bigint("size_bytes", { mode: "number" }),
  // Full app signal blob (package.json scripts, file presence flags, errors…)
  raw: jsonb("raw"),
});

/** Notes are attached to the project as a whole (not individual apps). */
export const notes = pgTable("notes", {
  id: serial("id").primaryKey(),
  projectId: integer("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  body: text("body").notNull(),
  // Manual sort order within a project (smaller = higher in the list).
  position: integer("position").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/** Tasks are attached to the project as a whole (not individual apps). */
export const tasks = pgTable("tasks", {
  id: serial("id").primaryKey(),
  projectId: integer("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  description: text("description"),
  // 'open' | 'in_progress' | 'done' (TASK_STATUSES). The source of truth; a DB
  // trigger (migration 0010) keeps `done` in step for older writers.
  status: text("status").notNull().default("open"),
  done: boolean("done").notNull().default(false),
  // The commit that finished the task (for done tasks).
  commitSha: text("commit_sha"),
  // The terminal (Claude session, by its admin name) the task was delegated to.
  assignee: text("assignee"),
  assignedAt: timestamp("assigned_at", { withTimezone: true }),
  // An agent's claim on the task (local-genie's claim_task): the assignee holds it while its terminal is open, or
  // until then (an agent outside the admin's terminals renews it); past both, another agent may claim it.
  claimedUntil: timestamp("claimed_until", { withTimezone: true }),
  // Manual sort order within a project (smaller = higher in the list).
  position: integer("position").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const TASK_STATUSES = ["open", "in_progress", "done"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/**
 * A file attached to a task (uploaded or pasted in the admin, or attached by
 * Claude through the MCP). The bytes live on disk under TASK_ATTACHMENTS_DIR at
 * `path` (relative), so agents can read them directly.
 */
export const taskAttachments = pgTable("task_attachments", {
  id: serial("id").primaryKey(),
  taskId: integer("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  mime: text("mime").notNull(),
  size: bigint("size", { mode: "number" }).notNull(),
  path: text("path").notNull(),
  author: text("author").notNull().default("user"),
  // Set when the file came with a comment (shown under it in the thread); null = the ticket's own files.
  commentId: integer("comment_id").references(() => taskComments.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/**
 * A comment thread on a task, so the user and Claude (via the local-genie MCP
 * `add_task_comment` tool) can talk about one specific task.
 */
export const taskComments = pgTable("task_comments", {
  id: serial("id").primaryKey(),
  taskId: integer("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  // 'user' (written in the admin UI) | 'claude' (written through the MCP).
  author: text("author").notNull().default("user"),
  body: text("body").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/**
 * Every admin login attempt and logout: who tried (IP, browser, the username
 * typed; never the password), and for a failure, why.
 */
export const adminLogins = pgTable("admin_logins", {
  id: serial("id").primaryKey(),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  // 'login' | 'logout'
  event: text("event").notNull().default("login"),
  ok: boolean("ok").notNull(),
  // For a failed login (LOGIN_FAILURES): 'wrong_password' | 'unknown_user' | …
  reason: text("reason"),
  username: text("username"),
  ip: text("ip"),
  userAgent: text("user_agent"),
  // The session this login opened / this logout ended (admin_sessions.id).
  sessionId: text("session_id"),
  // Who, for a Sign in with Genie attempt (the Google account's email) and a
  // logout of that person's session; null for the shared password login.
  email: text("email"),
  // 'password' (the shared login form) | 'genie' (Sign in with Genie); null on logouts and older rows.
  via: text("via"),
});

/**
 * Admin sessions, keyed by a hash of the session cookie (the cookie itself is
 * a stateless signed token). The top bar's heartbeat keeps last_seen_at fresh
 * while a tab is open: seen in the last minute = connected.
 */
export const adminSessions = pgTable("admin_sessions", {
  id: text("id").primaryKey(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  ip: text("ip"),
  userAgent: text("user_agent"),
  // 'login' (the password form) | 'genie' (Sign in with Genie) | 'token' (a cookie first seen elsewhere, e.g. `npm run session`)
  via: text("via").notNull().default("login"),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  // The person the session is (its cookie's `user:<email>`); null for the shared admin login.
  email: text("email"),
});

/**
 * Local accounts: who may Sign in with Genie (Google, brokered by the genie
 * manager) on this server. The manager vouches that the person is a member of
 * the server's genie project; an enabled row here is this server's own say.
 * The shared ADMIN_USER / ADMIN_PASSWORD login doesn't use it.
 */
export const adminUsers = pgTable(
  "admin_users",
  {
    id: serial("id").primaryKey(),
    // Lowercased (the manager sends it lowercased too).
    email: text("email").notNull(),
    name: text("name").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("admin_users_email_key").on(t.email),
    check("admin_users_email_lower", sql`${t.email} = lower(${t.email})`),
  ],
);

/**
 * Sign in with Genie assertions already used, by `jti`, kept until they expire
 * so one can't be posted twice. In the database rather than in memory so prod
 * and dev (same instance, same audience) and a restart all share it.
 */
export const adminSsoJtis = pgTable("admin_sso_jtis", {
  jti: text("jti").primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

/**
 * A project recipe: a reusable prompt for starting (or extending) a kind of
 * project, e.g. "Next.js + Drizzle admin app". Saved in the admin's Recipes
 * page; agents read them through the local-genie MCP (list_recipes / get_recipe).
 */
export const projectRecipes = pgTable(
  "project_recipes",
  {
    id: serial("id").primaryKey(),
    name: text("name").notNull(),
    // What kind of project it makes, for grouping (e.g. "Next.js app").
    kind: text("kind"),
    // One line: when to use it.
    description: text("description"),
    // The prompt itself (markdown).
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("project_recipes_name_key").on(t.name)],
);

/**
 * A saved database connection for the DB explorer. Password is encrypted. One found on this box (a project's env
 * file, a database container: lib/db-discovery.ts) has its `auto_key` and follows what was found; null: added by hand.
 */
export const connections = pgTable("connections", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  engine: text("engine").notNull(), // 'postgres' | 'mysql'
  host: text("host").notNull(),
  port: integer("port").notNull(),
  username: text("username").notNull(),
  passwordEnc: text("password_enc"), // AES-GCM ciphertext (nullable = no password)
  defaultDatabase: text("default_database"),
  autoKey: text("auto_key").unique(), // engine|host|port|user, for one found on this box
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/** A saved SQL query, scoped to a connection + database name. */
export const savedQueries = pgTable("saved_queries", {
  id: serial("id").primaryKey(),
  connectionId: integer("connection_id")
    .notNull()
    .references(() => connections.id, { onDelete: "cascade" }),
  database: text("database").notNull(),
  name: text("name").notNull(),
  sql: text("sql").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/**
 * A saved diagram authored as plain-text source (Mermaid by default). Kept as
 * text so agents can create/update diagrams by writing the source directly,
 * either through the UI or the `/api/diagrams` endpoint.
 */
export const diagrams = pgTable("diagrams", {
  id: serial("id").primaryKey(),
  title: text("title").notNull(),
  // Diagram language of `source`. Only 'mermaid' is rendered today; kept as a
  // column so other text formats (d2, dot) can be added without a migration.
  format: text("format").notNull().default("mermaid"),
  source: text("source").notNull(),
  // Soft-delete marker: non-null = archived (hidden from the main list but
  // restorable). Null = active.
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/**
 * A collaborative whiteboard (/boards). The whole board lives in `doc` (see
 * src/lib/boards/core.mjs): the board hub in server.mjs keeps open boards in
 * memory and writes `doc` back a moment after each edit, so rows are only
 * read directly while nobody has the board open.
 */
export const boards = pgTable("boards", {
  id: serial("id").primaryKey(),
  title: text("title").notNull(),
  doc: jsonb("doc").notNull().default({}),
  // The display name of whoever created it (the admin has one shared login).
  createdBy: text("created_by"),
  // Soft-delete marker, as for diagrams: non-null = archived.
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/**
 * A board as it stood at one moment. The hub writes one every so often while
 * people work, and always just before Claude or an agent changes anything, so a
 * run that reshuffles the board can be rewound.
 */
export const boardSnapshots = pgTable(
  "board_snapshots",
  {
    id: serial("id").primaryKey(),
    boardId: integer("board_id")
      .notNull()
      .references(() => boards.id, { onDelete: "cascade" }),
    doc: jsonb("doc").notNull(),
    // Why it was taken, when that's worth saying ("before Claude's changes").
    label: text("label"),
    // Who changed anything since the previous one, and how many changes.
    authors: text("authors"),
    changes: integer("changes").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("board_snapshots_board_time").on(t.boardId, t.createdAt)],
);

/**
 * A project's Vercel link (its Vercel tab): an access token (AES-GCM, src/lib/crypto.ts, never sent back to the
 * browser), the team it works in (null = the token's personal account) and the Vercel project it shows.
 */
export const projectVercel = pgTable("project_vercel", {
  projectId: integer("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  tokenEnc: text("token_enc").notNull(),
  tokenHint: text("token_hint").notNull(),
  teamId: text("team_id"),
  vercelProjectId: text("vercel_project_id"),
  vercelProjectName: text("vercel_project_name"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A problem seen in a project's production on Vercel (its Vercel tab): runtime errors and warnings and 5xx
 * responses, collected from Vercel's live logs by src/lib/vercel-collector.ts (Vercel keeps no history its API
 * serves), and failed production builds. Same problem, same `fingerprint` (ids and numbers taken out): one row,
 * counted. A ticket made from it is `task_id`; dismissing hides it until it happens again.
 */
export const vercelIssues = pgTable(
  "vercel_issues",
  {
    id: serial("id").primaryKey(),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    fingerprint: text("fingerprint").notNull(),
    // "runtime" | "build"
    kind: text("kind").notNull(),
    // "error" | "warning"
    level: text("level").notNull(),
    title: text("title").notNull(),
    // the latest occurrence's full message (cut to a few KB)
    sample: text("sample").notNull().default(""),
    // the latest few: { at, path, method, status, message, deployment }
    recent: jsonb("recent").notNull().default([]),
    // distinct request paths it was seen on (a few)
    paths: jsonb("paths").notNull().default([]),
    count: integer("count").notNull().default(0),
    firstSeen: timestamp("first_seen", { withTimezone: true }).notNull().defaultNow(),
    lastSeen: timestamp("last_seen", { withTimezone: true }).notNull().defaultNow(),
    lastDeploymentId: text("last_deployment_id"),
    taskId: integer("task_id"),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("vercel_issues_project_fingerprint_key").on(t.projectId, t.fingerprint), index("vercel_issues_project_last").on(t.projectId, t.lastSeen)],
);

/**
 * A project's Railway link (its Railway tab): the Railway project and environment it shows, how far the
 * production-problem collector has read their logs, and a token of the project's own when it has one (AES-GCM, never
 * sent back to the browser) of one of Railway's kinds: an account's, a workspace's, or a project's (bound to one
 * project and environment). No token of its own: the box's (RAILWAY_API_TOKEN, the Railway explorer's).
 */
export const projectRailway = pgTable("project_railway", {
  projectId: integer("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  tokenEnc: text("token_enc"),
  tokenHint: text("token_hint"),
  // "account" | "workspace" | "project" (the box's token is an account's)
  tokenKind: text("token_kind"),
  workspaceId: text("workspace_id"),
  railwayProjectId: text("railway_project_id"),
  railwayProjectName: text("railway_project_name"),
  environmentId: text("environment_id"),
  environmentName: text("environment_name"),
  // the collector (src/lib/railway-collector.ts) has read the logs up to here
  collectedUntil: timestamp("collected_until", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A problem seen in a project's production on Railway (its Railway tab), as vercel_issues for Vercel: error and warning
 * lines from its services' logs and 5xx responses (`runtime`), failed builds (`build`) and crashed deployments
 * (`crash`), read by src/lib/railway-collector.ts. Same problem, same `fingerprint`: one row, counted.
 */
export const railwayIssues = pgTable(
  "railway_issues",
  {
    id: serial("id").primaryKey(),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    fingerprint: text("fingerprint").notNull(),
    // "runtime" | "build" | "crash"
    kind: text("kind").notNull(),
    // "error" | "warning"
    level: text("level").notNull(),
    title: text("title").notNull(),
    sample: text("sample").notNull().default(""),
    // the latest few: { at, path, method, status, message, deployment, service }
    recent: jsonb("recent").notNull().default([]),
    paths: jsonb("paths").notNull().default([]),
    // the services it was seen in (names)
    services: jsonb("services").notNull().default([]),
    count: integer("count").notNull().default(0),
    firstSeen: timestamp("first_seen", { withTimezone: true }).notNull().defaultNow(),
    lastSeen: timestamp("last_seen", { withTimezone: true }).notNull().defaultNow(),
    lastDeploymentId: text("last_deployment_id"),
    taskId: integer("task_id"),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("railway_issues_project_fingerprint_key").on(t.projectId, t.fingerprint), index("railway_issues_project_last").on(t.projectId, t.lastSeen)],
);

/**
 * Where a project runs in production (its Production tab): the URL, and free notes
 * (hosting, how it deploys, accounts…). One row per project; more fields can join it.
 */
export const projectProduction = pgTable("project_production", {
  projectId: integer("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  url: text("url").notNull(),
  notes: text("notes").notNull().default(""),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A repo's GitHub remote and access token, set in its project's Git tab. `app` is the repo
 * within the project ('' = the project dir itself), as the Git tab's repo picker has it.
 * The URL becomes the repo's `origin`; the token (AES-GCM, src/lib/crypto.ts) is only ever
 * handed to git as an auth header for that host, in the environment (src/lib/git-auth.ts),
 * never written into .git/config or the URL.
 */
export const gitCredentials = pgTable(
  "git_credentials",
  {
    id: serial("id").primaryKey(),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    app: text("app").notNull().default(""),
    remoteUrl: text("remote_url").notNull(),
    tokenEnc: text("token_enc"),
    // The token's last 4 characters, to tell which one is saved without decrypting it.
    tokenHint: text("token_hint"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("git_credentials_project_app_key").on(t.projectId, t.app)],
);

/**
 * A browser paired with the Spiridush Chrome extension (/browsers, server/browser-bridge.mjs).
 * The extension keeps `token` (shown once, at pairing) and says hello with it on every
 * connection; only its SHA-256 is stored. Revoking sets `revoked_at` and drops the socket.
 */
export const browserLinks = pgTable(
  "browser_links",
  {
    id: serial("id").primaryKey(),
    // What the person named it in the extension ("Paul's laptop").
    name: text("name").notNull(),
    // "chrome" (the Spiridush Bridge extension) or "desktop" (the Spiridush Desktop app: a whole computer).
    kind: text("kind").notNull().default("chrome"),
    tokenHash: text("token_hash").notNull(),
    // Who made the pairing code (an email, or "admin" for the shared login).
    createdBy: text("created_by"),
    // The extension's last hello: user agent, platform, extension version.
    info: jsonb("info").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    // A computer (Spiridush Desktop) whose local models (Ollama) stand in for this server's own, on its loopback
    // port 11434 (server/ollama-gateway.mjs): one at a time (setServesOllama clears the others).
    servesOllama: boolean("serves_ollama").notNull().default(false),
  },
  (t) => [uniqueIndex("browser_links_token_hash_key").on(t.tokenHash)],
);

/**
 * Someone the owner lets manage a project from outside the server, through the project portal (/portal, /api/portal;
 * src/lib/portal). The invitation link carries `token` (shown once); only its SHA-256 is stored. `role`: 'read' |
 * 'ticket' | 'delegate' (PORTAL_ROLES). Revoking sets `revoked_at`: the link stops working at once.
 */
export const portalUsers = pgTable(
  "portal_users",
  {
    id: serial("id").primaryKey(),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    email: text("email"),
    role: text("role").notNull().default("ticket"),
    tokenHash: text("token_hash").notNull(),
    // Who invited them (an email, or "admin" for the shared login).
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("portal_users_token_hash_key").on(t.tokenHash), index("portal_users_project").on(t.projectId)],
);

/** What outside users did through the portal (and what was done to their access), newest read first in the Access tab. */
export const portalAudit = pgTable(
  "portal_audit",
  {
    id: serial("id").primaryKey(),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    // The outside user; null when the owner acted (invited, revoked…), named in `detail`.
    userId: integer("user_id").references(() => portalUsers.id, { onDelete: "cascade" }),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    // 'ticket' | 'comment' | 'start' | 'chat' | 'limited' | 'invited' | 'role' | 'revoked' | 'relinked'
    action: text("action").notNull(),
    taskId: integer("task_id"),
    detail: text("detail"),
    ip: text("ip"),
  },
  (t) => [index("portal_audit_project_at").on(t.projectId, t.at)],
);

/**
 * What a project's portal shows its outside users besides the tickets (set in the project's Access tab): the live
 * site's link (the Production tab's URL) and its logs (the production issues Vercel / Railway collect), the test
 * version's link (the app at its public path on this server) and its logs (the run's output). Each off until the
 * owner turns it on.
 */
export const portalSettings = pgTable("portal_settings", {
  projectId: integer("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  showLive: boolean("show_live").notNull().default(false),
  showDev: boolean("show_dev").notNull().default(false),
  liveLogs: boolean("live_logs").notNull().default(false),
  devLogs: boolean("dev_logs").notNull().default(false),
  // Whether the people who can file requests may restart the test version (clear its build cache, run dev again).
  devRestart: boolean("dev_restart").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** A message between two of a project's outside users, through the portal (never read by the owner; the audit log says only who wrote to whom). */
export const portalMessages = pgTable(
  "portal_messages",
  {
    id: serial("id").primaryKey(),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    fromUserId: integer("from_user_id")
      .notNull()
      .references(() => portalUsers.id, { onDelete: "cascade" }),
    toUserId: integer("to_user_id")
      .notNull()
      .references(() => portalUsers.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    readAt: timestamp("read_at", { withTimezone: true }),
  },
  (t) => [index("portal_messages_to_unread").on(t.toUserId, t.readAt), index("portal_messages_pair").on(t.projectId, t.fromUserId, t.toUserId)],
);

/**
 * The planning conversation on a request from the portal (src/lib/portal/discovery.ts): before anything is built,
 * Claude asks the person who filed it a few questions, two at a time with options, looks at what the project has, and
 * writes a plan the owner approves. One row per ticket; its words are the ticket's comments (author "discovery").
 */
export const taskDiscovery = pgTable("task_discovery", {
  taskId: integer("task_id")
    .primaryKey()
    .references(() => tasks.id, { onDelete: "cascade" }),
  // 'asking' (questions open) | 'ready' (the plan awaits the owner) | 'approved' | 'skipped'
  stage: text("stage").notNull().default("asking"),
  // turns taken so far, and questions asked so far (their numbers continue across turns)
  round: integer("round").notNull().default(0),
  asked: integer("asked").notNull().default(0),
  // the questions waiting for an answer, as the last turn asked them (discovery-core.ts Question[])
  pending: jsonb("pending").notNull().default([]),
  // what was agreed so far, a line each
  decisions: jsonb("decisions").notNull().default([]),
  // the plan, once written (discovery-core.ts Plan)
  plan: jsonb("plan"),
  // the last comment the model has seen (a newer one from the person, or the owner, means another turn)
  answeredThrough: integer("answered_through").notNull().default(0),
  // while a turn runs: a lock with a deadline, so a turn that died doesn't hold the ticket
  busyUntil: timestamp("busy_until", { withTimezone: true }),
  lastError: text("last_error"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The projects someone starred (src/lib/project-stars.ts): listed first, the sidebar folding the rest away. Per person,
 * by their session's subject ("user:<email>" for Sign in with Genie, "admin" for the shared login), so the phone and the
 * computer agree.
 */
export const projectStars = pgTable(
  "project_stars",
  {
    subject: text("subject").notNull(),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.subject, t.projectId] })],
);

/**
 * The boards someone starred (src/lib/board-stars.ts): first on the Boards page and always in the sidebar, before the
 * boards opened lately. Per person, by their session's subject, as projectStars; gone with the board.
 */
export const boardStars = pgTable(
  "board_stars",
  {
    subject: text("subject").notNull(),
    boardId: integer("board_id")
      .notNull()
      .references(() => boards.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.subject, t.boardId] })],
);

/*
 * Requests to this server by email (src/lib/mail-requests; migration 0040). Each person's right by email lives in
 * `portal_users.mail_role` and `admin_users.mail_role` (null = off, 'ticket' | 'delegate'), added by that migration
 * but deliberately NOT declared in the two tables above: Drizzle names every declared column in its selects, so a
 * build live before its migration would break the portal, the Access tab and Sign in with Genie. They are read and
 * written with SQL in src/lib/mail-requests/store.ts, which says "not ready" while they're missing. (Also there, by
 * hand: a partial unique index `portal_users_mail_email_uq` on (project_id, lower(email)) of live rows with a right.)
 */

/** The one row of settings for reading mail (id 1): off until the owner switches it on (Settings → Email). */
export const mailSettings = pgTable(
  "mail_settings",
  {
    id: integer("id").primaryKey().default(1),
    enabled: boolean("enabled").notNull().default(false),
    // the server's mailbox (the manager's), as mail_inbox names it
    address: text("address"),
    // mail_inbox's `next`: where the next read starts (null while off: switching on starts from now)
    cursor: text("cursor"),
    enabledAt: timestamp("enabled_at", { withTimezone: true }),
    // one reader at a time (prod and dev share this database): who holds it, until when
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    leaseHolder: text("lease_holder"),
    polledAt: timestamp("polled_at", { withTimezone: true }),
    lastError: text("last_error"),
    errorAt: timestamp("error_at", { withTimezone: true }),
    // strangers past the day's cap are only counted (UTC day, YYYY-MM-DD)
    strangersDay: text("strangers_day"),
    strangersDropped: integer("strangers_dropped").notNull().default(0),
    purgedAt: timestamp("purged_at", { withTimezone: true }),
    changedBy: text("changed_by"),
    changedAt: timestamp("changed_at", { withTimezone: true }),
  },
  (t) => [check("mail_settings_one_row", sql`${t.id} = 1`)],
);

/**
 * Every mail the server's mailbox received while reading was on, with what was done about it (or, while `trial`,
 * what would have been: step 3 acts on nothing). The text is kept only for addresses known here; strangers' rows
 * keep 30 days, the rest 180. People, projects and tickets set null when deleted, so the log stays.
 */
export const mailRequests = pgTable(
  "mail_requests",
  {
    id: serial("id").primaryKey(),
    managerMessageId: text("manager_message_id").notNull(),
    messageId: text("message_id"),
    threadId: text("thread_id"),
    fromAddress: text("from_address"),
    portalUserId: integer("portal_user_id").references(() => portalUsers.id, { onDelete: "set null" }),
    adminUserId: integer("admin_user_id").references(() => adminUsers.id, { onDelete: "set null" }),
    projectId: integer("project_id").references(() => projects.id, { onDelete: "set null" }),
    taskId: integer("task_id").references(() => tasks.id, { onDelete: "set null" }),
    commentId: integer("comment_id").references(() => taskComments.id, { onDelete: "set null" }),
    // 'person' | 'unproven' | 'stranger' | 'automatic' | 'unreadable' (core.ts MAIL_KINDS)
    kind: text("kind").notNull(),
    // 'ignored' | 'refused' | 'held' | 'filed' | 'commented' (later steps: waiting_code, starting, started, done…)
    state: text("state").notNull(),
    reason: text("reason"),
    // only logged, never acted on (step 3); a later step must leave such rows alone
    trial: boolean("trial").notNull().default(true),
    subject: text("subject"),
    text: text("text"),
    verdict: jsonb("verdict"),
    details: jsonb("details"),
    codeHash: text("code_hash"),
    codeExpiresAt: timestamp("code_expires_at", { withTimezone: true }),
    codeTries: integer("code_tries").notNull().default(0),
    replies: jsonb("replies").notNull().default([]),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("mail_requests_manager_message_id_key").on(t.managerMessageId),
    // a person's mail once, whichever copy comes first (a stranger's Message-ID never holds a person's back)
    uniqueIndex("mail_requests_person_message_id_key").on(t.messageId).where(sql`${t.kind} = 'person'`),
    index("mail_requests_received").on(t.receivedAt),
    index("mail_requests_from_received").on(t.fromAddress, t.receivedAt),
    index("mail_requests_thread").on(t.threadId),
  ],
);

/** Who changed what about email requests (the switch, people's rights), newest read first in Settings → Email. */
export const mailAudit = pgTable(
  "mail_audit",
  {
    id: serial("id").primaryKey(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    by: text("by"),
    action: text("action").notNull(),
    detail: text("detail"),
  },
  (t) => [index("mail_audit_at").on(t.at)],
);

/*
 * Step 4, acting on mail (migration 0041): what's left to do for a mail acted on, and every reply sent. The choice
 * between "only log" and "create requests and answer" is `mail_settings.act` (and `act_from`, since when; `zone`, the
 * time zone a question's days are counted in), added by that migration but NOT declared in mailSettings above, for
 * the reason given there for mail_role: `readSettings`
 * selects every declared column, so a build live before 0041 would stop the trial. Read and written with SQL in
 * src/lib/mail-requests/store.ts; these two tables only by the code that acts, which says "not ready" without them.
 */

/** A mail being acted on: its next step, and what it needs (one row per mail_requests row acted on). */
export const mailWork = pgTable(
  "mail_work",
  {
    requestId: integer("request_id")
      .primaryKey()
      .references(() => mailRequests.id, { onDelete: "cascade" }),
    // 'file' | 'comment' | 'sort' | 'resolve' | 'answer' | 'reply' | 'done' (src/lib/mail-requests/work.ts)
    step: text("step").notNull(),
    // file: the project; comment: the ticket; resolve: the request whose question this mail answers
    projectId: integer("project_id"),
    taskId: integer("task_id"),
    originalId: integer("original_id"),
    // the reason the request gets once filed ('ticket' | 'ticket_sorted' | 'ticket_answer' | 'ticket_chosen')
    reason: text("reason"),
    // reply: which words, to which mail (the manager's message id; the request's own when null)
    replyKind: text("reply_kind"),
    replyTo: text("reply_to"),
    // how many times we asked which project, and the projects listed the last time (slugs, in order)
    asks: integer("asks").notNull().default(0),
    listed: jsonb("listed"),
    // what the model said, as checked (kind, project, period)
    sort: jsonb("sort"),
    tries: integer("tries").notNull().default(0),
    nextAt: timestamp("next_at", { withTimezone: true }).notNull().defaultNow(),
    claimedBy: text("claimed_by"),
    claimedUntil: timestamp("claimed_until", { withTimezone: true }),
    // the last failure, in words
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("mail_work_due").on(t.step, t.nextAt)],
);

/**
 * Every reply to a mail, written before mail_respond is called, with the key that call carries (the manager sends
 * one answer per key, whatever happens after), and kept after the mail's row is purged: the limits count them.
 */
export const mailReplies = pgTable(
  "mail_replies",
  {
    id: serial("id").primaryKey(),
    requestId: integer("request_id").references(() => mailRequests.id, { onDelete: "set null" }),
    // the manager's id of the mail answered
    messageId: text("message_id").notNull(),
    // 'filed' | 'ask' | 'ask_again' | 'portal_only' | 'held' | 'answer' | 'failed' | 'moved' | 'not_moved'
    kind: text("kind").notNull(),
    idemKey: text("idem_key").notNull(),
    toAddress: text("to_address").notNull(),
    text: text("text").notNull(),
    // 'ready' (written, not sent yet) | 'sending' (asked of the manager) | 'sent' | 'refused' | 'failed' | 'in_doubt'
    // | 'skipped' (over our limits: never asked of the manager)
    state: text("state").notNull(),
    reason: text("reason"),
    tries: integer("tries").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("mail_replies_idem_key").on(t.idemKey),
    index("mail_replies_to_created").on(t.toAddress, t.createdAt),
    index("mail_replies_created").on(t.createdAt),
    index("mail_replies_request").on(t.requestId),
  ],
);

/*
 * Peers (src/lib/peers; migration 0042): outside agents holding an API key, each with one thread with the Chief of
 * Staff. Two new tables, declared here as mail_work and mail_replies are (nothing a build before 0042 reads selects
 * them), but read and written only with SQL in src/lib/peers/store.ts, which says "not ready" (the API's 503) while
 * they're missing. peer_keys.allowed_from (migration 0043, text[], default empty: the addresses a key may be used from)
 * is not declared here, on purpose (as mail_settings.act): store.ts reads it without naming it.
 */

/** A peer's API key: only its SHA-256 is kept; `public_id` is the 8 characters after `spk_` that find it. */
export const peerKeys = pgTable(
  "peer_keys",
  {
    id: serial("id").primaryKey(),
    publicId: text("public_id").notNull(),
    keyHash: text("key_hash").notNull(),
    // [a-z0-9-]{2,32}: the only string of a peer's that is ever typed into the chief's terminal
    name: text("name").notNull(),
    note: text("note"),
    // what it may do beyond talking ('frontier': the bridge to the frontier workers); empty: talk only
    scopes: text("scopes").array().notNull().default(sql`'{}'::text[]`),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // none by default: a key lasts until it's revoked
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    paused: boolean("paused").notNull().default(false),
    // the last line typed to the chief about its messages (at most one every 2 minutes), the claim of one being typed,
    // and why the last try didn't go (no chief, a prompt on its screen)
    nudgedAt: timestamp("nudged_at", { withTimezone: true }),
    nudgeUntil: timestamp("nudge_until", { withTimezone: true }),
    nudgeError: text("nudge_error"),
  },
  (t) => [
    uniqueIndex("peer_keys_public_id").on(t.publicId),
    // one live key per name (`reply <name>` finds it); a revoked one keeps its name and its thread
    uniqueIndex("peer_keys_live_name").on(t.name).where(sql`${t.revokedAt} is null`),
    check("peer_keys_name_shape", sql`${t.name} ~ '^[a-z0-9-]{2,32}$'`),
  ],
);

/**
 * A key's thread: what the peer wrote and what the chief answered. A peer's message is `delivered` once the chief was
 * told (the line typed into its terminal) and `read` once it read it; the chief's, delivered at once and read once
 * the peer fetched it.
 */
export const peerMessages = pgTable(
  "peer_messages",
  {
    id: serial("id").primaryKey(),
    keyId: integer("key_id")
      .notNull()
      .references(() => peerKeys.id, { onDelete: "cascade" }),
    // 'peer' | 'chief'
    author: text("author").notNull(),
    body: text("body").notNull(),
    idempotencyKey: text("idempotency_key"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("peer_messages_idempotency").on(t.keyId, t.idempotencyKey).where(sql`${t.idempotencyKey} is not null`),
    index("peer_messages_thread").on(t.keyId, t.id),
    index("peer_messages_limits").on(t.keyId, t.author, t.createdAt),
    index("peer_messages_pending").on(t.keyId).where(sql`${t.author} = 'peer' and ${t.deliveredAt} is null`),
    check("peer_messages_author", sql`${t.author} in ('peer', 'chief')`),
  ],
);

export type Connection = typeof connections.$inferSelect;
export type SavedQuery = typeof savedQueries.$inferSelect;
export type Diagram = typeof diagrams.$inferSelect;
export type Board = typeof boards.$inferSelect;
export type BoardSnapshot = typeof boardSnapshots.$inferSelect;

export type Project = typeof projects.$inferSelect;
export type App = typeof apps.$inferSelect;
export type StatusSnapshot = typeof statusSnapshots.$inferSelect;
export type Note = typeof notes.$inferSelect;
export type Task = typeof tasks.$inferSelect;
export type TaskComment = typeof taskComments.$inferSelect;
export type TaskAttachment = typeof taskAttachments.$inferSelect;
export type AdminLogin = typeof adminLogins.$inferSelect;
export type AdminSession = typeof adminSessions.$inferSelect;
export type AdminUser = typeof adminUsers.$inferSelect;
export type ProjectRecipe = typeof projectRecipes.$inferSelect;
export type BrowserLink = typeof browserLinks.$inferSelect;
export type GitCredential = typeof gitCredentials.$inferSelect;
export type ProjectProduction = typeof projectProduction.$inferSelect;
export type ProjectVercel = typeof projectVercel.$inferSelect;
export type VercelIssue = typeof vercelIssues.$inferSelect;
export type RailwayIssue = typeof railwayIssues.$inferSelect;
export type PortalUser = typeof portalUsers.$inferSelect;
export type PortalAudit = typeof portalAudit.$inferSelect;
export type PortalSettings = typeof portalSettings.$inferSelect;
export type PortalMessage = typeof portalMessages.$inferSelect;
