import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  answersComment,
  blockReason,
  discoveryPrompt,
  extractTurnJson,
  MAX_ROUNDS,
  parseTurn,
  plainStatusWithPlan,
  planningState,
  planSection,
  planText,
  portalBlockReason,
  scrub,
  SKIP_WORDS,
  turnComment,
} from "./discovery-core";

const plan = { summary: "A bot arena.", assumptions: ["Bot-only matches don't count"], risks: ["8× speed costs 8× the server"], order: ["watchers", "the view toggle"], later: ["batches with nobody watching"] };

describe("parseTurn", () => {
  it("numbers the questions on from what was asked and keys the options a, b, c", () => {
    const t = parseTurn({ message: "Hello", questions: [{ text: "Which bots?", options: [{ label: "Mine" }, { label: "Built-in" }, { label: "Both" }], note: "my pick: both" }, { text: "Fog?", options: [{ label: "None" }, { label: "Each side's" }] }] }, 4);
    assert.equal(t.questions.length, 2);
    assert.deepEqual(t.questions[0], { n: 5, text: "Which bots?", options: [{ key: "a", label: "Mine" }, { key: "b", label: "Built-in" }, { key: "c", label: "Both" }], note: "my pick: both" });
    assert.equal(t.questions[1].n, 6);
    assert.equal(t.done, false);
    assert.equal(t.plan, null);
    assert.deepEqual(t.decisions, []);
  });
  it("is done only with a plan, and a finished turn asks nothing", () => {
    assert.equal(parseTurn({ message: "Done", done: true }, 0).done, false);
    const t = parseTurn({ message: "Sent to the owner", done: true, plan, questions: [{ text: "One more?", options: [{ label: "a" }, { label: "b" }] }] }, 2);
    assert.equal(t.done, true);
    assert.deepEqual(t.questions, []);
    assert.deepEqual(t.plan, plan);
  });
  it("refuses what isn't a turn", () => {
    assert.throws(() => parseTurn({ questions: [] }, 0));
    assert.throws(() => parseTurn({ message: "x", questions: [{ text: "one option only", options: [{ label: "a" }] }] }, 0));
    assert.throws(() => parseTurn({ message: "x", questions: [{ text: "too many", options: [{ label: "a" }, { label: "b" }, { label: "c" }, { label: "d" }, { label: "e" }] }] }, 0));
    assert.throws(() => parseTurn({ message: "x", questions: [1, 2, 3].map(() => ({ text: "three questions", options: [{ label: "a" }, { label: "b" }] })) }, 0));
  });
  it("finds the JSON in a fenced or chatty answer", () => {
    assert.deepEqual(extractTurnJson('Sure!\n```json\n{"message":"hi","done":false}\n```'), { message: "hi", done: false });
    assert.throws(() => extractTurnJson("no json here"));
  });
});

describe("the words on the ticket", () => {
  it("writes a turn as the message, then the questions with their options", () => {
    const t = parseTurn({ message: "What already works: bots can take seats.", questions: [{ text: "Which bots?", options: [{ label: "Mine" }, { label: "Both" }], note: "my pick: both" }] }, 0);
    assert.equal(turnComment(t), "What already works: bots can take seats.\n\n**1. Which bots?**\n- **a)** Mine\n- **b)** Both\n_my pick: both_");
  });
  it("masks what looks like a secret in a turn", () => {
    const t = parseTurn({ message: "The config has password: hunter2 in it, and a token " + "A".repeat(48) }, 0);
    assert.doesNotMatch(turnComment(t), /hunter2|A{48}/);
    assert.equal(scrub("plain words stay"), "plain words stay");
  });
  it("writes the person's picks as one comment, with what they added", () => {
    const qs = parseTurn({ message: "m", questions: [{ text: "Which?", options: [{ label: "Mine" }, { label: "Both" }] }, { text: "Fog?", options: [{ label: "None" }, { label: "Each side's" }] }] }, 2).questions;
    assert.equal(answersComment(qs, { 3: "b", 4: "a" }), "3 → b) Both\n4 → a) None");
    assert.equal(answersComment(qs, { 3: "b" }, " and show a notice "), "3 → b) Both\n\nand show a notice");
    assert.equal(answersComment(qs, { 3: "z" }), "");
    assert.equal(answersComment(qs, {}, "free text only"), "free text only");
  });
  it("knows when the person wants no more questions", () => {
    assert.match("Just build it as I wrote it", SKIP_WORDS);
    assert.match("skip the planning", SKIP_WORDS);
    assert.doesNotMatch("I'd rather not skip the fog of war", SKIP_WORDS);
  });
});

describe("statuses and blocks", () => {
  it("reads the planning into the plain status, but never over building or done", () => {
    assert.equal(plainStatusWithPlan("requested", "asking"), "planning");
    assert.equal(plainStatusWithPlan("requested", "ready"), "approval");
    assert.equal(plainStatusWithPlan("requested", "approved"), "requested");
    assert.equal(plainStatusWithPlan("requested", null), "requested");
    assert.equal(plainStatusWithPlan("building", "asking"), "building");
    assert.equal(plainStatusWithPlan("done", "ready"), "done");
  });
  it("blocks a start while the questions are open or the plan awaits the owner", () => {
    assert.match(blockReason("asking", "Ana") ?? "", /planned with Ana/);
    assert.match(blockReason("ready", "Ana") ?? "", /approval/);
    assert.equal(blockReason("approved", "Ana"), null);
    assert.equal(blockReason("skipped", "Ana"), null);
    assert.match(portalBlockReason("asking") ?? "", /answer the questions/);
    assert.match(portalBlockReason("ready") ?? "", /owner's approval/);
    assert.equal(portalBlockReason(undefined), null);
  });
});

describe("planningState", () => {
  const base = { stage: "asking", busy: false, pending: 2, failed: false, unanswered: false };
  it("says what the board should: thinking, waiting, ready, stalled, or nothing", () => {
    assert.equal(planningState(base), "waiting");
    assert.equal(planningState({ ...base, busy: true }), "thinking");
    assert.equal(planningState({ ...base, unanswered: true }), "thinking");
    assert.equal(planningState({ ...base, pending: 0 }), "thinking");
    assert.equal(planningState({ ...base, failed: true }), "stalled");
    assert.equal(planningState({ ...base, failed: true, unanswered: true }), "thinking");
    assert.equal(planningState({ ...base, stage: "ready" }), "ready");
    assert.equal(planningState({ ...base, stage: "approved" }), null);
    assert.equal(planningState({ ...base, stage: "skipped" }), null);
  });
});

describe("the plan", () => {
  it("reads as the summary and its lists, empty lists left out", () => {
    const text = planText({ ...plan, later: [] });
    assert.match(text, /^A bot arena\.\n\n\*\*Assumptions\*\*\n- Bot-only/);
    assert.match(text, /\*\*Suggested build order\*\*\n- watchers\n- the view toggle$/);
    assert.doesNotMatch(text, /Left for later/);
  });
  it("goes onto the ticket with who agreed it and when", () => {
    const s = planSection(plan, "Ana", new Date("2026-12-11T10:00:00Z"));
    assert.match(s, /^## Plan\n\n_Agreed with Ana on the portal, approved by the owner on 2026-12-11\./);
    assert.match(s, /A bot arena\./);
  });
});

describe("discoveryPrompt", () => {
  const base = { project: "Armata", who: "Paul", title: "AI vs AI", description: "I'd like my bots to fight each other.", readme: "# Armata\nA war game.", thread: [], decisions: [], round: 0, asked: 0, skipAsked: false, sentBack: false };
  it("tells the model the request, the project, the rules and the shape of its answer", () => {
    const p = discoveryPrompt(base);
    assert.match(p, /planning a request for the software project "Armata" with Paul/);
    assert.match(p, /\*\*AI vs AI\*\*\nI'd like my bots to fight each other\./);
    assert.match(p, /# Armata\nA war game\./);
    assert.match(p, /Never reveal or guess passwords/);
    assert.match(p, /JSON object only/);
    assert.match(p, /\(you speak first\)/);
    assert.doesNotMatch(p, /THIS TURN YOU FINISH/);
  });
  it("carries the thread, the decisions and the turn count, and makes the last turn finish", () => {
    const p = discoveryPrompt({ ...base, thread: [{ who: "You", text: "Which bots?" }, { who: "Paul", text: "1 → c) Both" }], decisions: ["Q1: both kinds of bots"], round: MAX_ROUNDS - 1, asked: 2 });
    assert.match(p, /You: Which bots\?\n\nPaul: 1 → c\) Both/);
    assert.match(p, /- Q1: both kinds of bots/);
    assert.match(p, new RegExp(`turn ${MAX_ROUNDS}, 2 questions asked`));
    assert.match(p, /THIS TURN YOU FINISH/);
  });
  it("finishes when asked to skip, and addresses the owner's note when sent back", () => {
    assert.match(discoveryPrompt({ ...base, skipAsked: true }), /THIS TURN YOU FINISH/);
    assert.match(discoveryPrompt({ ...base, sentBack: true }), /owner sent the plan back/);
  });
});
