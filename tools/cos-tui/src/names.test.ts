// What an agent is called, and that finished means finished.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Agent, Turn } from "./model.ts";
import { GONE_QUIET_MS, nameAgents, sameBrief, settleAgents, shortName } from "./names.ts";
import { tieNotes } from "./sources/live.ts";

const NOW = Date.parse("2026-12-17T21:00:00Z");
const H = 3600_000;

const agent = (id: string, over: Partial<Agent> = {}): Agent => ({
  id,
  title: `Brief of ${id}`,
  name: `Brief of ${id}`,
  family: "opus",
  role: "worker",
  state: "running",
  startedAt: NOW - H,
  lastAt: NOW - 60_000,
  durationMs: H,
  doing: "Read · a file",
  parent: null,
  toolCalls: 3,
  context: 100,
  ...over,
});

const note = (id: string, at: number, kind: "handback" | "task", title: string, body: string | null, status?: "done" | "failed" | "stopped"): Turn => ({
  id,
  role: "note",
  at,
  rev: 1,
  parts: [],
  note: { kind, title, body, agent: null, ...(status ? { status } : {}) },
});

describe("an agent's name", () => {
  it("is the description the chief of staff gave it, matched by its brief's first line", () => {
    const [a] = nameAgents([agent("a", { title: "Two improvements to sp, the Spiridus console: clearer focus whe…" })], [{ description: "sp: clearer focus, nicer box stats", brief: "Two improvements to sp, the Spiridus console: clearer focus when tabbing", at: 0 }]);
    assert.equal(a.name, "sp: clearer focus, nicer box stats");
  });

  it("else one learnt in an earlier run, else a few words made from its brief", () => {
    const known = new Map([["two improvements to sp, the spiridus console", "sp: from before"]]);
    assert.equal(nameAgents([agent("a", { title: "Two improvements to sp, the Spiridus console" })], [], known)[0].name, "sp: from before");
    assert.equal(nameAgents([agent("b", { title: "Fix the genie-stats daemon's blind spot. It misses…" })], [])[0].name, "Fix the genie-stats daemon's blind spot");
  });

  it("drops the way an advisor was addressed, brackets, and keeps to a few words", () => {
    assert.equal(shortName("You are the advisor on a design question: which colours for the console"), "Design question: which colours for the console");
    assert.equal(shortName("You are advising the chief of staff on the box stats (sp)."), "Box stats");
    assert.equal(shortName("Give sp, the Spiridush terminal app (tools/sp), a wisp and the viewer's time zone everywhere it shows a time"), "Give sp, the Spiridush terminal app");
    assert.ok(shortName("Build step 3 of requests to a server by email the settings page with the inbox and the rules and more").length <= 47);
    assert.equal(shortName("short"), "Short");
    assert.equal(shortName("Goal: we are evaluating two vision models on payroll scans"), "We are evaluating two vision models on…");
    assert.equal(shortName("Build, in the app at /opt/project/projects/armata, a replay viewer"), "Build, in the app at armata, a replay viewer");
  });

  it("matches a cut title to its brief, not to another's", () => {
    assert.ok(sameBrief("Two improvements to sp, the Spiri…", "Two improvements to sp, the Spiridus console"));
    assert.ok(!sameBrief("Two improvements to sp", "Three improvements to sp"));
    assert.ok(!sameBrief("short", "short"), "too short to tell");
  });
});

describe("finished means finished", () => {
  it("an agent whose last step was its hand-back is done, whatever the admin says", () => {
    const [a] = settleAgents([agent("adv", { role: "advisor", state: "quiet", doing: "Handed back its report", lastAt: NOW - 26 * H - 50 * 60_000, startedAt: NOW - 27 * H })], [], NOW);
    assert.equal(a.state, "done");
  });

  it("an agent the conversation shows handing back is done, its report's first line what it did", () => {
    const agents = nameAgents([agent("a", { title: "Two improvements to sp, the Spiridus console" })], [{ description: "sp: focus", brief: "Two improvements to sp, the Spiridus console", at: 0 }]);
    const turns = tieNotes([note("n1", NOW - 5 * 60_000, "handback", "sp: focus", "## Both done\nmore")], agents);
    assert.equal(turns[0].note!.agent, "a");
    const [a] = settleAgents(agents, turns, NOW);
    assert.equal(a.state, "done");
    assert.equal(a.doing, "Both done");
    assert.equal(a.lastAt, NOW - 5 * 60_000);
  });

  it("a task's failed end makes it failed; a hand-back from before it started doesn't count", () => {
    const agents = [agent("a", { name: "Find the freeze" })];
    assert.equal(settleAgents(agents, [note("n", NOW - 60_000, "task", "Find the freeze", null, "failed")].map((t) => ({ ...t, note: { ...t.note!, agent: "a" } })), NOW)[0].state, "failed");
    assert.equal(settleAgents(agents, [{ ...note("n", NOW - 2 * H, "handback", "Find the freeze", null), note: { kind: "handback", title: "Find the freeze", body: null, agent: "a" } }], NOW)[0].state, "running");
  });

  it("an agent silent for hours mid-task isn't at work any more", () => {
    const [a] = settleAgents([agent("a", { state: "quiet", doing: "Bash · npm test", lastAt: NOW - GONE_QUIET_MS - 60_000 })], [], NOW);
    assert.equal(a.state, "stopped");
    const [b] = settleAgents([agent("b", { state: "quiet", lastAt: NOW - 10 * 60_000 })], [], NOW);
    assert.equal(b.state, "quiet", "ten minutes quiet is still at work");
  });
});
