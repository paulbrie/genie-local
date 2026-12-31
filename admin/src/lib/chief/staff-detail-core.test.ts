import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { agentPath, detailPollMs, parsePendingStaff, noTranscriptWords, parseStaffParam, staffAgentId, staffHref, staffOfAgent, teamPath } from "./staff-detail-core";
import type { TeamMember } from "./team-core";

const m = (o: Partial<TeamMember>): TeamMember => ({ key: "a:x", kind: "worker", name: "x", note: null, doing: null, brief: null, state: "running", active: true, since: null, endedAt: null, model: null, thread: null, source: "agent", joined: null, ...o });

describe("staff details", () => {
  it("the name from the address: any text up to 120 characters, no control characters", () => {
    assert.equal(parseStaffParam("battles-1"), "battles-1");
    assert.equal(parseStaffParam("codex: review"), "codex: review");
    assert.equal(parseStaffParam(null), null);
    assert.equal(parseStaffParam("  "), null);
    assert.equal(parseStaffParam("a\nb"), null);
    assert.equal(parseStaffParam("x".repeat(121)), null);
  });

  it("its address keeps the thread and the name, encoded", () => {
    assert.equal(staffHref(45, "codex: review"), "/chief?thread=45&staff=codex%3A%20review");
  });

  it("a staffer recorded with --agent is that agent; one joined by the start rule is its agent; one with neither is none", () => {
    assert.equal(staffAgentId("chief", { agentId: "ag1" }, null), "ag1");
    assert.equal(staffAgentId("chief", { agentId: null }, m({ agentId: "ag2" })), "ag2");
    assert.equal(staffAgentId("chief", { agentId: "ag1" }, m({ agentId: "ag2" })), "ag1");
    assert.equal(staffAgentId("chief", { agentId: null, model: "Codex" } as never, null), null);
    assert.equal(staffAgentId(null, { agentId: "ag1" }, null), null);
  });

  it("an agent's thread: the member that is that agent and has one; an agent no thread records is none", () => {
    const members = [m({ agentId: "ag1" }), m({ agentId: "ag2", name: "review", thread: { id: 45, title: "T" }, source: "both" })];
    assert.deepEqual(staffOfAgent(members, "ag2"), { thread: 45, name: "review" });
    assert.equal(staffOfAgent(members, "ag1"), null);
    assert.equal(staffOfAgent(members, "nope"), null);
    assert.equal(staffOfAgent(null, "ag2"), null);
  });

  it("the paths and the pace", () => {
    assert.equal(teamPath("my chief"), "/api/claude/team?terminal=my%20chief&strict=1");
    assert.equal(agentPath("s1", "a/b"), "/api/claude/team?session=s1&agent=a%2Fb&story=1");
    assert.equal(detailPollMs(true), 5000);
    assert.equal(detailPollMs(false), 15000);
  });

  it("the staffer the sidebar left for the page: fresh, a real thread and name, else none", () => {
    const raw = JSON.stringify({ thread: 45, name: "review", at: 1_000_000 });
    assert.deepEqual(parsePendingStaff(raw, 1_005_000), { thread: 45, name: "review" });
    assert.equal(parsePendingStaff(raw, 1_100_000), null);
    assert.equal(parsePendingStaff(JSON.stringify({ thread: "45", name: "review", at: 1 }), 2), null);
    assert.equal(parsePendingStaff(JSON.stringify({ thread: 45, name: "a\nb", at: 1 }), 2), null);
    assert.equal(parsePendingStaff("not json", 2), null);
    assert.equal(parsePendingStaff(null, 2), null);
  });

  it("what it says of one with no transcript", () => {
    assert.match(noTranscriptWords("Codex", true), /recorded as Codex, not as an agent/);
    assert.match(noTranscriptWords(null, true), /recorded without an agent/);
    assert.match(noTranscriptWords(null, false), /no Chief of Staff terminal/);
  });
});
