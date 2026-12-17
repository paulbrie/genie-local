// The live source on the fixture admin (made-up answers in the admin's shapes): the conversation in order with the
// machine's messages as notes, the agents named and settled, and read-only sending nothing.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Snapshot } from "../model.ts";
import { createFixtureAdmin, type Scenario } from "./fixture.ts";
import { createLiveSource } from "./live.ts";

const NOW = Date.parse("2026-12-17T21:06:00Z");
const box = () => ({ memTotal: 1, memAvailable: 1, cpu: [], cpuMinutes: [], cores: 1, load: 0, disk: null, known: true });

/** The source's snapshot once its first reads are in. */
async function settled(scenario: Scenario, extra: Partial<Parameters<typeof createLiveSource>[0]> = {}) {
  const admin = createFixtureAdmin({ scenario, now: () => NOW });
  const source = createLiveSource({ admin, now: () => NOW, boxSampler: box, readOnly: true, ...extra });
  let snap: Snapshot = source.snapshot();
  source.start(() => (snap = source.snapshot()));
  for (let i = 0; i < 300 && (!snap.turns.length || !snap.agents.length) && scenario !== "lost"; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 30));
  snap = source.snapshot();
  source.stop();
  return { snap, admin, source };
}

describe("live, on the fixture admin", () => {
  it("never shows the machine's messages as the owner's", async () => {
    const { snap } = await settled("working");
    const owner = snap.turns.filter((t) => t.role === "owner");
    assert.ok(owner.length >= 3);
    for (const t of owner) {
      const words = JSON.stringify(t.parts);
      assert.doesNotMatch(words, /agent-message|Subagent hand-back|permission laundering|task-notification|cross-session|\[Image: original|system-reminder|local-command|command-name|bash-input|being continued from a previous conversation/, words);
    }
    const notes = snap.turns.filter((t) => t.role === "note").map((t) => t.note!.kind);
    for (const k of ["handback", "task", "peer", "compact", "command"]) assert.ok(notes.includes(k as never), `a ${k} note`);
  });

  it("shows the conversation in time order, each message once", async () => {
    const { snap } = await settled("working");
    for (let i = 1; i < snap.turns.length; i++) assert.ok(snap.turns[i].at >= snap.turns[i - 1].at, `turn ${i} in order`);
    const ids = snap.turns.map((t) => t.id);
    assert.equal(new Set(ids).size, ids.length);
  });

  it("names the agents by the chief of staff's descriptions, and an agent that handed back is done", async () => {
    let learnt: Map<string, string> | null = null;
    const { snap } = await settled("working", { onNames: (m) => (learnt = m) });
    const sp = snap.agents.find((a) => a.title.startsWith("Two improvements to sp"));
    assert.equal(sp?.name, "sp: clearer focus, nicer box stats");
    const advisor = snap.agents.find((a) => a.role === "advisor")!;
    assert.equal(advisor.state, "done", "handed back 26 hours ago: finished, not quiet");
    assert.ok(!snap.agents.some((a) => (a.state === "running" || a.state === "quiet") && a.lastAt !== null && NOW - a.lastAt > 3 * 3600_000));
    assert.ok(learnt && (learnt as Map<string, string>).size > 0, "the names are kept for next time");
  });

  it("read-only: send refuses, and nothing is posted", async () => {
    const { admin, source } = await settled("idle");
    const r = await source.send("hello");
    assert.equal(r.ok, false);
    assert.equal(admin.posts, 0);
  });

  it("a message sent from here goes in its place by time, not after everything", async () => {
    let t = NOW - 50 * 60_000;
    const fixture = createFixtureAdmin({ scenario: "idle", now: () => NOW });
    const posted: unknown[] = [];
    // the fixture's answers, with a post that only records (nothing leaves this test)
    const admin = { ...fixture, post: async <T,>(_p: string, body: unknown) => (posted.push(body), { ok: true, status: "claude-working" } as T) };
    const source = createLiveSource({ admin, now: () => t, boxSampler: box });
    source.start(() => {});
    for (let i = 0; i < 300 && !source.snapshot().turns.length; i++) await new Promise((r) => setTimeout(r, 10));
    const r = await source.send("typed while it worked");
    assert.equal(r.ok, true);
    t = NOW;
    const turns = source.snapshot().turns;
    source.stop();
    const i = turns.findIndex((x) => x.parts[0]?.kind === "text" && x.parts[0].text === "typed while it worked");
    assert.ok(i >= 0 && i < turns.length - 1, "not last: later words come after it");
    assert.ok(turns[i + 1].at >= turns[i].at && turns[i - 1].at <= turns[i].at);
    assert.equal(posted.length, 2, "the words, then Enter");
  });

  it("a lost chief of staff: no terminal", async () => {
    const { snap } = await settled("lost");
    assert.equal(snap.cos.status, "missing");
  });
});
