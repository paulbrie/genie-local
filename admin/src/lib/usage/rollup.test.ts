// The rollup (rollup.ts) on folders of its own and a store in memory that keeps store.ts' rules (the cursor compared,
// the answers counted kept with the sums, all at once): every source's exact sums, idempotence, late data, a session
// resumed into another file, a file replaced, a line not ended yet, a line too long to hold, two rollups at once, the
// budget, whole rows set again rather than added.
import { strict as assert } from "node:assert";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { totalOf, type Tokens, type UsageSource } from "./core";
import { deltaKey, type DeltaRow, type WholeRow } from "./parse";
import { rollup, type Places, type RollupStore } from "./rollup";
import type { Cursor } from "./store";
import { claudeLine } from "./testing";

type Row = { source: UsageSource; model: string; day: string; session: string; agent: string; project: string; chief: boolean; tokens: Tokens };

/** store.ts in memory: one commit at a time, the same compare and the same sums. */
class MemStore implements RollupStore {
  rows = new Map<string, Row>();
  cur = new Map<string, Cursor>();
  seen = new Map<string, string>();
  commits = 0;
  moved = 0;
  async cursors(sources: readonly UsageSource[]) {
    return new Map([...this.cur].filter(([, c]) => sources.includes(c.source)).map(([k, c]) => [k, structuredClone(c)]));
  }
  async commitRead(input: Parameters<RollupStore["commitRead"]>[0]): Promise<"kept" | "moved"> {
    await new Promise((r) => setImmediate(r));
    const now = this.cur.get(input.path);
    const e = input.expect;
    if (now ? !e || now.ino !== e.ino || now.readTo !== e.readTo : !!e && e.readTo > 0) {
      this.moved++;
      return "moved";
    }
    const counted = new Set(input.keys.filter((k) => this.seen.has(k)));
    const out = input.build(counted);
    for (const s of out.seen) if (!this.seen.has(s.key)) this.seen.set(s.key, s.day);
    for (const r of out.rows) this.add(r, input.chief);
    this.cur.set(input.path, structuredClone(out.cursor));
    this.commits++;
    return "kept";
  }
  private add(r: DeltaRow, chief: string | null) {
    const k = deltaKey(r);
    const old = this.rows.get(k);
    const isChief = !!chief && r.source === "claude" && r.session === chief;
    if (!old) {
      this.rows.set(k, { source: r.source, model: r.model, day: r.day, session: r.session, agent: r.agent, project: r.project, chief: isChief, tokens: { ...r.tokens } });
      return;
    }
    for (const f of ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "calls"] as const) old.tokens[f] += r.tokens[f];
    old.chief ||= isChief;
    old.project ||= r.project;
  }
  async setWhole(list: readonly WholeRow[], keep: readonly Cursor[]) {
    for (const r of list) this.rows.set(deltaKey(r), { source: r.source, model: r.model, day: r.day, session: r.session, agent: r.agent, project: r.project, chief: false, tokens: { ...r.tokens } });
    for (const c of keep) this.cur.set(c.path, structuredClone(c));
  }
  async pruneSeen(day: string) {
    let n = 0;
    for (const [k, d] of this.seen) {
      if (d >= day) continue;
      this.seen.delete(k);
      n++;
    }
    return n;
  }
  /** the sums of the rows that match, by field */
  sum(f: (r: Row) => boolean = () => true): Tokens {
    const t: Tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, calls: 0 };
    for (const r of this.rows.values()) if (f(r)) for (const k of Object.keys(t) as (keyof Tokens)[]) t[k] += r.tokens[k];
    return t;
  }
  snapshot() {
    return JSON.stringify([...this.rows].sort(([a], [b]) => a.localeCompare(b)));
  }
}

const CHIEF = "aaaaaaaa-1111-2222-3333-444444444444";
const OTHER = "bbbbbbbb-1111-2222-3333-444444444444";
const RESUMED = "cccccccc-1111-2222-3333-444444444444";
const AGENT = "a0123456789abcdef";

let root = "";
let places: Places;
const claudeDir = () => path.join(places.claudeHome, "projects", "-opt-project");
const chiefFile = () => path.join(claudeDir(), `${CHIEF}.jsonl`);
const lines = (...l: string[]) => l.map((x) => `${x}\n`).join("");
const user = (ts: string) => JSON.stringify({ type: "user", sessionId: CHIEF, timestamp: ts, message: { role: "user", content: "a question with usage in it" } });
const codexRecord = (rid: string, ts: string, input: number, cached: number, output: number) =>
  JSON.stringify({ timestamp: ts, type: "token_usage_record", payload: { session_id: "019b0000-0000-7000-8000-000000000001", response_id: rid, model: "gpt-6.2-sol", usage: { input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output } } });
const NOW = new Date("2026-12-20T12:00:00Z");
const run = (store: RollupStore, over: { budgetMs?: number } = {}) => rollup(store, places, { chief: CHIEF, now: NOW, ...over });

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "usage-rollup-"));
  places = {
    claudeHome: path.join(root, "claude"),
    codexHome: path.join(root, "codex"),
    codexBox: path.join(root, "codex-box"),
    museState: path.join(root, "muse"),
    projectsRoot: "/opt/project/projects",
  };
  await fs.mkdir(path.join(claudeDir(), CHIEF, "subagents"), { recursive: true });
  // the chief: two answers on the 19th (the first in two lines, its output growing), one on the 20th
  await fs.writeFile(
    chiefFile(),
    lines(
      user("2026-12-19T09:00:00Z"),
      claudeLine({ id: "msg_c1", sessionId: CHIEF, ts: "2026-12-19T09:00:01Z", input: 3, output: 10, read: 1000, write: 200, write1h: 200 }),
      claudeLine({ id: "msg_c1", sessionId: CHIEF, ts: "2026-12-19T09:00:02Z", input: 3, output: 90, read: 1000, write: 200, write1h: 200 }),
      claudeLine({ id: "msg_c2", sessionId: CHIEF, ts: "2026-12-19T23:59:59Z", input: 5, output: 50, read: 2000 }),
      claudeLine({ id: "msg_c3", sessionId: CHIEF, ts: "2026-12-20T00:00:00Z", input: 7, output: 70, read: 3000, write: 300 }),
    ),
  );
  // its staffer, on Sonnet
  await fs.writeFile(
    path.join(claudeDir(), CHIEF, "subagents", `agent-${AGENT}.jsonl`),
    lines(claudeLine({ id: "msg_a1", model: "claude-sonnet-5-5", sessionId: CHIEF, agentId: AGENT, ts: "2026-12-20T10:00:00Z", input: 100, output: 400, read: 5000, write: 600 })),
  );
  // another terminal's session, in a project
  await fs.writeFile(path.join(claudeDir(), `${OTHER}.jsonl`), lines(claudeLine({ id: "msg_o1", model: "claude-haiku-5-5", sessionId: OTHER, cwd: "/opt/project/projects/armata", ts: "2026-12-18T08:00:00Z", input: 20, output: 2 })));
  // Codex: one rollout, two answers
  const day = path.join(places.codexHome, "sessions", "2026", "12", "15");
  await fs.mkdir(day, { recursive: true });
  await fs.writeFile(
    path.join(day, "rollout-2026-12-15T20-04-40-019b0000-0000-7000-8000-000000000001.jsonl"),
    lines(
      JSON.stringify({ timestamp: "2026-12-15T20:04:40Z", type: "session_meta", payload: { id: "019b0000-0000-7000-8000-000000000001", cwd: "/opt/project/projects/omv-prototype" } }),
      codexRecord("resp_1", "2026-12-15T20:05:00Z", 13_668, 11_392, 152),
      codexRecord("resp_2", "2026-12-15T20:06:00Z", 20_000, 19_000, 48),
    ),
  );
  // codex-box: a run and a check
  for (const [id, kind] of [
    ["armata-20261217T134727Z-cd32154-e38a", "run"],
    ["armata-20261217T123013Z-cd32154-23ae", "check"],
  ]) {
    const dir = path.join(places.codexBox, "jobs", id);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "job.json"), JSON.stringify({ id, project: "armata", kind, started: "2026-12-17T13:47:27Z", ended: "2026-12-17T13:48:22Z", model: null }));
    await fs.writeFile(path.join(dir, "log.jsonl"), lines(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 180_270, cached_input_tokens: 160_506, output_tokens: 1_364 } })));
  }
  // Muse: one day
  await fs.mkdir(path.join(places.museState, "days"), { recursive: true });
  await fs.writeFile(path.join(places.museState, "days", "2026-12-19.json"), JSON.stringify({ first: "2026-12-19T19:45:21Z", last: "2026-12-19T20:58:01Z", calls: 145, tokens_in: 920_100, tokens_out: 174_107, seconds: 889 }));
});

after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("the rollup", () => {
  const store = new MemStore();

  it("counts every source exactly, each answer once, on its UTC day", async () => {
    const r = await run(store);
    assert.deepEqual(
      r.sources.map((s) => [s.source, s.found, s.files, s.error]),
      [
        ["claude", true, 3, null],
        ["codex", true, 1, null],
        ["codex_box", true, 2, null],
        ["muse_pod", true, 1, null],
      ],
    );
    assert.equal(r.pending, 0);
    const chief = store.sum((x) => x.source === "claude" && x.session === CHIEF && !x.agent);
    assert.deepEqual(chief, { input: 15, output: 210, cacheRead: 6000, cacheWrite: 500, cacheWrite1h: 200, calls: 3 });
    assert.deepEqual(
      store.sum((x) => x.session === CHIEF && !x.agent && x.day === "2026-12-19"),
      { input: 8, output: 140, cacheRead: 3000, cacheWrite: 200, cacheWrite1h: 200, calls: 2 },
    );
    assert.deepEqual(store.sum((x) => x.agent === AGENT), { input: 100, output: 400, cacheRead: 5000, cacheWrite: 600, cacheWrite1h: 0, calls: 1 });
    assert.ok([...store.rows.values()].filter((x) => x.session === CHIEF).every((x) => x.chief));
    const other = [...store.rows.values()].find((x) => x.session === OTHER)!;
    assert.deepEqual([other.chief, other.project, other.model, other.day], [false, "armata", "claude-haiku-5-5", "2026-12-18"]);
    assert.deepEqual(store.sum((x) => x.source === "codex"), { input: 2_276 + 1_000, output: 200, cacheRead: 30_392, cacheWrite: 0, cacheWrite1h: 0, calls: 2 });
    assert.equal([...store.rows.values()].find((x) => x.source === "codex")!.project, "omv-prototype");
    assert.deepEqual(store.sum((x) => x.source === "codex_box"), { input: 19_764, output: 1_364, cacheRead: 160_506, cacheWrite: 0, cacheWrite1h: 0, calls: 1 });
    assert.deepEqual(store.sum((x) => x.source === "muse_pod"), { input: 920_100, output: 174_107, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, calls: 145 });
  });

  it("run again, nothing changes and no file is opened", async () => {
    const before = store.snapshot();
    const commits = store.commits;
    const r = await run(store);
    assert.equal(store.snapshot(), before);
    assert.equal(store.commits, commits);
    assert.deepEqual(
      r.sources.map((s) => s.read),
      [0, 0, 0, 0],
    );
  });

  it("late data: the answer still being written adds its growth, a new one its own; a file touched adds nothing", async () => {
    await fs.appendFile(
      chiefFile(),
      lines(
        claudeLine({ id: "msg_c3", sessionId: CHIEF, ts: "2026-12-20T00:00:05Z", input: 7, output: 170, read: 3000, write: 300 }),
        claudeLine({ id: "msg_c4", sessionId: CHIEF, ts: "2026-12-20T11:00:00Z", input: 1, output: 1, read: 10 }),
      ),
    );
    await run(store);
    assert.deepEqual(store.sum((x) => x.session === CHIEF && !x.agent && x.day === "2026-12-20"), { input: 8, output: 171, cacheRead: 3010, cacheWrite: 300, cacheWrite1h: 0, calls: 2 });
    const before = store.snapshot();
    const t = new Date();
    await fs.utimes(chiefFile(), t, t);
    await run(store);
    assert.equal(store.snapshot(), before);
  });

  it("a session resumed into another file: the answers copied there count for the first", async () => {
    const copied = (await fs.readFile(chiefFile(), "utf8")).replaceAll(CHIEF, RESUMED);
    await fs.writeFile(path.join(claudeDir(), `${RESUMED}.jsonl`), copied + lines(claudeLine({ id: "msg_r1", sessionId: RESUMED, ts: "2026-12-20T11:30:00Z", input: 2, output: 20 })));
    const before = totalOf(store.sum());
    await run(store);
    assert.equal(totalOf(store.sum()), before + 22);
    assert.deepEqual(store.sum((x) => x.session === RESUMED), { input: 2, output: 20, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, calls: 1 });
  });

  it("a file replaced by a copy of itself (another inode) counts nothing again", async () => {
    const before = store.snapshot();
    const text = await fs.readFile(chiefFile(), "utf8");
    await fs.rm(chiefFile());
    await fs.writeFile(chiefFile(), text);
    await run(store);
    assert.equal(store.snapshot(), before);
  });

  it("a line not ended yet waits for its end, then counts once", async () => {
    const half = claudeLine({ id: "msg_c5", sessionId: CHIEF, ts: "2026-12-20T11:40:00Z", input: 4, output: 44 });
    await fs.appendFile(chiefFile(), half.slice(0, 60));
    const before = totalOf(store.sum());
    await run(store);
    assert.equal(totalOf(store.sum()), before);
    await fs.appendFile(chiefFile(), `${half.slice(60)}\n`);
    await run(store);
    assert.equal(totalOf(store.sum()), before + 48);
    await run(store);
    assert.equal(totalOf(store.sum()), before + 48);
  });

  it("a line too long to hold is skipped, the answers around it counted", async () => {
    const big = JSON.stringify({ type: "user", timestamp: "2026-12-20T11:50:00Z", message: { content: "x".repeat(9 * 1024 * 1024) } });
    await fs.appendFile(chiefFile(), lines(claudeLine({ id: "msg_c6", sessionId: CHIEF, ts: "2026-12-20T11:49:00Z", output: 6 }), big, claudeLine({ id: "msg_c7", sessionId: CHIEF, ts: "2026-12-20T11:51:00Z", output: 7 })));
    const before = store.sum().output;
    await run(store);
    assert.equal(store.sum().output, before + 13);
  });

  it("whole rows are set again, never added: a Muse day that grew, a job read again", async () => {
    await fs.writeFile(path.join(places.museState, "days", "2026-12-19.json"), JSON.stringify({ calls: 150, tokens_in: 1_000_000, tokens_out: 200_000 }));
    const job = path.join(places.codexBox, "jobs", "armata-20261217T134727Z-cd32154-e38a", "log.jsonl");
    await fs.appendFile(job, lines(JSON.stringify({ type: "item.completed" })));
    await run(store);
    assert.deepEqual(store.sum((x) => x.source === "muse_pod"), { input: 1_000_000, output: 200_000, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, calls: 150 });
    assert.deepEqual(store.sum((x) => x.source === "codex_box"), { input: 19_764, output: 1_364, cacheRead: 160_506, cacheWrite: 0, cacheWrite1h: 0, calls: 1 });
  });
});

describe("two at once, and the budget", () => {
  it("two rollups at once count what one would", async () => {
    const one = new MemStore();
    await run(one);
    const two = new MemStore();
    await Promise.all([run(two), run(two)]);
    // (the second's reads of a file the first moved on are refused and read again next time)
    await run(two);
    assert.equal(two.snapshot(), one.snapshot());
  });

  it("past the budget the files left wait for the next rollup, and nothing is lost", async () => {
    const one = new MemStore();
    await run(one);
    const late = new MemStore();
    const r = await run(late, { budgetMs: -1 });
    assert.equal(r.pending, 5);
    await run(late);
    assert.equal(late.snapshot(), one.snapshot());
  });

  it("a source not on this server is said, not an error", async () => {
    const r = await rollup(new MemStore(), { ...places, codexHome: path.join(root, "none"), museState: path.join(root, "none") }, { chief: null, now: NOW });
    assert.deepEqual(
      r.sources.map((s) => [s.source, s.found, s.error]),
      [
        ["claude", true, null],
        ["codex", false, null],
        ["codex_box", true, null],
        ["muse_pod", false, null],
      ],
    );
  });
});
