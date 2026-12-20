import assert from "node:assert/strict";
import { test } from "node:test";

import { agentTarget, memberOf, parseSeen, seenKeyOf, standsOpen, standsUpdated, withSeen } from "./stands-core";
import type { TeamMember } from "./team-core";

const m = (o: Partial<TeamMember>): TeamMember => ({ key: "k", kind: "worker", name: "n", note: null, doing: null, brief: null, state: "running", active: true, since: null, endedAt: null, model: null, thread: null, source: "agent", joined: null, ...o });

test("open unless folded", () => {
  assert.equal(standsOpen(null), true);
  assert.equal(standsOpen("1"), true);
  assert.equal(standsOpen("0"), false);
});

test("the updated dot needs a fold, a change and a first look", () => {
  assert.equal(standsUpdated(true, "b", "a"), true);
  assert.equal(standsUpdated(true, "a", "a"), false);
  assert.equal(standsUpdated(false, "b", "a"), false);
  assert.equal(standsUpdated(true, "b", undefined), false);
  assert.equal(standsUpdated(true, null, "a"), false);
});

test("the seen map survives bad storage and stays small", () => {
  assert.deepEqual(parseSeen(null), {});
  assert.deepEqual(parseSeen("nope"), {});
  assert.deepEqual(parseSeen("[1]"), {});
  assert.deepEqual(parseSeen('{"1":"a","2":3}'), { "1": "a" });
  let s: Record<string, string> = {};
  for (let i = 0; i < 60; i++) s = withSeen(s, i, "t");
  assert.equal(Object.keys(s).length, 50);
  assert.equal(s[seenKeyOf(59)], "t");
  assert.equal(s[seenKeyOf(5)], undefined);
  assert.deepEqual(Object.keys(withSeen({ t1: "a", t2: "b" }, 1, "c")), ["t2", "t1"]);
});

test("a staff line links to its agent only with an agent and the chief's terminal", () => {
  assert.deepEqual(agentTarget("chief", "ag1", null), { terminal: "chief", agent: "ag1" });
  assert.deepEqual(agentTarget("chief", null, m({ agentId: "ag2" })), { terminal: "chief", agent: "ag2" });
  assert.deepEqual(agentTarget("chief", "ag1", m({ agentId: "ag2" })), { terminal: "chief", agent: "ag1" });
  assert.equal(agentTarget("chief", null, m({ agentId: null })), null);
  assert.equal(agentTarget("chief", null, null), null);
  assert.equal(agentTarget(null, "ag1", null), null);
});

test("a staffer's team row is the one of its thread and name", () => {
  const rows = [m({ name: "a", thread: { id: 1, title: "x" } }), m({ name: "a", thread: { id: 2, title: "y" }, agentId: "z" })];
  assert.equal(memberOf(rows, 2, "a")?.agentId, "z");
  assert.equal(memberOf(rows, 3, "a"), null);
  assert.equal(memberOf(undefined, 1, "a"), null);
});
