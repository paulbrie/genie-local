// The database half of requests by email, on a throwaway Postgres: MAIL_TEST_DATABASE_URL, migrated (all of
// drizzle/), and MAIL_TEST_PRE_DATABASE_URL, migrated up to 0039 only (a build live before its migration). Skipped
// without them. Never point them at a database that matters: the tests delete what they find.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "../../db/schema";
import { InboxError, MailPoller, pgPollerStore, type InboxCaller } from "./poller";
import {
  claimLease,
  hasMailRoleColumns,
  listLog,
  listRights,
  loadPeople,
  MailNotReady,
  portalMailRoles,
  purgeLog,
  readSettings,
  revokeWithMailRole,
  savePage,
  setAdminMailRole,
  setPortalMailRole,
  switchOff,
  switchOn,
  todayCounts,
  type Db,
} from "./store";

const URL = process.env.MAIL_TEST_DATABASE_URL;
const PRE = process.env.MAIL_TEST_PRE_DATABASE_URL;
const BOX = "lumen-3@mail.example";

const verified = (from: string) => ({ v: 1, verified: true, code: "verified", reason: "signed", domain: from.split("@")[1], automatic: false, from, signature: null, signed: [], recipients: 1, checkedAt: "" });

describe("mail requests' database", { skip: !URL && "no MAIL_TEST_DATABASE_URL" }, () => {
  let pool: Pool;
  let db: Db;
  let shop: number;
  let web: number;
  let ana: number;
  let bo: number;
  let owner: number;
  const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as T[];

  before(async () => {
    pool = new Pool({ connectionString: URL, max: 6 });
    db = drizzle(pool, { schema });
    await q("delete from mail_requests; delete from mail_audit; delete from portal_audit; delete from portal_users; delete from admin_users; delete from tasks; delete from projects");
    await q("update mail_settings set enabled = false, cursor = null, lease_holder = null, lease_until = null, last_error = null, address = null, strangers_day = null, strangers_dropped = 0");
    [{ id: shop }] = await q<{ id: number }>("insert into projects (slug, path) values ('shop', '/x/shop') returning id");
    [{ id: web }] = await q<{ id: number }>("insert into projects (slug, path) values ('web', '/x/web') returning id");
    [{ id: ana }] = await q<{ id: number }>("insert into portal_users (project_id, name, email, role, token_hash) values ($1, 'Ana', 'Ana@Corp.example ', 'delegate', 'h1') returning id", [shop]);
    [{ id: bo }] = await q<{ id: number }>("insert into portal_users (project_id, name, email, role, token_hash) values ($1, 'Bo', 'bo@corp.example', 'ticket', 'h2') returning id", [shop]);
    [{ id: owner }] = await q<{ id: number }>("insert into admin_users (email, name) values ('owner@own.example', 'Owner') returning id");
  });
  after(async () => {
    await pool?.end();
  });

  it("the migration made the settings row, off, and every right off", async () => {
    const s = await readSettings(db);
    assert.equal(s.enabled, false);
    assert.equal(s.cursor, null);
    assert.equal(await hasMailRoleColumns(db), true);
    assert.deepEqual([...(await portalMailRoles(db, shop)).values()], [null, null]);
  });

  it("a right needs a valid address, unique among the project's live people, and Can ask at most for portal people", async () => {
    assert.deepEqual(await setPortalMailRole(db, { projectId: shop, userId: ana, role: "ticket", email: "not an address", by: "t" }), { error: "That isn't an email address." });
    assert.match((await setPortalMailRole(db, { projectId: shop, userId: ana, role: "delegate", email: "ana@corp.example", by: "t" }) as { error: string }).error, /users only/);
    assert.match((await setPortalMailRole(db, { projectId: shop, userId: ana, role: "ticket", email: "BO@corp.example", by: "t" }) as { error: string }).error, /Bo on this project has that address/);
    assert.deepEqual(await setPortalMailRole(db, { projectId: shop, userId: ana, role: "ticket", email: " ANA@corp.example", by: "t" }), { ok: true, email: "ana@corp.example" });
    const [row] = await q<{ email: string; mail_role: string }>("select email, mail_role from portal_users where id = $1", [ana]);
    assert.deepEqual(row, { email: "ana@corp.example", mail_role: "ticket" });
    assert.deepEqual(await setPortalMailRole(db, { projectId: web, userId: ana, role: "ticket", email: "ana@corp.example", by: "t" }), { error: "No such person on this project." });
    // the database holds the line too
    await assert.rejects(q("insert into portal_users (project_id, name, email, role, token_hash, mail_role) values ($1, 'Twin', 'ANA@corp.example', 'ticket', 'h3', 'ticket')", [shop]), /portal_users_mail_email_uq/);
    await assert.rejects(q("update admin_users set mail_role = 'all' where id = $1", [owner]), /admin_users_mail_role_check/);
    const audit = await q<{ action: string; detail: string }>("select action, detail from portal_audit where project_id = $1", [shop]);
    assert.deepEqual(audit, [{ action: "mail", detail: "Ana → Can ask (ana@corp.example) by t" }]);
  });

  it("two saves at once can't both take one address", async () => {
    const [{ id: cy }] = await q<{ id: number }>("insert into portal_users (project_id, name, role, token_hash) values ($1, 'Cy', 'ticket', 'h4') returning id", [web]);
    const [{ id: di }] = await q<{ id: number }>("insert into portal_users (project_id, name, role, token_hash) values ($1, 'Di', 'ticket', 'h5') returning id", [web]);
    const results = await Promise.all([
      setPortalMailRole(db, { projectId: web, userId: cy, role: "ticket", email: "same@corp.example", by: "t" }),
      setPortalMailRole(db, { projectId: web, userId: di, role: "ticket", email: "same@corp.example", by: "t" }),
    ]);
    assert.equal(results.filter((r) => "ok" in r).length, 1);
    await q("delete from portal_users where id in ($1, $2)", [cy, di]);
  });

  it("an admin user's right; revoking a portal person clears theirs", async () => {
    assert.deepEqual(await setAdminMailRole(db, { userId: owner, role: "delegate", by: "t" }), { ok: true });
    const rights = await listRights(db);
    assert.deepEqual(rights.map((r) => [r.kind, r.name, r.set, r.effective]), [["admin", "Owner", "delegate", "delegate"], ["portal", "Ana", "ticket", "ticket"]]);
    assert.deepEqual(await revokeWithMailRole(db, shop, ana), { name: "Ana" });
    assert.equal((await portalMailRoles(db, shop)).get(ana), null);
    // a new link lifts the revoke: the right stays off
    await q("update portal_users set revoked_at = null where id = $1", [ana]);
    assert.equal((await portalMailRoles(db, shop)).get(ana), null);
    await setPortalMailRole(db, { projectId: shop, userId: ana, role: "ticket", email: "ana@corp.example", by: "t" });
    const people = await loadPeople(db);
    assert.ok(people.some((p) => p.kind === "portal" && p.email === "ana@corp.example" && p.mailRole === "ticket"));
  });

  it("one reader holds the lease; a page is saved only from the cursor it was read at", async () => {
    assert.equal(await claimLease(db, "a"), null, "off: nobody reads");
    await switchOn(db, { cursor: "i1.10", mailbox: BOX, by: "t" });
    const [a, b] = await Promise.all([claimLease(db, "a"), claimLease(db, "b")]);
    assert.equal([a, b].filter(Boolean).length, 1);
    const holder = a ? "a" : "b";
    const other = a ? "b" : "a";
    const row = { managerMessageId: "m1", kind: "person", state: "filed", reason: "ticket", trial: true, receivedAt: new Date(), messageId: "<1@x>" };
    assert.deepEqual(await savePage(db, other, { prev: "i1.10", next: "i1.11", mailbox: BOX, rows: [row], strangersDropped: 0, day: "2026-12-17" }), { saved: false, inserted: 0 });
    assert.deepEqual(await savePage(db, holder, { prev: "i1.9", next: "i1.11", mailbox: BOX, rows: [row], strangersDropped: 0, day: "2026-12-17" }), { saved: false, inserted: 0 });
    assert.deepEqual(await savePage(db, holder, { prev: "i1.10", next: "i1.11", mailbox: BOX, rows: [row, { ...row, managerMessageId: "m2" }], strangersDropped: 2, day: "2026-12-17" }), { saved: true, inserted: 1 });
    const s = await readSettings(db);
    assert.deepEqual([s.cursor, s.strangersDropped, s.strangersDay], ["i1.11", 2, "2026-12-17"]);
    // a stranger's row with the same Message-ID never holds a person's back, and isn't held back either
    assert.deepEqual(await savePage(db, holder, { prev: "i1.11", next: "i1.12", mailbox: BOX, rows: [{ ...row, managerMessageId: "m3", kind: "stranger", state: "ignored" }], strangersDropped: 0, day: "2026-12-17" }), { saved: true, inserted: 1 });
    await switchOff(db, "t");
    const off = await readSettings(db);
    assert.deepEqual([off.enabled, off.cursor, off.leaseHolder], [false, null, null]);
    assert.equal(await claimLease(db, holder), null);
    await q("delete from mail_requests");
  });

  it("the reader on this database, a fake manager, two of them at once: each mail logged once", async () => {
    const mail: Record<string, unknown>[] = [];
    const add = (from: string, extra: Record<string, unknown> = {}) =>
      mail.push({ id: `m-${mail.length + 1}`, thread_id: "t", message_id: `<${mail.length + 1}@corp.example>`, received_at: new Date().toISOString(), from: { address: from, name: "" }, envelope_to: BOX, to: [{ address: BOX, name: "" }], cc: [], subject: "Please", text: "Do it.", verdict: verified(from), attachments: [], ...extra });
    let calls = 0;
    const inbox: InboxCaller = async (args) => {
      calls++;
      await new Promise((r) => setTimeout(r, 20));
      if (args.start_now) return { mailbox: BOX, messages: [], next: `i1.${mail.length}`, more: false };
      const at = Number(String(args.after).slice(3));
      const page = mail.slice(at, at + (args.limit ?? 20));
      return { mailbox: BOX, messages: page, next: `i1.${at + page.length}`, more: at + page.length < mail.length };
    };
    add("old@corp.example");
    await q("update mail_settings set enabled = true, cursor = null, enabled_at = now(), lease_holder = null, lease_until = null");
    const store = pgPollerStore(db);
    const p1 = new MailPoller({ store, inbox, holder: "prod" });
    const p2 = new MailPoller({ store, inbox, holder: "dev" });
    const first = await Promise.all([p1.tick(), p2.tick()]);
    assert.deepEqual(first.map((r) => r.status).sort(), ["busy", "started"]);
    add("ana@corp.example", { subject: "The logo", text: "Fix it.\n\n> On …, Lumen wrote:\n> old" });
    add("ana@corp.example", { message_id: "<2@corp.example>", id: "m-copy" });
    add("nobody@corp.example", { subject: "code 123456" });
    add("owner@own.example", { envelope_to: "lumen-3+web@mail.example", to: [{ address: "lumen-3+web@mail.example", name: "" }], attachments: [{ id: "a", filename: "brief.pdf", content_type: "application/pdf", size: 9000, stored: false, inline: false }] });
    const lease = await readSettings(db);
    const reader = lease.leaseHolder === "prod" ? p1 : p2;
    const results = await Promise.all([p1.tick(), p2.tick()]);
    assert.ok(results.some((r) => r.status === "ok"));
    void reader;
    const rows = await q<{ manager_message_id: string; kind: string; state: string; reason: string; text: string | null; subject: string; project_id: number | null; admin_user_id: number | null; portal_user_id: number | null; trial: boolean }>(
      "select manager_message_id, kind, state, reason, text, subject, project_id, admin_user_id, portal_user_id, trial from mail_requests order by id",
    );
    assert.deepEqual(
      rows.map((r) => [r.manager_message_id, r.kind, r.state, r.reason, r.text, r.subject, r.project_id, r.admin_user_id, r.portal_user_id, r.trial]),
      [
        ["m-2", "person", "filed", "ticket", "Fix it.", "The logo", shop, null, ana, true],
        ["m-4", "stranger", "ignored", "stranger", null, "code ••••", null, null, null, true],
        ["m-5", "person", "filed", "start_code", "Do it.", "Please", web, owner, null, true],
      ],
      "the old mail never read in, the copy (same Message-ID) logged once",
    );
    const log = await listLog(db, "did");
    assert.deepEqual(log.map((r) => [r.portalName ?? r.adminName, r.project]), [["Owner", "web"], ["Ana", "shop"]]);
    assert.equal((await listLog(db, "strangers")).length, 1);
    assert.deepEqual(await todayCounts(db), { all: 3, refused: 0, strangers: 1, did: 2 });
    // ticks again: nothing new
    await Promise.all([p1.tick(), p2.tick()]);
    assert.equal((await q("select 1 from mail_requests")).length, 3);
    assert.ok(calls <= 4);
  });

  it("an error is kept in words for the pane, and a good read clears it", async () => {
    const store = pgPollerStore(db);
    let fail = true;
    const inbox: InboxCaller = async (args) => {
      if (fail) throw new InboxError("unknown_tool");
      return { mailbox: BOX, messages: [], next: String(args.after), more: false };
    };
    await q("update mail_settings set lease_holder = null, lease_until = null");
    let now = new Date();
    const p = new MailPoller({ store, inbox, holder: "solo", now: () => now });
    assert.equal((await p.tick()).status, "error");
    assert.equal((await readSettings(db)).lastError, "Genie needs an update first: its manager doesn't know mail_inbox yet.");
    fail = false;
    now = new Date(now.getTime() + 10 * 60_000);
    assert.equal((await p.tick()).status, "ok");
    assert.equal((await readSettings(db)).lastError, null);
  });

  it("people, projects and tickets deleted leave the log; strangers go after 30 days, the rest after 180", async () => {
    const [{ id: gone }] = await q<{ id: number }>("insert into projects (slug, path) values ('gone', '/x/gone') returning id");
    const [{ id: task }] = await q<{ id: number }>("insert into tasks (project_id, title) values ($1, 't') returning id", [gone]);
    await q(
      "insert into mail_requests (manager_message_id, kind, state, received_at, project_id, task_id, portal_user_id) values ('keep', 'person', 'filed', now() - interval '100 days', $1, $2, $3), ('old', 'person', 'filed', now() - interval '181 days', null, null, null), ('s-old', 'stranger', 'ignored', now() - interval '31 days', null, null, null), ('s-new', 'automatic', 'ignored', now() - interval '29 days', null, null, null)",
      [gone, task, bo],
    );
    await q("delete from projects where id = $1", [gone]);
    await q("delete from portal_users where id = $1", [bo]);
    const [kept] = await q<{ project_id: number | null; task_id: number | null; portal_user_id: number | null }>("select project_id, task_id, portal_user_id from mail_requests where manager_message_id = 'keep'");
    assert.deepEqual(kept, { project_id: null, task_id: null, portal_user_id: null });
    await purgeLog(db);
    const left = (await q<{ manager_message_id: string }>("select manager_message_id from mail_requests where manager_message_id in ('keep', 'old', 's-old', 's-new') order by 1")).map((r) => r.manager_message_id);
    assert.deepEqual(left, ["keep", "s-new"]);
  });
});

describe("before migration 0040", { skip: !PRE && "no MAIL_TEST_PRE_DATABASE_URL" }, () => {
  let pool: Pool;
  let db: Db;
  before(() => {
    pool = new Pool({ connectionString: PRE, max: 2 });
    db = drizzle(pool, { schema });
  });
  after(async () => {
    await pool?.end();
  });

  it("says not ready, never breaks", async () => {
    await assert.rejects(readSettings(db), MailNotReady);
    await assert.rejects(listRights(db), MailNotReady);
    await assert.rejects(portalMailRoles(db, 1), MailNotReady);
    assert.equal(await hasMailRoleColumns(db), false);
    // the reader waits it out
    const store = pgPollerStore(db);
    let called = false;
    const p = new MailPoller({ store, inbox: async () => ((called = true), {}), holder: "x" });
    assert.equal((await p.tick()).status, "not_ready");
    assert.equal(called, false);
    // and the portal's tables answer as before: no mail_role named anywhere
    const r = await db.select().from(schema.portalUsers).limit(1);
    assert.ok(Array.isArray(r));
    const a = await db.select().from(schema.adminUsers).limit(1);
    assert.ok(Array.isArray(a));
    await db.execute(sql`select 1`);
  });
});
