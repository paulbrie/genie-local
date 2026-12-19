// The voice call in the database, on a throwaway Postgres: VOICE_TEST_DATABASE_URL, migrated (all of drizzle/), and
// VOICE_TEST_PRE_DATABASE_URL, migrated up to 0052 only (this build on a database before 0053). Skipped without them.
// Never point them at a database that matters: the tests delete what they find.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "../../db/schema";
import { postUserMessage, type Writer } from "../chief/chat-store";
import { listAudit, writeAudit, type Db } from "../mcp/store";
import {
  activeCall,
  addClosed,
  bumpCall,
  closedList,
  endCall,
  expireStale,
  getCall,
  getSettings,
  listCalls,
  removeClosed,
  setCaps,
  setEnabled,
  startCall,
  usage,
  voiceReady,
  VoiceError,
  VoiceNotReady,
  writesSince,
} from "./store";

const URL = process.env.VOICE_TEST_DATABASE_URL;
const PRE = process.env.VOICE_TEST_PRE_DATABASE_URL;
const OWNER = "paul@voice.test";
const owner: Writer = { subject: `user:${OWNER}`, userId: null, name: "Paul", admin: true };
const inMin = (m: number) => new Date(Date.now() + m * 60_000);

describe("the voice call's database (0053)", { skip: !URL && "no VOICE_TEST_DATABASE_URL" }, () => {
  let pool: Pool;
  let db: Db;
  const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as T[];
  before(() => {
    pool = new Pool({ connectionString: URL, max: 4 });
    db = drizzle(pool, { schema });
  });
  after(async () => {
    await q(`delete from chief_messages where by_subject = 'user:${OWNER}'`);
    await pool?.end();
  });
  beforeEach(async () => {
    await q("delete from voice_calls; update voice_settings set enabled = false, closed_projects = '{evoplayground,omv-prototype}', daily_cap_minutes = 30, monthly_cap_minutes = 700 where id = 1");
  });

  it("ready, its one row made by the migration: off, the payroll project closed by its folder and its old name, 30 and 700 minutes", async () => {
    assert.equal(await voiceReady(db), true);
    assert.deepEqual(await getSettings(db), { enabled: false, closedProjects: ["evoplayground", "omv-prototype"], dailyCapMinutes: 30, monthlyCapMinutes: 700, keySet: false, keyHint: null, agentId: null });
    await assert.rejects(q("insert into voice_settings (id) values (2)"), /voice_settings_one|duplicate|voice_settings_pkey/);
  });

  it("the owner's switch, the caps (bounds refused), the closed list (added once, removed once)", async () => {
    await setEnabled(db, true, "test");
    assert.equal((await getSettings(db)).enabled, true);
    await setCaps(db, { daily: 45 }, "test");
    assert.deepEqual([(await getSettings(db)).dailyCapMinutes, (await getSettings(db)).monthlyCapMinutes], [45, 700]);
    await setCaps(db, { monthly: 900 }, "test");
    assert.equal((await getSettings(db)).monthlyCapMinutes, 900);
    await assert.rejects(setCaps(db, { daily: 0 }, "test"), VoiceError);
    await assert.rejects(setCaps(db, { daily: 1.5 }, "test"), VoiceError);
    await assert.rejects(setCaps(db, { monthly: 20001 }, "test"), VoiceError);
    assert.equal(await addClosed(db, "armata", "test"), true);
    assert.equal(await addClosed(db, "armata", "test"), false);
    await assert.rejects(addClosed(db, "../etc", "test"), VoiceError);
    assert.deepEqual(await closedList(db), ["evoplayground", "omv-prototype", "armata"]);
    assert.equal(await removeClosed(db, "evoplayground", "test"), true);
    assert.equal(await removeClosed(db, "evoplayground", "test"), false);
    assert.deepEqual(await closedList(db), ["omv-prototype", "armata"]);
  });

  it("one call not ended per owner, even two starts at once; ended once, its seconds; stale ones expired; the log", async () => {
    const [a, b] = await Promise.all([startCall(db, { owner: OWNER, provider: "stand-in", expiresAt: inMin(15) }), startCall(db, { owner: OWNER.toUpperCase(), provider: "stand-in", expiresAt: inMin(15) })]);
    const ok = [a, b].filter((x) => x.ok);
    const busy = [a, b].find((x) => !x.ok) as { ok: false; active: { id: number } | null };
    assert.equal(ok.length, 1);
    const call = (ok[0] as { ok: true; call: { id: number; ownerEmail: string; provider: string } }).call;
    assert.deepEqual([call.ownerEmail, call.provider], [OWNER, "stand-in"]);
    assert.equal(busy.active?.id, call.id);
    assert.equal((await activeCall(db, OWNER))?.id, call.id);
    // another owner is apart
    const other = await startCall(db, { owner: "ana@voice.test", provider: "stand-in", expiresAt: inMin(15) });
    assert.equal(other.ok, true);
    await bumpCall(db, call.id, { toolCalls: 3, writes: 1 });
    await q("update voice_calls set started_at = now() - interval '90 seconds' where id = $1", [call.id]);
    const ended = await endCall(db, call.id, "ended");
    assert.deepEqual([ended?.endedHow, ended?.toolCalls, ended?.writes], ["ended", 3, 1]);
    assert.ok(ended!.seconds! >= 89 && ended!.seconds! <= 92, String(ended!.seconds));
    const twice = await endCall(db, call.id, "error");
    assert.equal(twice?.endedHow, "ended", "once");
    assert.equal(await activeCall(db, OWNER), null);
    assert.equal((await startCall(db, { owner: OWNER, provider: "stand-in", expiresAt: inMin(15) })).ok, true);
    // one never ended, past its end: expired at its end, and a new one may start
    await q("update voice_calls set started_at = now() - interval '20 minutes', expires_at = now() - interval '5 minutes' where owner_email = $1 and ended_at is null", [OWNER]);
    assert.equal(await activeCall(db, OWNER), null, "not live past its end");
    assert.equal(await expireStale(db), 1);
    const stale = (await listCalls(db, 10)).find((c) => c.ownerEmail === OWNER && c.endedHow === "expired")!;
    assert.equal(stale.seconds, 15 * 60);
    assert.deepEqual(
      (await listCalls(db, 10)).map((c) => c.ownerEmail),
      [OWNER, "ana@voice.test", OWNER],
    );
    assert.equal(await getCall(db, 0), null);
    await assert.rejects(q("insert into voice_calls (owner_email, provider, expires_at) values ('x', 'other', now())"), /voice_calls_provider/);
  });

  it("the minutes used in 24 hours and 30 days, a call going on counted to now", async () => {
    await q(`insert into voice_calls (owner_email, provider, started_at, expires_at, ended_at, ended_how, seconds) values
      ($1, 'stand-in', now() - interval '2 hours', now() - interval '105 minutes', now() - interval '110 minutes', 'ended', 600),
      ($1, 'stand-in', now() - interval '3 days', now() - interval '3 days' + interval '15 minutes', now() - interval '3 days' + interval '5 minutes', 'ended', 300),
      ($1, 'stand-in', now() - interval '40 days', now() - interval '40 days', now() - interval '40 days', 'ended', 900),
      ($1, 'stand-in', now() - interval '60 seconds', now() + interval '14 minutes', null, null, null)`, [OWNER]);
    const u = await usage(db, OWNER);
    assert.ok(u.daySeconds >= 660 && u.daySeconds <= 662, String(u.daySeconds));
    assert.ok(u.monthSeconds >= 960 && u.monthSeconds <= 962, String(u.monthSeconds));
    assert.deepEqual(await usage(db, "nobody@voice.test"), { daySeconds: 0, monthSeconds: 0 });
  });

  it("the writes posted by voice: counted per person in a window; 'voice_call' only on a person's message; the audit's call", async () => {
    await q(`delete from chief_messages where by_subject = 'user:${OWNER}'`);
    await postUserMessage(db, { threadId: null, body: "Par la voix.", via: "voice_call" }, owner);
    await postUserMessage(db, { threadId: null, body: "Par le connecteur.", via: "claude_connector" }, owner);
    await postUserMessage(db, { threadId: null, body: "Depuis la page." }, owner);
    assert.equal(await writesSince(db, owner.subject, 600_000), 1);
    assert.equal(await writesSince(db, "user:ana@voice.test", 600_000), 0);
    await q(`update chief_messages set created_at = now() - interval '11 minutes' where by_subject = 'user:${OWNER}'`);
    assert.equal(await writesSince(db, owner.subject, 600_000), 0);
    await assert.rejects(q("insert into chief_messages (thread_id, author, kind, body, via) values (null, 'chief', 'text', 'x', 'voice_call')"), /chief_messages_via/);
    await writeAudit(db, { tokenId: null, clientId: null, address: "203.0.113.7", method: "voice/tool", tool: "read_thread", arguments: '{"thread":"T-1"}', outcome: "ok", spoken: "…", ms: 3, callId: 42 });
    await writeAudit(db, { tokenId: 7, clientId: "c", address: null, method: "tools/call", tool: "list_projects", arguments: "{}", outcome: "ok", spoken: "…", ms: 1 });
    const audit = await listAudit(db, 2);
    assert.deepEqual(
      audit.map((a) => [a.method, a.callId ?? null, a.tokenId]),
      [
        ["tools/call", null, 7],
        ["voice/tool", 42, null],
      ],
    );
    await q("delete from mcp_audit where call_id = 42 or token_id = 7");
  });
});

describe("before migration 0053", { skip: !PRE && "no VOICE_TEST_PRE_DATABASE_URL" }, () => {
  let pool: Pool;
  let db: Db;
  before(() => {
    pool = new Pool({ connectionString: PRE, max: 2 });
    db = drizzle(pool, { schema });
  });
  after(async () => {
    await pool.query(`delete from chief_messages where by_subject = 'user:${OWNER}'`).catch(() => {});
    await pool?.end();
  });

  it("not ready: the settings and calls throw VoiceNotReady; the closed list is the default one; no voice write counted", async () => {
    assert.equal(await voiceReady(db), false);
    await assert.rejects(getSettings(db), VoiceNotReady);
    await assert.rejects(startCall(db, { owner: OWNER, provider: "stand-in", expiresAt: inMin(15) }), VoiceNotReady);
    await assert.rejects(usage(db, OWNER), VoiceNotReady);
    await assert.rejects(setEnabled(db, true, "test"), VoiceNotReady);
    assert.deepEqual(await closedList(db), ["evoplayground", "omv-prototype"]);
    assert.equal(await writesSince(db, owner.subject, 600_000), 0);
    // the connector's audit as before (no call column named)
    await writeAudit(db, { tokenId: 7, clientId: "c", address: null, method: "tools/call", tool: "list_projects", arguments: "{}", outcome: "ok", spoken: "…", ms: 1 });
    assert.equal((await listAudit(db, 1))[0].callId ?? null, null);
    await pool.query("delete from mcp_audit where token_id = 7");
    // and 0052's check still refuses a voice call's mark there
    await assert.rejects(pool.query("insert into chief_messages (thread_id, author, kind, body, by_subject, via) values (null, 'user', 'text', 'x', $1, 'voice_call')", [owner.subject]), /chief_messages_via/);
  });
});
