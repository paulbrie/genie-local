import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  dayLabel,
  foldedText,
  isLong,
  matchParts,
  mergeMessages,
  PAGE_LIMITS,
  permissionsOf,
  pollFrom,
  settled,
  stepsOf,
  summaryOf,
  withDays,
  type AgentRow,
  type MessageView,
} from "./threads-view";

const msg = (id: number, over: Partial<MessageView> = {}): MessageView => ({
  id,
  keyId: 1,
  author: "peer",
  text: `message ${id}`,
  at: new Date(2026, 11, 18, 10, id).toISOString(),
  toldAt: null,
  readAt: null,
  answeredBy: null,
  chars: 9,
  bytes: 9,
  idempotencyKey: null,
  ...over,
});

const agent = (over: Partial<AgentRow> = {}): AgentRow => ({
  id: 1,
  name: "codex",
  note: null,
  state: "live",
  scopes: [],
  createdAt: "2026-12-01T00:00:00.000Z",
  expiresAt: null,
  revokedAt: null,
  lastUsedAt: null,
  messages: 0,
  fromPeer: 0,
  fromChief: 0,
  unanswered: 0,
  notTold: 0,
  unread: 0,
  lastAt: null,
  lastAuthor: null,
  lastPreview: null,
  waiting: null,
  nudgedAt: null,
  ...over,
});

describe("the page's words for a thread", () => {
  it("folds a message past 700 characters or 14 lines, and shows its start", () => {
    assert.equal(isLong("a".repeat(700)), false);
    assert.equal(isLong("a".repeat(701)), true);
    assert.equal(isLong(Array(14).fill("x").join("\n")), false);
    assert.equal(isLong(Array(15).fill("x").join("\n")), true);
    const words = Array(200).fill("word").join(" ");
    const folded = foldedText(words);
    assert.ok(folded.endsWith("…") && folded.length <= PAGE_LIMITS.foldChars + 1);
    assert.ok(!/wor…$/.test(folded), "cut at a word");
    assert.equal(foldedText(Array(20).fill("line").join("\n")), `${Array(14).fill("line").join("\n")}…`);
  });

  it("puts a day's separator before its first message: Today, Yesterday, else the date", () => {
    const now = new Date(2026, 11, 18, 15, 0);
    assert.equal(dayLabel(new Date(2026, 11, 18, 0, 1), now), "Today");
    assert.equal(dayLabel(new Date(2026, 11, 17, 23, 59), now), "Yesterday");
    assert.match(dayLabel(new Date(2026, 11, 15, 9), now), /^Tue,? 15 Dec$/);
    assert.match(dayLabel(new Date(2025, 11, 15, 9), now), /2025/);
    const rows = withDays([msg(1, { at: new Date(2026, 11, 17, 9).toISOString() }), msg(2, { at: new Date(2026, 11, 18, 9).toISOString() }), msg(3, { at: new Date(2026, 11, 18, 10).toISOString() })], now);
    assert.deepEqual(
      rows.map((r) => (r.kind === "day" ? r.label : r.m.id)),
      ["Yesterday", 1, "Today", 2, 3],
    );
  });

  it("says a peer's message's way: received, told, read, answered, or what it waits for and why", () => {
    const now = new Date(2026, 11, 18, 15, 0);
    const words = (m: MessageView, a = agent()) => stepsOf(m, a, now).map((s) => s.words);
    assert.deepEqual(words(msg(1)), ["received 10:01", "not told yet", "not read yet", "no answer yet"]);
    assert.deepEqual(words(msg(1), agent({ waiting: "no Chief of Staff terminal" })).slice(1, 2), ["not told yet: no Chief of Staff terminal"]);
    assert.deepEqual(words(msg(1), agent({ state: "paused" })).slice(1, 2), ["not told to the chief: the key is paused"]);
    assert.deepEqual(words(msg(1), agent({ state: "revoked" })).slice(-1), ["no answer (the key is revoked)"]);
    const done = msg(1, { toldAt: new Date(2026, 11, 18, 10, 2).toISOString(), readAt: new Date(2026, 11, 18, 10, 5).toISOString(), answeredBy: { id: 9, at: new Date(2026, 11, 18, 10, 9).toISOString() } });
    assert.deepEqual(words(done), ["received 10:01", "the chief told 10:02", "read 10:05", "answered 10:09"]);
    assert.ok(stepsOf(done, agent(), now).every((s) => s.done));
    assert.deepEqual(words(msg(2, { author: "chief" })), ["sent 10:02", "not fetched by codex yet"]);
    assert.deepEqual(words(msg(2, { author: "chief", readAt: new Date(2026, 11, 17, 10, 3).toISOString() })), ["sent 10:02", "fetched by codex 17 Dec 10:03"]);
  });

  it("polls from the oldest message whose state may still change, else after the newest; a revoked thread only for new ones", () => {
    assert.equal(pollFrom([]), 0);
    const told = { toldAt: "x", readAt: "x", answeredBy: { id: 9, at: "x" } };
    assert.equal(pollFrom([msg(3, told), msg(5, told), msg(9, { author: "chief", readAt: "x" })]), 10);
    assert.equal(pollFrom([msg(3, told), msg(5), msg(9, { author: "chief", readAt: "x" })]), 5);
    assert.equal(pollFrom([msg(3, told), msg(5), msg(9, { author: "chief" })], "revoked"), 10);
    // only the latest 100 are looked at again
    const many = [msg(1), ...Array.from({ length: 100 }, (_, i) => msg(i + 2, told))];
    assert.equal(pollFrom(many), 102);
    assert.equal(settled(msg(1, { author: "chief", readAt: "x" })), true);
    assert.equal(settled(msg(1, { toldAt: "x", readAt: "x" })), false);
  });

  it("merges a poll's messages by id, the newer copy winning, oldest first", () => {
    const merged = mergeMessages([msg(1), msg(3)], [msg(3, { readAt: "now" }), msg(5), msg(2)]);
    assert.deepEqual(merged.map((m) => m.id), [1, 2, 3, 5]);
    assert.equal(merged[2].readAt, "now");
  });

  it("marks a search's matches in any case, and nothing for an empty search", () => {
    assert.deepEqual(matchParts("Battle at T3, battle again", "BATTLE"), [
      { text: "Battle", hit: true },
      { text: " at T3, ", hit: false },
      { text: "battle", hit: true },
      { text: " again", hit: false },
    ]);
    assert.deepEqual(matchParts("abc", "  "), [{ text: "abc", hit: false }]);
    assert.deepEqual(matchParts("abc", "x"), [{ text: "abc", hit: false }]);
  });

  it("sums up the agents, a revoked key's unanswered and a non-live key's untold left out", () => {
    assert.equal(summaryOf([]), "0 agents");
    assert.equal(
      summaryOf([agent({ unanswered: 2, notTold: 1 }), agent({ id: 2, state: "revoked", unanswered: 5, notTold: 5 }), agent({ id: 3, state: "paused", unanswered: 1, notTold: 1 })]),
      "3 agents · 3 unanswered · 1 not told yet",
    );
    assert.deepEqual(permissionsOf(["frontier"]), ["talk", "frontier"]);
    assert.deepEqual(permissionsOf([]), ["talk"]);
  });
});
