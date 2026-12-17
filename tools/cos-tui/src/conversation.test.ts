// The conversation out of a transcript: in the order things happened, each once, the machine's messages as notes.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { agentCallsOf, type TranscriptMessage, turnsOf } from "./conversation.ts";
import { handback, taskNotification } from "./sources/fixture.ts";

const at = (min: number) => new Date(Date.parse("2026-12-17T18:00:00Z") + min * 60_000).toISOString();
const user = (uuid: string, min: number, text: string): TranscriptMessage => ({ uuid, role: "user", timestamp: at(min), blocks: [{ kind: "text", text }] });
const cos = (uuid: string, min: number, text: string): TranscriptMessage => ({ uuid, role: "assistant", timestamp: at(min), blocks: [{ kind: "text", text }] });
const call = (uuid: string, min: number, input: object): TranscriptMessage => ({ uuid, role: "assistant", timestamp: at(min), blocks: [{ kind: "tool_use", name: "Agent", text: JSON.stringify(input) }] });

describe("the conversation's order", () => {
  it("puts messages typed while it worked at their own time, not after later words", () => {
    // the transcript writes the queued messages after what the chief of staff said later
    const turns = turnsOf([user("u1", 0, "first"), cos("a1", 1, "working on it"), cos("a2", 50, "done, much later"), user("u2", 28, "typed at 18:28"), user("u3", 30, "typed at 18:30")]);
    assert.deepEqual(
      turns.map((t) => `${t.role}:${t.parts[0]?.kind === "text" ? t.parts[0].text : ""}`),
      ["owner:first", "cos:working on it", "owner:typed at 18:28", "owner:typed at 18:30", "cos:done, much later"],
    );
    for (let i = 1; i < turns.length; i++) assert.ok(turns[i].at >= turns[i - 1].at, "in time order");
  });

  it("shows each message once: the same id twice, or the same words at the same moment (a compaction's copy)", () => {
    const turns = turnsOf([user("u1", 0, "hello"), cos("a1", 1, "hi"), user("u1", 0, "hello"), { ...user("u9", 0, "hello"), uuid: null }, cos("a1", 1, "hi")]);
    assert.equal(turns.filter((t) => t.role === "owner").length, 1);
    assert.equal(turns.filter((t) => t.role === "cos").length, 1);
  });

  it("keeps the same words said twice minutes apart: two messages", () => {
    const turns = turnsOf([user("u1", 0, "yes"), cos("a1", 1, "sure?"), user("u2", 5, "yes")]);
    assert.equal(turns.filter((t) => t.role === "owner").length, 2);
  });

  it("a message without a time takes the one before it, and stays in its place", () => {
    const turns = turnsOf([user("u1", 0, "one"), { ...cos("a1", 0, "two"), timestamp: null }, user("u2", 2, "three")]);
    assert.deepEqual(
      turns.map((t) => t.role),
      ["owner", "cos", "owner"],
    );
  });
});

describe("the machine's messages in the conversation", () => {
  it("a hand-back is a note with the agent's name and its report, never the owner's", () => {
    const turns = turnsOf([user("u1", 0, "go"), cos("a1", 1, "started it"), user("u2", 30, handback("sp: clearer focus", "## Done\n- both", "agent:a1")), cos("a2", 31, "reading it")]);
    assert.deepEqual(
      turns.map((t) => t.role),
      ["owner", "cos", "note", "cos"],
    );
    const note = turns[2].note!;
    assert.equal(note.kind, "handback");
    assert.equal(note.title, "sp: clearer focus");
    assert.equal(note.body, "## Done\n- both");
    for (const t of turns.filter((x) => x.role === "owner")) assert.doesNotMatch(JSON.stringify(t.parts), /agent-message|laundering|Subagent/);
  });

  it("a task's end is a note with how it ended; an image's size note and reminders are nothing", () => {
    const turns = turnsOf([
      user("u1", 0, taskNotification({ id: "b1", status: "failed", summary: 'Background command "npm test" failed (exit code 1)' })),
      user("u2", 1, "[Image: original 2662x1946, displayed at 2260x1652. Multiply coordinates by 1.18 to map to original image.]"),
      user("u3", 2, "<system-reminder>a note</system-reminder>"),
    ]);
    assert.equal(turns.length, 1);
    assert.deepEqual(turns[0].note, { kind: "task", title: "npm test", body: null, status: "failed", agent: null });
  });

  it("a note closes the chief of staff's turn: its words after it are a new one", () => {
    const turns = turnsOf([cos("a1", 0, "before"), user("u1", 1, "<command-name>/model</command-name><command-args>opus</command-args>"), cos("a2", 2, "after")]);
    assert.deepEqual(
      turns.map((t) => t.role),
      ["cos", "note", "cos"],
    );
  });
});

describe("the descriptions the chief of staff gave its agents", () => {
  it("reads each Agent call's description and its brief's first line", () => {
    const calls = agentCallsOf([
      call("a1", 0, { description: "sp: clearer focus, nicer box stats", prompt: "\nTwo improvements to sp, the Spiridus console: clearer focus\nmore", subagent_type: "general-purpose" }),
      call("a2", 1, { description: "", prompt: "no description" }),
      { uuid: "x", role: "assistant", timestamp: at(2), blocks: [{ kind: "tool_use", name: "Agent", text: "{not json" }] },
    ]);
    assert.deepEqual(calls, [{ description: "sp: clearer focus, nicer box stats", brief: "Two improvements to sp, the Spiridus console: clearer focus", at: Date.parse(at(0)) }]);
  });
});
