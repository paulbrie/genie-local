// The Usage tab's history in the database (store.ts), on a throwaway Postgres: USAGE_TEST_DATABASE_URL, migrated (all
// of drizzle/), and USAGE_TEST_PRE_DATABASE_URL, migrated up to 0054 only (a build live before 0055). Skipped without
// them. Never point them at a database that matters: the tests delete what they find. Also the rollup (rollup.ts) on
// that database over folders of its own: twice, at once, and after the records are gone.
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "../../db/schema";
import type { Db } from "../chief/store";
import { dayWindow, type Tokens } from "./core";
import { seenKey, type DeltaRow } from "./parse";
import { rollup, type Places, type RollupStore } from "./rollup";
import { taskReadings, chiefModel, commitRead, cursors, dayTotal, pruneSeen, readSums, setWhole, staffLinks, UsageNotReady, voiceSeconds, type Cursor } from "./store";
import { claudeLine } from "./testing";

const URL = process.env.USAGE_TEST_DATABASE_URL;
const PRE = process.env.USAGE_TEST_PRE_DATABASE_URL;

const tk = (input: number, output: number, cacheRead = 0, cacheWrite = 0, calls = 1): Tokens => ({ input, output, cacheRead, cacheWrite, cacheWrite1h: 0, calls });
const row = (over: Partial<DeltaRow> = {}): DeltaRow => ({ source: "claude", model: "claude-opus-5-5", day: "2026-12-20", session: "s1", agent: "", project: "", tokens: tk(10, 1), firstAt: "2026-12-20T10:00:00Z", lastAt: "2026-12-20T10:00:00Z", ...over });
const cursor = (p: string, readTo: number): Cursor => ({ path: p, source: "claude", ino: 42, readTo, size: readTo, mtimeMs: 1.5, state: { last: null, skipping: false } });
const W = dayWindow(new Date("2026-12-20T12:00:00Z"));

describe("the usage history in the database", { skip: !URL && "no USAGE_TEST_DATABASE_URL" }, () => {
  let pool: Pool;
  let db: Db;
  const q = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as T[];
  const dbStore = (): RollupStore => ({
    cursors: (s) => cursors(db, s),
    commitRead: (i) => commitRead(db, i),
    setWhole: (r, k) => setWhole(db, r, k),
    pruneSeen: (d) => pruneSeen(db, d),
  });

  before(() => {
    pool = new Pool({ connectionString: URL, max: 6 });
    db = drizzle(pool, { schema }) as unknown as Db;
  });
  after(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await q("delete from usage_daily");
    await q("delete from usage_cursors");
    await q("delete from usage_seen");
    await q("delete from chief_thread_workers");
    await q("delete from chief_messages");
    await q("delete from chief_threads");
  });

  it("attributes each session once and separates the chief from delegated models", async () => {
    const [a, b] = await q<{ id: number }>("insert into chief_threads (title) values ('First thread'), ('Next thread') returning id");
    await q(`insert into chief_thread_workers (thread_id, name, state, agent_id) values
      ($1, 'Build', 'running', 'aaa1'), ($1, 'Repeat', 'finished', 'aaa1'),
      ($1, 'Check', 'finished', 'codex-session1'), ($2, 'Reuse', 'running', 'aaa1')`, [a.id, b.id]);
    await q(`insert into usage_daily (source, model, session, agent, day, input, last_at) values
      ('claude','opus@long','s1','','2026-12-19',99,now() - interval '1 day'),
      ('claude','sonnet','s1','aaa1','2026-12-19',5,now()),
      ('claude','sonnet','s1','aaa1','2026-12-20',6,now()),
      ('codex','gpt','session1','','2026-12-19',12,now())`);
    assert.equal(await chiefModel(db, "s1"), "opus");
    assert.deepEqual((await taskReadings(db, a.id)).map(r => [r.name, r.tokens?.input]), [
      ["Build", 11], ["Repeat", undefined], ["Check", 12],
    ]);
    assert.equal((await taskReadings(db, b.id))[0].tokens, null);
  });

  it("a read's sums, its answers and its cursor are kept together; read again from the same place, refused", async () => {
    const key = seenKey("claude", "msg_1");
    const build = (counted: Set<string>) => ({
      rows: counted.has(key) ? [] : [row({ tokens: tk(10, 1, 100, 5) })],
      seen: counted.has(key) ? [] : [{ key, day: "2026-12-20" }],
      cursor: cursor("/t/a.jsonl", 500),
    });
    assert.equal(await commitRead(db, { path: "/t/a.jsonl", expect: null, keys: [key], chief: "s1", build }), "kept");
    // (another admin read it first: its cursor is no longer where this read started)
    assert.equal(await commitRead(db, { path: "/t/a.jsonl", expect: null, keys: [key], chief: "s1", build }), "moved");
    assert.equal(await commitRead(db, { path: "/t/a.jsonl", expect: { ino: 42, readTo: 100 }, keys: [key], chief: "s1", build }), "moved");
    // from where it stopped, the same answer again: already counted
    assert.equal(await commitRead(db, { path: "/t/a.jsonl", expect: { ino: 42, readTo: 500 }, keys: [key], chief: "s1", build }), "kept");
    const [r] = await q<{ input: string; cache_read: string; calls: number; chief: boolean }>("select input, cache_read, calls, chief from usage_daily");
    assert.deepEqual([Number(r.input), Number(r.cache_read), r.calls, r.chief], [10, 100, 1, true]);
    const c = (await cursors(db, ["claude"])).get("/t/a.jsonl")!;
    assert.deepEqual([c.ino, c.readTo, c.mtimeMs, c.state], [42, 500, 1.5, { last: null, skipping: false }]);
    // the 64-bit keys round-trip, negative ones too
    const keys = await q<{ key: string }>("select key::text as key from usage_seen");
    assert.deepEqual(keys.map((k) => k.key), [key]);
  });

  it("a build that throws keeps nothing", async () => {
    await assert.rejects(
      commitRead(db, {
        path: "/t/b.jsonl",
        expect: null,
        keys: [],
        chief: null,
        build: () => {
          throw new Error("boom");
        },
      }),
      /boom/,
    );
    assert.equal((await q("select 1 from usage_cursors")).length, 0);
  });

  it("sums add up by day, session and agent; the chief's mark and the project stay once set", async () => {
    const add = (rows: DeltaRow[], chief: string | null, p: string, to: number, from: number | null) =>
      commitRead(db, { path: p, expect: from === null ? null : { ino: 42, readTo: from }, keys: [], chief, build: () => ({ rows, seen: [], cursor: cursor(p, to) }) });
    await add([row(), row({ agent: "a1", model: "claude-sonnet-5-5", tokens: tk(5, 5) })], "s1", "/t/c", 10, null);
    await add([row({ project: "armata", tokens: tk(1, 1, 0, 0, 0), lastAt: "2026-12-20T11:00:00Z" })], null, "/t/c", 20, 10);
    await add([row({ day: "2026-12-12", tokens: tk(100, 0) }), row({ source: "codex", model: "gpt-6.2-sol", session: "c1", day: "2026-12-15", tokens: tk(3, 3, 30) })], null, "/t/d", 5, null);
    await setWhole(db, [{ source: "muse_pod", model: "muse", day: "2026-12-19", session: "", agent: "", project: "", tokens: tk(900, 100, 0, 0, 145), firstAt: null, lastAt: null }], []);
    await setWhole(db, [{ source: "muse_pod", model: "muse", day: "2026-12-19", session: "", agent: "", project: "", tokens: tk(1000, 200, 0, 0, 150), firstAt: null, lastAt: null }], []);
    const s = await readSums(db, W);
    const own = s.units.filter((u) => u.session === "s1" && !u.agent && u.bucket === "today");
    assert.equal(own.length, 1);
    assert.deepEqual([own[0].chief, own[0].project, own[0].tokens], [true, "armata", tk(11, 2, 0, 0, 1)]);
    assert.deepEqual(
      s.models.map((m) => [m.source, m.model, m.bucket, m.tokens.input, m.tokens.calls]).sort(),
      [
        ["claude", "claude-opus-5-5", "old", 100, 1],
        ["claude", "claude-opus-5-5", "today", 11, 1],
        ["claude", "claude-sonnet-5-5", "today", 5, 1],
        ["codex", "gpt-6.2-sol", "week", 3, 1],
        ["muse_pod", "muse", "week", 1000, 150],
      ].sort(),
    );
    assert.deepEqual(
      s.days.map((d) => [d.model, d.day]).sort(),
      [
        ["claude-opus-5-5", "2026-12-12"],
        ["claude-opus-5-5", "2026-12-20"],
        ["claude-sonnet-5-5", "2026-12-20"],
        ["gpt-6.2-sol", "2026-12-15"],
        ["muse", "2026-12-19"],
      ].sort(),
    );
    assert.deepEqual(
      s.spans.sort((a, b) => a.source.localeCompare(b.source)),
      [
        { source: "claude", oldest: "2026-12-12", newest: "2026-12-20" },
        { source: "codex", oldest: "2026-12-15", newest: "2026-12-15" },
        { source: "muse_pod", oldest: "2026-12-19", newest: "2026-12-19" },
      ],
    );
    assert.deepEqual(await dayTotal(db, "2026-12-20"), tk(16, 7, 0, 0, 2));
    assert.deepEqual(await dayTotal(db, "2026-01-01"), tk(0, 0, 0, 0, 0));
    const [t] = await q<{ first_at: Date; last_at: Date }>("select first_at, last_at from usage_daily where session = 's1' and agent = '' and day = '2026-12-20'");
    assert.equal(t.last_at.toISOString(), "2026-12-20T11:00:00.000Z");
  });

  it("the answers counted before a day are forgotten, their sums kept", async () => {
    await commitRead(db, {
      path: "/t/e",
      expect: null,
      keys: [],
      chief: null,
      build: () => ({ rows: [row({ day: "2026-10-01" })], seen: [{ key: seenKey("claude", "old"), day: "2026-10-01" }, { key: seenKey("claude", "new"), day: "2026-12-20" }], cursor: cursor("/t/e", 1) }),
    });
    assert.equal(await pruneSeen(db, "2026-10-21"), 1);
    assert.equal((await q("select 1 from usage_seen")).length, 1);
    assert.equal((await q("select 1 from usage_daily")).length, 1);
  });

  it("the threads' staff by agent id, and the voice call's minutes by UTC day", async () => {
    const [{ id }] = await q<{ id: number }>("insert into chief_threads (title, project, origin, created_by_subject, created_by_name) values ('Usage tab', 'admin', 'chief', 'chief', 'chief') returning id");
    await q("insert into chief_thread_workers (thread_id, name, state, agent_id) values ($1, 'one', 'running', 'a1'), ($1, 'two', 'finished', null), ($1, 'three', 'finished', '')", [id]);
    assert.deepEqual(await staffLinks(db), { staff: [{ threadId: id, agentId: "a1" }], threads: [{ id, title: "Usage tab", project: "admin", closed: false }] });
    await q("delete from voice_calls");
    await q(
      `insert into voice_calls (owner_email, provider, started_at, expires_at, ended_at, ended_how, seconds)
       select 'o@example.com', 'stand-in', t::timestamptz, t::timestamptz + interval '1 hour', t::timestamptz + interval '1 minute', 'ended', s
       from (values ('2026-12-20T00:30:00Z', 60), ('2026-12-19T23:30:00Z', 120), ('2026-12-01T10:00:00Z', 600), ('2026-12-20T09:00:00Z', null)) v(t, s)`,
    );
    assert.deepEqual(await voiceSeconds(db, W), { today: 60, week: 180, all: 780, calls: 3, since: "2026-12-01" });
    await q("delete from voice_calls");
  });

  describe("the rollup on the database", () => {
    let root = "";
    let places: Places;
    const SESSION = "dddddddd-1111-2222-3333-444444444444";
    before(async () => {
      root = await fs.mkdtemp(path.join(os.tmpdir(), "usage-store-"));
      places = { claudeHome: path.join(root, "claude"), codexHome: path.join(root, "codex"), codexBox: path.join(root, "box"), museState: path.join(root, "muse"), projectsRoot: "/opt/project/projects" };
      const dir = path.join(places.claudeHome, "projects", "-opt-project");
      await fs.mkdir(dir, { recursive: true });
      const body = Array.from({ length: 300 }, (_, i) => claudeLine({ id: `msg_${i}`, sessionId: SESSION, ts: `2026-12-${String(10 + (i % 10)).padStart(2, "0")}T12:00:00Z`, input: 1, output: 2, read: 3, write: 4 })).join("\n");
      await fs.writeFile(path.join(dir, `${SESSION}.jsonl`), `${body}\n`);
    });
    after(async () => {
      await fs.rm(root, { recursive: true, force: true });
    });

    it("twice, and two at once, count what once does; the records gone, the history stays", async () => {
      await Promise.all([rollup(dbStore(), places, { chief: SESSION }), rollup(dbStore(), places, { chief: SESSION })]);
      await rollup(dbStore(), places, { chief: SESSION });
      const sum = async () => (await q<{ i: string; o: string; c: string }>("select sum(input)::text as i, sum(output)::text as o, sum(calls)::text as c from usage_daily"))[0];
      assert.deepEqual(await sum(), { i: "300", o: "600", c: "300" });
      assert.equal((await q("select distinct day from usage_daily")).length, 10);
      await fs.rm(path.join(places.claudeHome, "projects"), { recursive: true });
      await rollup(dbStore(), places, { chief: SESSION });
      assert.deepEqual(await sum(), { i: "300", o: "600", c: "300" });
    });
  });
});

describe("the usage history before migration 0055", { skip: !PRE && "no USAGE_TEST_PRE_DATABASE_URL" }, () => {
  let pool: Pool;
  let db: Db;
  before(() => {
    pool = new Pool({ connectionString: PRE, max: 2 });
    db = drizzle(pool, { schema }) as unknown as Db;
  });
  after(async () => {
    await pool.end();
  });

  it("every read and write says the history isn't ready, in words; the rollup stops there", async () => {
    await assert.rejects(readSums(db, W), UsageNotReady);
    await assert.rejects(dayTotal(db, "2026-12-20"), UsageNotReady);
    await assert.rejects(cursors(db, ["claude"]), UsageNotReady);
    await assert.rejects(commitRead(db, { path: "/x", expect: null, keys: [], chief: null, build: () => ({ rows: [], seen: [], cursor: cursor("/x", 0) }) }), UsageNotReady);
    await assert.rejects(readSums(db, W), /migration 0055/);
    const store: RollupStore = { cursors: (s) => cursors(db, s), commitRead: (i) => commitRead(db, i), setWhole: (r, k) => setWhole(db, r, k), pruneSeen: (d) => pruneSeen(db, d) };
    await assert.rejects(rollup(store, { claudeHome: "/nonexistent", codexHome: "/nonexistent", codexBox: "/nonexistent", museState: "/nonexistent", projectsRoot: "/opt/project/projects" }, { chief: null }), UsageNotReady);
    // (what isn't the usage's own still answers)
    assert.ok(Array.isArray((await staffLinks(db)).staff));
    assert.notEqual(await voiceSeconds(db, W), undefined);
  });
});
