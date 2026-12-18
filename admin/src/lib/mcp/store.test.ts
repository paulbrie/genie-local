// The Claude connector in the database, on a throwaway Postgres: MCP_TEST_DATABASE_URL, migrated (all of drizzle/), and
// MCP_TEST_PRE_DATABASE_URL, migrated up to 0049 only (a build live before 0050). Skipped without them. Never point
// them at a database that matters: the tests delete what they find.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "../../db/schema";
import { CLAUDE_CALLBACK, newCode, newFamily, newRequestId, newToken, s256, sha256Hex } from "./core";
import {
  createClient,
  createRequest,
  decideRequest,
  getClient,
  getOwner,
  getRequest,
  issueTokens,
  listAudit,
  listClients,
  listConnections,
  listProjects,
  McpError,
  McpNotReady,
  redeemCode,
  revokeAll,
  revokeClient,
  revokeFamily,
  setOwner,
  ticketsInProgress,
  tokenByPublicId,
  touchToken,
  useRefresh,
  userAccess,
  writeAudit,
  type Db,
} from "./store";

const URL = process.env.MCP_TEST_DATABASE_URL;
const PRE = process.env.MCP_TEST_PRE_DATABASE_URL;
const RESOURCE = "https://box.example.com/admin/api/mcp";

describe("the Claude connector's database", { skip: !URL && "no MCP_TEST_DATABASE_URL" }, () => {
  let pool: Pool;
  let db: Db;
  const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as T[];

  before(async () => {
    pool = new Pool({ connectionString: URL, max: 4 });
    db = drizzle(pool, { schema });
    await q("delete from admin_users where email like '%@mcp.test'");
    await q("insert into admin_users (email, name, role, enabled) values ('paul@mcp.test', 'Paul', 'admin', true), ('ioana@mcp.test', 'Ioana', 'member', true), ('off@mcp.test', 'Off', 'admin', false), ('ana@mcp.test', 'Ana', 'admin', true)");
  });
  beforeEach(async () => {
    await q("delete from mcp_audit; delete from mcp_tokens; delete from mcp_auth_requests; delete from mcp_clients; delete from mcp_owner");
  });
  after(async () => {
    await q("delete from admin_users where email like '%@mcp.test'");
    await pool?.end();
  });

  async function connected(email = "paul@mcp.test") {
    const c = await createClient(db, { name: "Claude", redirectUris: [CLAUDE_CALLBACK], by: "test" });
    const family = newFamily();
    const access = newToken("access");
    const refresh = newToken("refresh");
    await issueTokens(db, { family, userEmail: email, clientId: c.clientId, resource: RESOURCE, scope: "factory offline_access", access, refresh });
    return { client: c, family, access, refresh };
  }

  it("the owner: an enabled admin of Settings → Users only, lowercased; another owner revokes the one before's tokens", async () => {
    assert.equal(await getOwner(db), null);
    await assert.rejects(setOwner(db, "nobody@mcp.test", "t"), (e) => e instanceof McpError && /isn't a user/.test(e.message));
    await assert.rejects(setOwner(db, "ioana@mcp.test", "t"), (e) => e instanceof McpError && /member/.test(e.message));
    await assert.rejects(setOwner(db, "off@mcp.test", "t"), (e) => e instanceof McpError && /disabled/.test(e.message));
    await assert.rejects(setOwner(db, "not an email", "t"), McpError);
    assert.deepEqual(await setOwner(db, "Paul@MCP.test", "t"), { email: "paul@mcp.test", revoked: 0 });
    assert.equal(await getOwner(db), "paul@mcp.test");
    const { access } = await connected();
    assert.deepEqual(await setOwner(db, "paul@mcp.test", "t"), { email: "paul@mcp.test", revoked: 0 });
    assert.deepEqual(await setOwner(db, "ana@mcp.test", "t"), { email: "ana@mcp.test", revoked: 1 });
    assert.ok((await tokenByPublicId(db, access.publicId))!.revokedAt);
    assert.deepEqual(await userAccess(db, "IOANA@mcp.test"), { enabled: true, admin: false });
    assert.equal(await userAccess(db, "nobody@mcp.test"), null);
  });

  it("clients: made with Claude's callback, listed, revoked with their tokens", async () => {
    const { client, access } = await connected();
    assert.match(client.clientId, /^mcpc_[a-z2-7]{16}$/);
    assert.deepEqual((await getClient(db, client.clientId))!.redirectUris, [CLAUDE_CALLBACK]);
    assert.equal(await getClient(db, "mcpc_nope"), null);
    assert.equal((await listClients(db)).length, 1);
    assert.deepEqual(await revokeClient(db, client.clientId), { revoked: true, tokens: 1 });
    assert.ok((await getClient(db, client.clientId))!.revokedAt);
    assert.ok((await tokenByPublicId(db, access.publicId))!.revokedAt);
    await assert.rejects(createClient(db, { name: "x", redirectUris: [], by: null }), McpError);
    const named = await createClient(db, { name: "  Claude\u0007 on my phone with a name far too long for the list of clients  ", redirectUris: [CLAUDE_CALLBACK], by: null });
    assert.equal(named.name.length, 60);
  });

  it("a request answered once, before it expires; a code redeemed once within 60 s", async () => {
    const c = await createClient(db, { name: "Claude", redirectUris: [CLAUDE_CALLBACK], by: null });
    const id = newRequestId();
    await createRequest(db, { id, clientId: c.clientId, redirectUri: CLAUDE_CALLBACK, codeChallenge: s256("v".repeat(43)), scope: "factory", resource: RESOURCE, state: "s", address: "160.79.105.1" });
    const r = await getRequest(db, id);
    assert.equal(r!.decision, null);
    assert.ok(r!.expiresAt.getTime() - Date.now() > 590_000);
    const code = newCode();
    const family = newFamily();
    const d = await decideRequest(db, id, { decision: "approved", by: "paul@mcp.test", codeHash: sha256Hex(code), family });
    assert.equal(d!.decision, "approved");
    assert.equal(d!.family, family);
    assert.equal(await decideRequest(db, id, { decision: "denied", by: "paul@mcp.test" }), null);
    const first = await redeemCode(db, sha256Hex(code));
    assert.equal(first.kind, "ok");
    const again = await redeemCode(db, sha256Hex(code));
    assert.equal(again.kind, "used");
    assert.equal((await redeemCode(db, sha256Hex(newCode()))).kind, "none");
    // an expired code, and an expired request
    const id2 = newRequestId();
    await createRequest(db, { id: id2, clientId: c.clientId, redirectUri: CLAUDE_CALLBACK, codeChallenge: s256("v".repeat(43)), scope: "factory", resource: RESOURCE, state: null, address: null });
    const code2 = newCode();
    await decideRequest(db, id2, { decision: "approved", by: "paul@mcp.test", codeHash: sha256Hex(code2), family: newFamily() });
    await q("update mcp_auth_requests set code_expires_at = now() - interval '1 second' where id = $1", [id2]);
    assert.equal((await redeemCode(db, sha256Hex(code2))).kind, "expired");
    const id3 = newRequestId();
    await createRequest(db, { id: id3, clientId: c.clientId, redirectUri: CLAUDE_CALLBACK, codeChallenge: s256("v".repeat(43)), scope: "factory", resource: RESOURCE, state: null, address: null });
    await q("update mcp_auth_requests set expires_at = now() - interval '1 second' where id = $1", [id3]);
    assert.equal(await decideRequest(db, id3, { decision: "approved", by: "x", codeHash: sha256Hex(newCode()), family: newFamily() }), null);
    // the table refuses a token hash that isn't one
    await assert.rejects(q("insert into mcp_tokens (lookup_id, kind, family, token_hash, user_email, client_id, resource, scope, expires_at) values ('aaaaaaaaaaaa', 'access', 'f', 'plain', 'a', 'b', 'c', 'd', now())"));
  });

  it("tokens: an hour and 60 days, found by id with their hash only; a refresh token used once; a family revoked", async () => {
    const { access, refresh, family } = await connected();
    const a = await tokenByPublicId(db, access.publicId);
    assert.equal(a!.kind, "access");
    assert.equal(a!.hash, access.hash);
    assert.ok(Math.abs(a!.expiresAt.getTime() - Date.now() - 3600_000) < 60_000);
    const r = await tokenByPublicId(db, refresh.publicId);
    assert.ok(Math.abs(r!.expiresAt.getTime() - Date.now() - 60 * 86400_000) < 60_000);
    const stored = JSON.stringify(await q("select * from mcp_tokens"));
    assert.ok(!stored.includes(access.token) && !stored.includes(refresh.token));
    assert.equal(await useRefresh(db, r!.id), true);
    assert.equal(await useRefresh(db, r!.id), false);
    assert.equal(await useRefresh(db, a!.id), false);
    await touchToken(db, a!.id);
    assert.ok((await tokenByPublicId(db, access.publicId))!.lastUsedAt);
    const list = await listConnections(db);
    assert.equal(list.length, 1);
    assert.equal(list[0].family, family);
    assert.equal(list[0].live, true);
    assert.equal(await revokeFamily(db, family, "test"), 2);
    assert.equal(await revokeFamily(db, family, "test"), 0);
    assert.equal((await listConnections(db)).length, 0);
    assert.equal((await listConnections(db, { all: true }))[0].revokedWhy, "test");
    await connected();
    await connected();
    assert.equal(await revokeAll(db, "all"), 2);
  });

  it("the audit: a row a call, newest first", async () => {
    await writeAudit(db, { tokenId: 1, clientId: "mcpc_x", address: "160.79.105.1", method: "tools/call", tool: "list_projects", arguments: "{}", outcome: "ok", spoken: "Il y a 2 projets : A et B.", ms: 12 });
    await writeAudit(db, { tokenId: 1, clientId: "mcpc_x", address: "160.79.105.1", method: "tools/call", tool: "get_factory_status", arguments: "{}", outcome: "error", spoken: "x", ms: 3 });
    const list = await listAudit(db, 10);
    assert.deepEqual(
      list.map((a) => [a.tool, a.outcome]),
      [
        ["get_factory_status", "error"],
        ["list_projects", "ok"],
      ],
    );
    assert.ok(list[0].at instanceof Date);
  });

  it("the tools' reads: projects not archived, tickets in progress", async () => {
    const projects = await listProjects(db);
    assert.ok(Array.isArray(projects));
    assert.equal(typeof (await ticketsInProgress(db)), "number");
  });
});

describe("the Claude connector before migration 0050", { skip: !PRE && "no MCP_TEST_PRE_DATABASE_URL" }, () => {
  let pool: Pool;
  let db: Db;
  before(() => {
    pool = new Pool({ connectionString: PRE, max: 2 });
    db = drizzle(pool, { schema });
  });
  after(async () => pool?.end());

  it("every read and write says not ready (the routes' 503), and the tools' reads still work", async () => {
    await assert.rejects(getOwner(db), McpNotReady);
    await assert.rejects(getClient(db, "mcpc_aaaaaaaaaaaaaaaa"), McpNotReady);
    await assert.rejects(tokenByPublicId(db, "aaaaaaaaaaaa"), McpNotReady);
    await assert.rejects(writeAudit(db, { tokenId: null, clientId: null, address: null, method: "x", tool: null, arguments: null, outcome: "ok", spoken: null, ms: null }), McpNotReady);
    await assert.rejects(redeemCode(db, "0".repeat(64)), McpNotReady);
    assert.ok(Array.isArray(await listProjects(db)));
  });
});
