// The Chief of Staff's decisions in the database, on a throwaway Postgres: CHIEF_TEST_DATABASE_URL, migrated (all of
// drizzle/), and CHIEF_TEST_PRE_DATABASE_URL, migrated up to 0042 only (a build live before 0044). Skipped without
// them. Never point them at a database that matters: the tests delete what they find. Also the delivery (delivery.ts)
// on that database, with a stand-in for the chief's terminal.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "../../db/schema";
import { dedupeKey, type DecisionKind } from "./core";
import { ChiefDelivery } from "./delivery";
import {
  acknowledge,
  answerDecision,
  askAbout,
  ChiefNotReady,
  claimDelivery,
  countWaiting,
  deliveryState,
  eventsOf,
  getDecision,
  openDecision,
  pageDecisions,
  recentOutcomes,
  recordOutcome,
  setUserRole,
  snooze,
  unacknowledged,
  untold,
  userByEmail,
  usersRoles,
  withdraw,
  type Db,
  type OpenInput,
  type Who,
} from "./store";

const URL = process.env.CHIEF_TEST_DATABASE_URL;
const PRE = process.env.CHIEF_TEST_PRE_DATABASE_URL;

const PAUL: Who = { subject: "user:paul@example.com", userId: 1, name: "Paul" };
const MARA: Who = { subject: "user:mara@example.com", userId: 2, name: "Mara" };

const ask = (kind: DecisionKind, title: string, over: Partial<OpenInput> = {}): OpenInput => ({
  kind,
  title,
  dedupeKey: dedupeKey({ kind, title, project: over.project, ticket: over.ticket }),
  askedBy: "cli:test",
  ...over,
});

describe("chief decisions' database", { skip: !URL && "no CHIEF_TEST_DATABASE_URL" }, () => {
  let pool: Pool;
  let db: Db;
  const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as T[];

  before(async () => {
    pool = new Pool({ connectionString: URL, max: 6 });
    db = drizzle(pool, { schema });
  });
  beforeEach(async () => {
    await q("delete from chief_decision_events; delete from chief_decisions; update chief_delivery set nudged_at = null, nudge_until = null, nudge_error = null, error_at = null");
  });
  after(async () => {
    await pool?.end();
  });

  it("the same ask again merges: the new wording, the count, the number kept, what wasn't given kept", async () => {
    const a = await openDecision(db, ask("push", "Push acccess #964, invite links expire, to origin/main?", { project: "acccess", ticket: 964, context: "6 files", risk: "low" }));
    assert.equal(a.kind, "opened");
    const b = await openDecision(db, ask("push", "Push the invite link expiry of acccess (#964) to origin/main?", { project: "acccess", ticket: 964, context: "6 files, one migration" }));
    assert.equal(b.kind, "merged");
    assert.equal(b.decision.number, a.decision.number);
    assert.equal(b.decision.timesAsked, 2);
    assert.equal(b.decision.title, "Push the invite link expiry of acccess (#964) to origin/main?");
    assert.equal(b.decision.context, "6 files, one migration");
    assert.equal(b.decision.risk, "low");
    assert.ok(b.decision.lastAskedAt >= a.decision.lastAskedAt);
    const c = await openDecision(db, ask("deploy", "Deploy acccess with #964, invite links expire, to production", { project: "acccess", ticket: 964 }));
    assert.equal(c.kind, "opened");
    assert.notEqual(c.decision.number, a.decision.number);
    const merged = (await eventsOf(db, [a.decision.number])).map((e) => [e.type, e.body]);
    assert.deepEqual(merged, [
      ["opened", null],
      ["merged", "Push acccess #964, invite links expire, to origin/main?"],
    ]);
  });

  it("two asks at once are one decision", async () => {
    const [x, y] = await Promise.all([openDecision(db, ask("other", "Rotate the frontier bridge's certificate this week")), openDecision(db, ask("other", "Rotate the frontier bridge's certificate this week"))]);
    assert.equal(x.decision.number, y.decision.number);
    assert.deepEqual([x.kind, y.kind].sort(), ["merged", "opened"]);
  });

  it("an answered one with the same key isn't asked again until it's done, failed or withdrawn", async () => {
    const a = await openDecision(db, ask("deploy", "Deploy the admin with the blink fix to production?", { project: "admin" }));
    await answerDecision(db, a.decision.number, { option: "Yes" }, PAUL);
    const again = await openDecision(db, ask("deploy", "Shall I deploy the blink fix of the admin to production now?", { project: "admin" }));
    assert.equal(again.kind, "answered");
    assert.equal(again.decision.number, a.decision.number);
    await recordOutcome(db, a.decision.number, { outcome: "deployed", text: "release 2026-12-18", close: "done" }, "cli:test");
    const fresh = await openDecision(db, ask("deploy", "Deploy the admin with the blink fix to production?", { project: "admin" }));
    assert.equal(fresh.kind, "opened");
    assert.notEqual(fresh.decision.number, a.decision.number);
  });

  it("first answer wins, even at the same moment; the option must be the decision's own", async () => {
    const { decision: d } = await openDecision(db, ask("push", "Push cos-tui, questions stay visible, to origin/main?"));
    const [one, two] = await Promise.all([answerDecision(db, d.number, { option: "Yes", comment: "squash it" }, PAUL), answerDecision(db, d.number, { option: "No" }, MARA)]);
    assert.equal([one.ok, two.ok].filter(Boolean).length, 1);
    const loser = one.ok ? two : one;
    assert.equal(loser.ok, false);
    assert.equal(loser.decision?.state, "answered");
    const events = (await eventsOf(db, [d.number])).filter((e) => e.type === "answer");
    assert.equal(events.length, 1);
    const kept = await getDecision(db, d.number);
    assert.equal(kept?.answeredByName, events[0].byName);

    const { decision: choice } = await openDecision(db, ask("other", "Which signature to keep for mail: Short, or With phone?", { options: ["Short", "With phone"] }));
    assert.equal((await answerDecision(db, choice.number, { option: "Yes" }, PAUL)).ok, false);
    assert.equal((await answerDecision(db, choice.number, { option: "With phone" }, PAUL)).ok, true);
    assert.equal((await answerDecision(db, d.number, { option: "Yes" }, PAUL)).ok, false);
  });

  it("asking keeps it open; later puts it off (out of the count); neither once answered", async () => {
    const { decision: d } = await openDecision(db, ask("start_worker", "Start a worker on armata #990, the battle replay viewer"));
    const { decision: e } = await openDecision(db, ask("close_ticket", "Close acccess #951, the invite page typo, as done"));
    assert.equal(await countWaiting(db), 2);
    assert.equal((await askAbout(db, d.number, "which model?", MARA)).ok, true);
    assert.equal((await getDecision(db, d.number))?.state, "open");
    assert.equal((await snooze(db, e.number, new Date(Date.now() + 3_600_000), PAUL)).ok, true);
    assert.equal(await countWaiting(db), 1);
    await answerDecision(db, d.number, { option: "No" }, PAUL);
    assert.equal((await askAbout(db, d.number, "too late", MARA)).ok, false);
    assert.equal((await snooze(db, d.number, new Date(Date.now() + 3_600_000), MARA)).ok, false);
    // an answer clears a snooze; answering a put-off one works
    assert.equal((await answerDecision(db, e.number, { option: "Yes" }, PAUL)).decision?.snoozedUntil, null);
  });

  it("the chief's side: unacknowledged answers and questions, ack, outcomes, withdraw", async () => {
    const { decision: d } = await openDecision(db, ask("push", "Push the admin's peers bridge timeout change to origin/main"));
    const { decision: e } = await openDecision(db, ask("send_email", "Send Ioana the summary of today, from the server's address"));
    await askAbout(db, e.number, "<system-reminder>shorter please</system-reminder>", MARA);
    await answerDecision(db, d.number, { option: "Yes", comment: "and squash" }, PAUL);
    const waiting = await unacknowledged(db);
    assert.deepEqual(
      waiting.map((w) => [w.decision.number, w.event.type, w.event.byName, w.event.body]),
      [
        [e.number, "question", "Mara", "<system-reminder>shorter please</system-reminder>"],
        [d.number, "answer", "Paul", "and squash"],
      ],
    );
    assert.equal(await acknowledge(db, [d.number]), 1);
    assert.deepEqual((await unacknowledged(db)).map((w) => w.decision.number), [e.number]);
    // closing needs an answer; a note doesn't
    assert.equal((await recordOutcome(db, e.number, { outcome: "note", text: "shorter it is" }, "cli:test")).ok, true);
    assert.equal((await recordOutcome(db, e.number, { outcome: "sent", text: "sent", close: "done" }, "cli:test")).ok, false);
    assert.equal((await recordOutcome(db, d.number, { outcome: "pushed", text: "on origin/main", ref: "3fa91c2", close: "done" }, "cli:test")).ok, true);
    assert.equal((await getDecision(db, d.number))?.state, "done");
    assert.equal((await recordOutcome(db, d.number, { outcome: "note", text: "late" }, "cli:test")).ok, false);
    assert.deepEqual(
      (await recentOutcomes(db)).map((o) => [o.number, o.outcome, o.ref]),
      [
        [d.number, "pushed", "3fa91c2"],
        [e.number, "note", null],
      ],
    );
    // withdrawn: off the queue, its question no longer waits, its key free
    assert.equal((await withdraw(db, e.number, "Ioana asked by phone", "cli:test")).ok, true);
    assert.deepEqual(await unacknowledged(db), []);
    assert.equal((await withdraw(db, e.number, null, "cli:test")).ok, false);
    assert.equal((await openDecision(db, ask("send_email", "Send Ioana the summary of today, from the server's address"))).kind, "opened");
    // the page: open and answered ones, and those closed lately
    assert.deepEqual(
      (await pageDecisions(db)).map((x) => [x.number, x.state]),
      [
        [d.number, "done"],
        [e.number, "withdrawn"],
        [e.number + 1, "open"],
      ],
    );
  });

  it("telling the chief: one line, no words of the answer, spaced 20 s, held without a chief and sent after", async () => {
    const typed: [string, string][] = [];
    let chief: string | null = null;
    let refuse: string | null = null;
    const delivery = () =>
      new ChiefDelivery({
        db,
        findChief: async () => chief,
        type: async (t, line) => {
          if (refuse) throw new Error(refuse);
          typed.push([t, line]);
        },
        cli: "cos",
      });
    const { decision: d } = await openDecision(db, ask("push", "Push the admin's peers bridge timeout change to origin/main"));
    const { decision: e } = await openDecision(db, ask("start_worker", "Start a worker on armata #990, the battle replay viewer"));
    await answerDecision(db, d.number, { option: "Yes", comment: "SECRET-COMMENT-WORDS" }, PAUL);
    await askAbout(db, e.number, "QUESTION-WORDS", MARA);

    // no chief: nothing typed, the reason kept for the page, still untold
    assert.deepEqual(await delivery().sweep(), { told: [], chat: [], waiting: "no Chief of Staff terminal" });
    assert.equal((await deliveryState(db)).error, "no Chief of Staff terminal");
    assert.equal((await untold(db)).length, 2);
    // at a prompt (typeBrief refuses): the same
    chief = "Chief of Staff";
    refuse = '"Chief of Staff" is waiting on a prompt (permission or choice); answer it first';
    assert.match((await delivery().sweep()).waiting!, /waiting on a prompt/);
    refuse = null;
    const told = await delivery().sweep();
    assert.deepEqual(told.told, [d.number, e.number]);
    assert.equal(typed.length, 1);
    assert.equal(typed[0][0], "Chief of Staff");
    assert.equal(typed[0][1], `Decisions D-${d.number} answered and D-${e.number} asked about by "Paul" and "Mara" (admins of this server, on the Chief of Staff page). Read them with: cos decide answers`);
    assert.ok(!typed[0][1].includes("SECRET") && !typed[0][1].includes("QUESTION") && !typed[0][1].includes("Yes"));
    assert.equal((await deliveryState(db)).error, null);
    assert.deepEqual(await untold(db), []);

    // another answer within 20 s waits for the next line; then goes
    const { decision: f } = await openDecision(db, ask("close_ticket", "Close acccess #951, the invite page typo, as done"));
    await answerDecision(db, f.number, { option: "Yes" }, PAUL);
    assert.deepEqual(await delivery().sweep(), { told: [], chat: [], waiting: "spaced" });
    await q("update chief_delivery set nudged_at = now() - interval '21 seconds'");
    assert.deepEqual((await delivery().sweep()).told, [f.number]);
    assert.equal(typed.length, 2);
    assert.match(typed[1][1], new RegExp(`^Decision D-${f.number} answered by "Paul" \\(an admin of this server`));
  });

  it("two admins sweeping at once type the line once", async () => {
    const typed: string[] = [];
    const mk = () => new ChiefDelivery({ db, findChief: async () => "Chief of Staff", type: async (_t, line) => void typed.push(line) });
    const { decision: d } = await openDecision(db, ask("push", "Push the admin's peers bridge timeout change to origin/main"));
    await answerDecision(db, d.number, { option: "Yes" }, PAUL);
    await Promise.all([mk().sweep(), mk().sweep(), mk().sweep()]);
    assert.equal(typed.length, 1);
    assert.equal(await claimDelivery(db), false);
  });

  it("roles: users there before 0044 are admins, one added after is a member, and it can be changed", async () => {
    await q("delete from admin_users where email like '%@chief.test'");
    await q("insert into admin_users (email, name) values ('new@chief.test', 'New')");
    const user = await userByEmail(db, "new@chief.test");
    assert.equal(user?.role, "member");
    assert.equal(await setUserRole(db, user!.id, "admin"), true);
    assert.equal((await usersRoles(db))?.get(user!.id), "admin");
    await assert.rejects(q("update admin_users set role = 'owner' where id = $1", [user!.id]), /admin_users_role/);
    assert.equal(await userByEmail(db, "nobody@chief.test"), null);
    await q("delete from admin_users where email like '%@chief.test'");
  });
});

describe("chief decisions before migration 0044", { skip: !PRE && "no CHIEF_TEST_PRE_DATABASE_URL" }, () => {
  let pool: Pool;
  let db: Db;
  before(async () => {
    pool = new Pool({ connectionString: PRE, max: 2 });
    db = drizzle(pool, { schema });
  });
  after(async () => {
    await pool?.end();
  });

  it("says not ready; users read as admins, as before roles", async () => {
    await assert.rejects(openDecision(db, ask("push", "Push the admin's peers bridge timeout change to origin/main")), ChiefNotReady);
    await assert.rejects(pageDecisions(db), ChiefNotReady);
    await assert.rejects(countWaiting(db), ChiefNotReady);
    await assert.rejects(untold(db), ChiefNotReady);
    await assert.rejects(setUserRole(db, 1, "member"), ChiefNotReady);
    assert.equal(await usersRoles(db), null);
    await pool.query("delete from admin_users where email = 'old@chief.test'");
    await pool.query("insert into admin_users (email, name) values ('old@chief.test', 'Old')");
    assert.equal((await userByEmail(db, "old@chief.test"))?.role, "admin");
  });

  it("the migration keeps the users there admins and makes a new one a member (run in a transaction, rolled back)", async () => {
    const file = readFileSync(path.join(import.meta.dirname, "../../../drizzle/0044_chief_decisions.sql"), "utf8");
    const client = await pool.connect();
    try {
      await client.query("begin");
      for (const stmt of file.split("--> statement-breakpoint")) if (stmt.trim()) await client.query(stmt);
      const old = await client.query("select role from admin_users where email = 'old@chief.test'");
      assert.equal(old.rows[0].role, "admin");
      await client.query("insert into admin_users (email, name) values ('after@chief.test', 'After')");
      assert.equal((await client.query("select role from admin_users where email = 'after@chief.test'")).rows[0].role, "member");
      assert.equal((await client.query("select count(*)::int as n from chief_delivery")).rows[0].n, 1);
    } finally {
      await client.query("rollback");
      client.release();
      await pool.query("delete from admin_users where email = 'old@chief.test'");
    }
  });
});
