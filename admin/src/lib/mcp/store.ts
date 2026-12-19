// The Claude connector in the database (store.test.ts runs it on a throwaway Postgres): the owner, the client, the
// authorization requests and their codes, the tokens (their SHA-256 only) and the audit, plus the reads the tools make.
// No "server-only" import and the db handed in, so the tests and the CLI (scripts/mcp.mts) give their own; the app's is
// in ./index.ts. SQL only: none of migration 0050 is declared in schema.ts, and everything throws McpNotReady before
// it, which the routes answer with 503. See AGENTS.md "The Claude connector".

import { sql, type SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import type * as schema from "../../db/schema";
import { date, pgCode, rows } from "../peers/store";
import { CLIENT_ID_RE, MCP_LIMITS, newClientId, type ClientRow, type TokenKind, type TokenRow } from "./core";

export type Db = NodePgDatabase<typeof schema>;

/** Migration 0050 hasn't run: the connector's tables aren't there (or 0052, for the thread tools' writes). */
export class McpNotReady extends Error {
  constructor(migration = "0050") {
    super(`The Claude connector isn't ready on this server: its database change (migration ${migration}) hasn't run yet.`);
  }
}

/** Something the CLI was asked that can't be done, in words. */
export class McpError extends Error {}

async function ready<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    // undefined_table, undefined_column
    if (["42P01", "42703"].includes(pgCode(e) ?? "")) throw new McpNotReady();
    throw e;
  }
}

// ─── The owner ──────────────────────────────────────────────────────────────

export async function getOwner(db: Db): Promise<string | null> {
  return ready(async () => (await rows<{ email: string }>(db, sql`select email from mcp_owner where id = 1`))[0]?.email ?? null);
}

/**
 * Name the one person who may connect Claude: an enabled user of Settings → Users whose role is admin (the shared login
 * has no email, so never). Another owner than before: the tokens of the one before are revoked (they'd be refused
 * anyway, as each call checks the owner). Answers how many connections that ended.
 */
export async function setOwner(db: Db, email: string, by: string | null): Promise<{ email: string; revoked: number }> {
  const e = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(e)) throw new McpError(`"${email}" isn't an email address.`);
  const access = await userAccess(db, e);
  if (!access) throw new McpError(`${e} isn't a user of this server (Settings → Users): only someone who signs in with Google (Genie) here can own the connector.`);
  if (!access.enabled) throw new McpError(`${e} is disabled in Settings → Users.`);
  if (!access.admin) throw new McpError(`${e} is a member, not an admin, of this server: make them an admin in Settings → Users first.`);
  return ready(async () => {
    const before = await getOwner(db);
    await db.execute(sql`insert into mcp_owner (id, email, set_by) values (1, ${e}, ${by}) on conflict (id) do update set email = excluded.email, set_at = now(), set_by = excluded.set_by`);
    const revoked = before && before !== e ? await revokeWhere(db, sql`user_email <> ${e}`, "the connector's owner changed") : 0;
    return { email: e, revoked };
  });
}

/** A user's standing now (Settings → Users), as verifySessionToken re-checks it: null when there's no such user. */
export async function userAccess(db: Db, email: string): Promise<{ enabled: boolean; admin: boolean } | null> {
  const e = email.toLowerCase();
  try {
    const [r] = await rows<{ enabled: boolean; role: string | null }>(db, sql`select enabled, to_jsonb(u) ->> 'role' as role from admin_users u where email = ${e}`);
    // (no role column before migration 0044: everyone an admin, as the Chief of Staff page reads it)
    return r ? { enabled: r.enabled === true, admin: r.role !== "member" } : null;
  } catch (err) {
    if (pgCode(err) === "42P01") return null;
    throw err;
  }
}

// ─── The client ─────────────────────────────────────────────────────────────

type ClientDbRow = { client_id: string; name: string; redirect_uris: string[] | null; created_at: Date; revoked_at: Date | null; created_by: string | null };
export type McpClient = ClientRow & { createdAt: Date; createdBy: string | null };

const clientOf = (r: ClientDbRow): McpClient => ({
  clientId: r.client_id,
  name: r.name,
  redirectUris: r.redirect_uris ?? [],
  createdAt: date(r.created_at)!,
  createdBy: r.created_by,
  revokedAt: date(r.revoked_at),
});

export async function createClient(db: Db, input: { name: string; redirectUris: string[]; by: string | null }): Promise<McpClient> {
  const name = input.name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MCP_LIMITS.clientNameChars) || "Claude";
  if (!input.redirectUris.length) throw new McpError("A client needs at least one redirect URI.");
  return ready(async () => {
    // (the array as JSON, unnested into text[])
    const [row] = await rows<ClientDbRow>(
      db,
      sql`insert into mcp_clients (client_id, name, redirect_uris, created_by)
          values (${newClientId()}, ${name}, array(select jsonb_array_elements_text(${JSON.stringify(input.redirectUris)}::jsonb)), ${input.by})
          returning client_id, name, redirect_uris, created_at, revoked_at, created_by`,
    );
    return clientOf(row);
  });
}

export async function getClient(db: Db, clientId: string): Promise<McpClient | null> {
  if (!CLIENT_ID_RE.test(clientId)) return null;
  return ready(async () => {
    const [r] = await rows<ClientDbRow>(db, sql`select client_id, name, redirect_uris, created_at, revoked_at, created_by from mcp_clients where client_id = ${clientId}`);
    return r ? clientOf(r) : null;
  });
}

export async function listClients(db: Db): Promise<McpClient[]> {
  return ready(async () => (await rows<ClientDbRow>(db, sql`select client_id, name, redirect_uris, created_at, revoked_at, created_by from mcp_clients order by id`)).map(clientOf));
}

/** Revoke a client and every token it holds. False when there's no such live client. */
export async function revokeClient(db: Db, clientId: string): Promise<{ revoked: boolean; tokens: number }> {
  return ready(async () => {
    const r = await rows<{ id: number }>(db, sql`update mcp_clients set revoked_at = now() where client_id = ${clientId} and revoked_at is null returning id`);
    const tokens = await revokeWhere(db, sql`client_id = ${clientId}`, "its client was revoked");
    return { revoked: r.length > 0, tokens };
  });
}

// ─── Authorization requests and codes ───────────────────────────────────────

export type AuthRequest = {
  id: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource: string;
  state: string | null;
  createdAt: Date;
  expiresAt: Date;
  decision: "approved" | "denied" | null;
  decidedAt: Date | null;
  decidedBy: string | null;
  codeExpiresAt: Date | null;
  codeUsedAt: Date | null;
  family: string | null;
};

type RequestRow = {
  id: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  resource: string;
  state: string | null;
  created_at: Date;
  expires_at: Date;
  decision: string | null;
  decided_at: Date | null;
  decided_by: string | null;
  code_expires_at: Date | null;
  code_used_at: Date | null;
  family: string | null;
};

const REQUEST_COLUMNS = sql.raw("id, client_id, redirect_uri, code_challenge, scope, resource, state, created_at, expires_at, decision, decided_at, decided_by, code_expires_at, code_used_at, family");

const requestOf = (r: RequestRow): AuthRequest => ({
  id: r.id,
  clientId: r.client_id,
  redirectUri: r.redirect_uri,
  codeChallenge: r.code_challenge,
  scope: r.scope,
  resource: r.resource,
  state: r.state,
  createdAt: date(r.created_at)!,
  expiresAt: date(r.expires_at)!,
  decision: r.decision === "approved" || r.decision === "denied" ? r.decision : null,
  decidedAt: date(r.decided_at),
  decidedBy: r.decided_by,
  codeExpiresAt: date(r.code_expires_at),
  codeUsedAt: date(r.code_used_at),
  family: r.family,
});

export type NewRequest = { id: string; clientId: string; redirectUri: string; codeChallenge: string; scope: string; resource: string; state: string | null; address: string | null };

/** Keep an authorization request for the owner's consent (10 minutes); those ended a day ago go. */
export async function createRequest(db: Db, r: NewRequest): Promise<void> {
  await ready(async () => {
    await db.execute(sql`delete from mcp_auth_requests where expires_at < now() - interval '1 day' and (code_expires_at is null or code_expires_at < now() - interval '1 day')`);
    await db.execute(
      sql`insert into mcp_auth_requests (id, client_id, redirect_uri, code_challenge, scope, resource, state, address, expires_at)
          values (${r.id}, ${r.clientId}, ${r.redirectUri}, ${r.codeChallenge}, ${r.scope}, ${r.resource}, ${r.state}, ${r.address}, now() + make_interval(secs => ${MCP_LIMITS.requestTtlS}))`,
    );
  });
}

export async function getRequest(db: Db, id: string): Promise<AuthRequest | null> {
  return ready(async () => {
    const [r] = await rows<RequestRow>(db, sql`select ${REQUEST_COLUMNS} from mcp_auth_requests where id = ${id}`);
    return r ? requestOf(r) : null;
  });
}

/**
 * The owner's answer, once: only a request not answered yet and not expired (null otherwise). Approved, it holds the
 * code's SHA-256 (60 s) and the family its tokens will have.
 */
export async function decideRequest(db: Db, id: string, d: { decision: "approved"; by: string; codeHash: string; family: string } | { decision: "denied"; by: string }): Promise<AuthRequest | null> {
  return ready(async () => {
    const approved = d.decision === "approved";
    const [r] = await rows<RequestRow>(
      db,
      sql`update mcp_auth_requests set decision = ${d.decision}, decided_at = now(), decided_by = ${d.by},
            code_hash = ${approved ? d.codeHash : null}, code_expires_at = ${approved ? sql`now() + make_interval(secs => ${MCP_LIMITS.codeTtlS})` : null},
            family = ${approved ? d.family : null}
          where id = ${id} and decision is null and expires_at > now()
          returning ${REQUEST_COLUMNS}`,
    );
    return r ? requestOf(r) : null;
  });
}

/**
 * Redeem a code by its SHA-256, once: `ok` the first time within its 60 s; `used` when it comes back (the caller revokes
 * the family it gave, RFC 6749 §4.1.2); `expired`; `none`.
 */
export async function redeemCode(db: Db, codeHash: string): Promise<{ kind: "ok" | "used" | "expired"; request: AuthRequest } | { kind: "none" }> {
  return ready(async () => {
    const [r] = await rows<RequestRow>(db, sql`update mcp_auth_requests set code_used_at = now() where code_hash = ${codeHash} and code_used_at is null and code_expires_at > now() returning ${REQUEST_COLUMNS}`);
    if (r) return { kind: "ok", request: requestOf(r) };
    const [o] = await rows<RequestRow>(db, sql`select ${REQUEST_COLUMNS} from mcp_auth_requests where code_hash = ${codeHash}`);
    if (!o) return { kind: "none" };
    return { kind: o.code_used_at ? "used" : "expired", request: requestOf(o) };
  });
}

// ─── Tokens ─────────────────────────────────────────────────────────────────

type TokenDbRow = {
  id: number;
  lookup_id: string;
  kind: string;
  family: string;
  token_hash: string;
  user_email: string;
  client_id: string;
  resource: string;
  scope: string;
  created_at: Date;
  expires_at: Date;
  used_at: Date | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
};

const tokenOf = (r: TokenDbRow): TokenRow => ({
  id: r.id,
  publicId: r.lookup_id,
  kind: (r.kind === "refresh" ? "refresh" : "access") as TokenKind,
  family: r.family,
  hash: r.token_hash,
  userEmail: r.user_email,
  clientId: r.client_id,
  resource: r.resource,
  scope: r.scope,
  createdAt: date(r.created_at)!,
  expiresAt: date(r.expires_at)!,
  usedAt: date(r.used_at),
  revokedAt: date(r.revoked_at),
  lastUsedAt: date(r.last_used_at),
});

const TOKEN_COLUMNS = sql.raw("id, lookup_id, kind, family, token_hash, user_email, client_id, resource, scope, created_at, expires_at, used_at, revoked_at, last_used_at");

export type IssueInput = {
  family: string;
  userEmail: string;
  clientId: string;
  resource: string;
  scope: string;
  access: { publicId: string; hash: string };
  refresh: { publicId: string; hash: string };
};

/** An access token (1 h) and a refresh token (60 days from now) in one family. */
export async function issueTokens(db: Db, t: IssueInput): Promise<{ accessExpiresAt: Date; refreshExpiresAt: Date }> {
  return ready(async () => {
    const list = await rows<{ kind: string; expires_at: Date }>(
      db,
      sql`insert into mcp_tokens (lookup_id, kind, family, token_hash, user_email, client_id, resource, scope, expires_at) values
            (${t.access.publicId}, 'access', ${t.family}, ${t.access.hash}, ${t.userEmail}, ${t.clientId}, ${t.resource}, ${t.scope}, now() + make_interval(secs => ${MCP_LIMITS.accessTtlS})),
            (${t.refresh.publicId}, 'refresh', ${t.family}, ${t.refresh.hash}, ${t.userEmail}, ${t.clientId}, ${t.resource}, ${t.scope}, now() + make_interval(days => ${MCP_LIMITS.refreshTtlDays}))
          returning kind, expires_at`,
    );
    const at = (k: string) => date(list.find((r) => r.kind === k)!.expires_at)!;
    return { accessExpiresAt: at("access"), refreshExpiresAt: at("refresh") };
  });
}

export async function tokenByPublicId(db: Db, publicId: string): Promise<TokenRow | null> {
  return ready(async () => {
    const [r] = await rows<TokenDbRow>(db, sql`select ${TOKEN_COLUMNS} from mcp_tokens where lookup_id = ${publicId}`);
    return r ? tokenOf(r) : null;
  });
}

/** Mark a refresh token used, once: false when it was used (or revoked) already, which is a reuse. */
export async function useRefresh(db: Db, id: number): Promise<boolean> {
  return ready(async () => (await rows<{ id: number }>(db, sql`update mcp_tokens set used_at = now(), last_used_at = now() where id = ${id} and kind = 'refresh' and used_at is null and revoked_at is null returning id`)).length > 0);
}

async function revokeWhere(db: Db, where: SQL, why: string): Promise<number> {
  const r = await rows<{ family: string }>(db, sql`update mcp_tokens set revoked_at = now(), revoked_why = ${why} where revoked_at is null and ${where} returning family`);
  return new Set(r.map((x) => x.family)).size;
}

/** Revoke every token of a family (a refresh token or a code that came back, `mcp revoke <family>`): the tokens ended. */
export async function revokeFamily(db: Db, family: string, why: string): Promise<number> {
  return ready(async () => (await rows<{ id: number }>(db, sql`update mcp_tokens set revoked_at = now(), revoked_why = ${why} where family = ${family} and revoked_at is null returning id`)).length);
}

/** Revoke every live token: the families ended. */
export async function revokeAll(db: Db, why: string): Promise<number> {
  return ready(() => revokeWhere(db, sql`true`, why));
}

/** A token was used: noted at most once a minute. */
export async function touchToken(db: Db, id: number): Promise<void> {
  await ready(async () => {
    await db.execute(sql`update mcp_tokens set last_used_at = now() where id = ${id} and (last_used_at is null or last_used_at < now() - interval '1 minute')`);
  });
}

/** A connection as `mcp tokens` lists it: a family, never a token. */
export type Connection = { family: string; userEmail: string; clientId: string; createdAt: Date; lastUsedAt: Date | null; refreshExpiresAt: Date | null; live: boolean; revokedWhy: string | null; scope: string };

export async function listConnections(db: Db, opts: { all?: boolean } = {}): Promise<Connection[]> {
  return ready(async () => {
    const list = await rows<{ family: string; user_email: string; client_id: string; created_at: Date; last_used_at: Date | null; refresh_expires_at: Date | null; live: boolean; revoked_why: string | null; scope: string }>(
      db,
      sql`select family, min(user_email) as user_email, min(client_id) as client_id, min(created_at) as created_at, max(last_used_at) as last_used_at, min(scope) as scope,
            max(expires_at) filter (where kind = 'refresh' and used_at is null and revoked_at is null) as refresh_expires_at,
            bool_or(revoked_at is null and expires_at > now() and (kind = 'access' or used_at is null)) as live,
            max(revoked_why) as revoked_why
          from mcp_tokens group by family order by min(created_at) desc limit 100`,
    );
    return list
      .map((r) => ({ family: r.family, userEmail: r.user_email, clientId: r.client_id, createdAt: date(r.created_at)!, lastUsedAt: date(r.last_used_at), refreshExpiresAt: date(r.refresh_expires_at), live: r.live === true, revokedWhy: r.revoked_why, scope: r.scope ?? "" }))
      .filter((c) => opts.all || c.live);
  });
}

// ─── The audit ──────────────────────────────────────────────────────────────

/** One call: by a token, or (`callId`, migration 0053) a voice call in the admin, method `voice/tool`. */
export type AuditRow = { tokenId: number | null; clientId: string | null; address: string | null; method: string; tool: string | null; arguments: string | null; outcome: string; spoken: string | null; ms: number | null; callId?: number | null };
export type AuditEntry = AuditRow & { id: number; at: Date };

/** One row a call; those older than 180 days go (at most once an hour, on a write). */
let prunedAt = 0;
export async function writeAudit(db: Db, a: AuditRow, now = Date.now()): Promise<void> {
  await ready(async () => {
    // (call_id is migration 0053's: named only for a voice call's row, which can't happen before it)
    const call = a.callId != null;
    await db.execute(
      sql`insert into mcp_audit (token_id, client_id, address, method, tool, arguments, outcome, spoken, ms${call ? sql`, call_id` : sql``})
          values (${a.tokenId}, ${a.clientId}, ${a.address}, ${a.method}, ${a.tool}, ${a.arguments}, ${a.outcome}, ${a.spoken}, ${a.ms}${call ? sql`, ${a.callId}` : sql``})`,
    );
    if (now - prunedAt > 3_600_000) {
      prunedAt = now;
      await db.execute(sql`delete from mcp_audit where at < now() - make_interval(days => ${MCP_LIMITS.auditDays})`);
    }
  });
}

export async function listAudit(db: Db, limit = 50): Promise<AuditEntry[]> {
  return ready(async () => {
    const list = await rows<{ id: string | number; at: Date; token_id: number | null; client_id: string | null; address: string | null; method: string; tool: string | null; arguments: string | null; outcome: string; spoken: string | null; ms: number | null; call_id?: number | null }>(
      db,
      sql`select * from mcp_audit order by id desc limit ${Math.max(1, Math.min(500, limit))}`,
    );
    return list.map((r) => ({ id: Number(r.id), at: date(r.at)!, tokenId: r.token_id, clientId: r.client_id, address: r.address, method: r.method, tool: r.tool, arguments: r.arguments, outcome: r.outcome, spoken: r.spoken, ms: r.ms, callId: r.call_id ?? null }));
  });
}

// ─── What the tools read ────────────────────────────────────────────────────

/** The projects not archived, by name. */
export async function listProjects(db: Db): Promise<{ slug: string; name: string | null }[]> {
  return rows<{ slug: string; name: string | null }>(db, sql`select slug, name from projects where not archived order by lower(coalesce(nullif(name, ''), slug))`);
}

// ─── Step 2: the threads (migration 0052) ───────────────────────────────────

/**
 * Whether migration 0052 ran: chief_messages.via and mcp_tasks are there. The thread tools' writes need it (before it
 * they say not ready); their reads don't (`via` is read through to_jsonb, null before it).
 */
export async function connectorReady(db: Db): Promise<boolean> {
  const [r] = await rows<{ ok: boolean }>(
    db,
    sql`select to_regclass('mcp_tasks') is not null
          and exists (select 1 from information_schema.columns where table_schema = current_schema() and table_name = 'chief_messages' and column_name = 'via') as ok`,
  );
  return r?.ok === true;
}

/** The owner's latest message and the chief's latest text message in one stream (thread, or null: the main chat). */
export async function lastWords(db: Db, threadId: number | null, subject: string): Promise<{ ownerLast: { id: number; at: Date } | null; chiefLast: { id: number; body: string } | null }> {
  const where = threadId === null ? sql`m.thread_id is null` : sql`m.thread_id = ${threadId}`;
  const [o] = await rows<{ id: number; created_at: Date }>(db, sql`select m.id, m.created_at from chief_messages m where ${where} and m.author = 'user' and m.by_subject = ${subject} order by m.id desc limit 1`);
  const [c] = await rows<{ id: number; body: string }>(db, sql`select m.id, m.body from chief_messages m where ${where} and m.author = 'chief' and m.kind = 'text' order by m.id desc limit 1`);
  return { ownerLast: o ? { id: o.id, at: date(o.created_at)! } : null, chiefLast: c ? { id: c.id, body: c.body } : null };
}

/** The same for many threads at once (get_factory_status, list_recent_tasks). */
export async function lastWordsOf(db: Db, threadIds: readonly number[], subject: string): Promise<Map<number, { ownerLast: { id: number; at: Date } | null; chiefLast: { id: number; body: string } | null }>> {
  const out = new Map<number, { ownerLast: { id: number; at: Date } | null; chiefLast: { id: number; body: string } | null }>();
  if (!threadIds.length) return out;
  const list = await rows<{ id: number; owner_id: number | null; owner_at: Date | null; chief_id: number | null; chief_body: string | null }>(
    db,
    sql`select t.id, o.id as owner_id, o.created_at as owner_at, c.id as chief_id, c.body as chief_body
        from chief_threads t
        left join lateral (select m.id, m.created_at from chief_messages m where m.thread_id = t.id and m.author = 'user' and m.by_subject = ${subject} order by m.id desc limit 1) o on true
        left join lateral (select m.id, m.body from chief_messages m where m.thread_id = t.id and m.author = 'chief' and m.kind = 'text' order by m.id desc limit 1) c on true
        where t.id in (${sql.join(
          threadIds.map((n) => sql`${n}`),
          sql`, `,
        )})`,
  );
  for (const r of list)
    out.set(r.id, { ownerLast: r.owner_id !== null ? { id: r.owner_id, at: date(r.owner_at)! } : null, chiefLast: r.chief_id !== null ? { id: r.chief_id, body: r.chief_body ?? "" } : null });
  return out;
}

/** A thread's decisions waiting for an answer (open, not put off), by number, with their titles. */
export async function waitingDecisions(db: Db, threadId: number): Promise<{ number: number; title: string }[]> {
  return (
    await rows<{ id: number; title: string }>(
      db,
      sql`select d.id, d.title from chief_decisions d where d.thread_id = ${threadId} and d.state = 'open' and (d.snoozed_until is null or d.snoozed_until <= now()) order by d.id`,
    )
  ).map((r) => ({ number: r.id, title: r.title }));
}

/** A task opened through the connector (or a voice call: no token, the call as its family): its thread (in openThread's transaction). */
export async function recordTask(db: Db, t: { threadId: number; project: string; tokenId: number | null; family: string }): Promise<void> {
  await ready(() => db.execute(sql`insert into mcp_tasks (thread_id, project, token_id, family) values (${t.threadId}, ${t.project}, ${t.tokenId}, ${t.family}) on conflict (thread_id) do nothing`));
}

/** The threads opened through the connector, newest first (none before migration 0052). */
export async function connectorTaskIds(db: Db, limit = 20): Promise<number[]> {
  try {
    return (await rows<{ thread_id: number }>(db, sql`select thread_id from mcp_tasks order by created_at desc, thread_id desc limit ${Math.max(1, Math.min(200, limit))}`)).map((r) => r.thread_id);
  } catch (e) {
    if (pgCode(e) === "42P01") return [];
    throw e;
  }
}

/** Tickets in progress in the projects not archived. */
export async function ticketsInProgress(db: Db): Promise<number> {
  const [r] = await rows<{ n: number }>(db, sql`select count(*)::int as n from tasks t join projects p on p.id = t.project_id where t.status = 'in_progress' and not p.archived`);
  return r?.n ?? 0;
}
