// The refresher (doing-run.ts) on a store in memory, with a stand-in Muse that logs what it is asked and a fake
// clock: nothing asked without an admin looking; only threads of allowed projects asked, never another's or one
// without a project; the material changing asks again, 3 minutes on; a bad answer is thrown away; a secret is never
// sent; the caps; and what the page reads (Muse's line, or the latest staff line), never a call.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import type { DoingOutcome, MuseAccess } from "./doing-core";
import type { MuseAnswer } from "./doing-muse";
import { DoingRefresher, type DoingRunStore, type DoingThread } from "./doing-run";
import type { StoredDoing } from "./doing-store";
import type { TeamSource, ThreadWorkerIn } from "./team-core";

const T0 = Date.parse("2026-12-20T18:00:00Z");

function world(o: { threads?: DoingThread[]; workers?: ThreadWorkerIn[]; access?: MuseAccess; answers?: (prompt: string) => MuseAnswer; daily?: number; on?: boolean } = {}) {
  let now = T0;
  const threads: DoingThread[] = o.threads ?? [
    { id: 1, title: "Robotic arm in 3D, driven by the swarm", summary: "Stage 3 of the training.", project: "robotic-arm" },
    { id: 2, title: "Armata's new map editor", summary: "Building the editor.", project: "armata" },
    { id: 3, title: "A quick look at the logs", summary: null, project: null },
  ];
  const workers: ThreadWorkerIn[] = o.workers ?? [
    { threadId: 1, threadTitle: "", name: "Trainer", state: "running", note: "seed 2 of 4", agentId: "ag1", startedAt: new Date(T0 - 600_000), updatedAt: new Date(T0 - 300_000) },
    { threadId: 2, threadTitle: "", name: "Builder", state: "running", note: "drawing the tiles", agentId: null, startedAt: new Date(T0 - 900_000), updatedAt: new Date(T0 - 120_000) },
  ];
  const team: TeamSource = { known: true, terminal: "chief", agents: [{ id: "ag1", title: "Train", role: "worker", family: "opus", state: "running", startedAt: new Date(T0 - 600_000).toISOString(), lastAt: new Date(T0 - 60_000).toISOString(), doing: "Running the stage 3 trainer on seed 2" }] };
  const rows = new Map<number, StoredDoing>();
  let today = 0;
  const asked: { prompt: string; job: string }[] = [];
  const iso = () => new Date(now).toISOString();
  const store: DoingRunStore = {
    working: async () => threads,
    rows: async (ids) => new Map([...rows].filter(([id]) => ids.includes(id))),
    noteSeen: async (id, hash) => {
      const r = rows.get(id);
      if (r) r.seenHash = hash;
    },
    staff: async () => workers,
    chiefLatest: async (id) => (id === 1 ? ["Started stage 3."] : []),
    claim: async (id, hash) => {
      const r = rows.get(id);
      if (r && now - Date.parse(r.triedAt) < 170_000) return false;
      rows.set(id, { threadId: id, hash, seenHash: hash, line: r?.line ?? null, lineHash: r?.lineHash ?? null, madeAt: r?.madeAt ?? null, triedAt: iso(), outcome: "asking", why: null });
      return true;
    },
    reserve: async (daily) => (today < daily ? ++today : null),
    today: async () => today,
    record: async (id, r) => {
      const row = rows.get(id)!;
      row.outcome = r.outcome as DoingOutcome;
      row.why = r.why ?? null;
      if (r.outcome === "ok") Object.assign(row, { line: r.line, lineHash: row.hash, madeAt: iso() });
    },
  };
  const refresher = new DoingRefresher({
    store,
    team: async () => team,
    access: async () => (o.access === undefined ? { projects: ["robotic-arm", "genie-local"], ready: true } : o.access),
    ask: async (prompt, job) => {
      asked.push({ prompt, job });
      return o.answers ? o.answers(prompt) : { ok: true, text: "Training stage 3 on seed 2\n", tokensIn: 500, tokensOut: 40 };
    },
    secret: (text) => /ghp_[A-Za-z0-9]{20,}/.test(text),
    on: o.on ?? true,
    daily: o.daily ?? 300,
    now: () => now,
  });
  return { refresher, rows, asked, threads, workers, advance: (ms: number) => (now += ms), now: () => now };
}

const working = (ids: number[], w: ReturnType<typeof world>) => w.threads.filter((t) => ids.includes(t.id)).map((t) => ({ id: t.id, view: "working", project: t.project }));

describe("the working threads' refresher", () => {
  it("asks nothing until an admin reads the page, nor 10 minutes after the last read", async () => {
    const w = world();
    assert.equal((await w.refresher.tick()).why, "no admin has the page open");
    assert.equal(w.refresher.viewed(), true);
    assert.equal(w.refresher.viewed(), false);
    w.advance(10 * 60_000 + 1);
    assert.equal((await w.refresher.tick()).why, "no admin has the page open");
    assert.equal(w.asked.length, 0);
  });

  it("asks only about the threads of allowed projects: never another project's, never one without a project", async () => {
    const w = world();
    w.refresher.viewed();
    const r = await w.refresher.tick();
    assert.deepEqual(r.asked, [1]);
    assert.equal(w.asked.length, 1);
    assert.match(w.asked[0].prompt, /Title: Robotic arm in 3D/);
    assert.match(w.asked[0].prompt, /doing now: Running the stage 3 trainer on seed 2/);
    assert.ok(!w.asked.some((a) => /Armata|map editor|drawing the tiles|quick look/.test(a.prompt)));
    assert.equal(w.asked[0].job, "chief-doing-20261220");
    assert.deepEqual([w.rows.get(1)?.line, w.rows.get(1)?.outcome], ["Training stage 3 on seed 2", "ok"]);
    assert.equal(w.rows.has(2) || w.rows.has(3), false);
  });

  it("asks again only once the material changed, 3 minutes on", async () => {
    const w = world();
    w.refresher.viewed();
    await w.refresher.tick();
    w.advance(30_000);
    w.refresher.viewed();
    assert.deepEqual((await w.refresher.tick()).asked, []);
    w.workers[0].note = "seed 3 of 4";
    w.advance(60_000);
    w.refresher.viewed();
    assert.deepEqual((await w.refresher.tick()).asked, []);
    assert.equal(w.rows.get(1)?.seenHash !== w.rows.get(1)?.lineHash, true);
    w.advance(90_000);
    w.refresher.viewed();
    assert.deepEqual((await w.refresher.tick()).asked, [1]);
    assert.match(w.asked[1].prompt, /seed 3 of 4/);
  });

  it("throws a bad answer away, keeping the line it had, and says why", async () => {
    let answer = "Training stage 3 on seed 2";
    const w = world({ answers: () => ({ ok: true, text: answer, tokensIn: 1, tokensOut: 1 }) });
    w.refresher.viewed();
    await w.refresher.tick();
    answer = "**Here** is the line:\n- training";
    w.workers[0].note = "seed 3";
    w.advance(200_000);
    w.refresher.viewed();
    await w.refresher.tick();
    assert.deepEqual([w.rows.get(1)?.outcome, w.rows.get(1)?.why, w.rows.get(1)?.line], ["invalid", "lines", "Training stage 3 on seed 2"]);
  });

  it("never sends a thread whose text holds a secret's shape", async () => {
    const w = world({ threads: [{ id: 1, title: "Rotate the key", summary: `old one: ${"gh"}p_${"A1b2".repeat(6)}`, project: "robotic-arm" }] });
    w.refresher.viewed();
    await w.refresher.tick();
    assert.equal(w.asked.length, 0);
    assert.equal(w.rows.get(1)?.outcome, "refused");
  });

  it("says Muse's failures and stops at the day's cap", async () => {
    const w = world({ answers: () => ({ ok: false, outcome: "refused", why: "the gate refused the thread's text, nothing was sent (exit 65)", tokensIn: null, tokensOut: null }) });
    w.refresher.viewed();
    await w.refresher.tick();
    assert.equal(w.rows.get(1)?.outcome, "refused");
    const capped = world({ daily: 0 });
    capped.refresher.viewed();
    assert.deepEqual((await capped.refresher.tick()).asked, []);
    assert.equal(capped.asked.length, 0);
  });

  it("asks nothing at all while off, or while muse isn't set up", async () => {
    const off = world({ on: false });
    off.refresher.viewed();
    assert.equal((await off.refresher.tick()).why, "off");
    const notReady = world({ access: { projects: ["robotic-arm"], ready: false } });
    notReady.refresher.viewed();
    await notReady.refresher.tick();
    assert.equal(notReady.asked.length, 0);
  });

  it("gives the page Muse's line, else the latest staff line, never calling", async () => {
    const w = world();
    // (before any tick: the staff lines; the agent's own line is newer than the chief's note)
    const before = await w.refresher.views(working([1, 2, 3], w));
    assert.deepEqual([before.get(1)?.source, before.get(1)?.text], ["agent", "Running the stage 3 trainer on seed 2"]);
    assert.deepEqual([before.get(2)?.source, before.get(2)?.text, before.get(2)?.who], ["staff", "drawing the tiles", "Builder"]);
    assert.equal(before.has(3), false);
    w.refresher.viewed();
    await w.refresher.tick();
    const views = await w.refresher.views([...working([1, 2, 3], w), { id: 9, view: "done", project: "robotic-arm" }]);
    assert.deepEqual([views.get(1)?.source, views.get(1)?.text, views.get(1)?.current], ["muse", "Training stage 3 on seed 2", true]);
    assert.equal(views.get(2)?.why, "Muse isn't allowed to see this project");
    assert.equal(views.has(9), false);
    assert.equal(w.asked.length, 1);
  });
});
