import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import {
  alongsideLine,
  batchNote,
  delegateManyBrief,
  delegateRule,
  delegationLine,
  EFFORTS,
  isEffort,
  isModel,
  MODELS,
  restoreDefaults,
} from "./delegate-options";

describe("delegate options", () => {
  it("knows Claude's models and effort levels, and nothing else", () => {
    assert.deepEqual([...MODELS], ["fable", "opus", "sonnet", "haiku"]);
    assert.ok(isModel("sonnet"));
    assert.ok(!isModel("opusplan"));
    assert.deepEqual([...EFFORTS], ["low", "medium", "high", "xhigh", "max"]);
    assert.ok(isEffort("xhigh"));
    assert.ok(!isEffort("auto"));
    assert.ok(!isEffort(3));
  });

  it("says in the thread how a ticket was delegated", () => {
    assert.equal(delegationLine("Bob"), "Delegated to Bob");
    assert.equal(delegationLine("Bob", { effort: "max" }), "Delegated to Bob (max effort)");
    assert.equal(delegationLine("Bob", { fresh: true, effort: "low", note: "start with the API" }), "Delegated to Bob (fresh context, low effort): start with the API");
    assert.equal(delegationLine("Bob", { fresh: true }), "Delegated to Bob (fresh context)");
    assert.equal(delegationLine("Bob", { fresh: true, model: "sonnet", effort: "high" }), "Delegated to Bob (fresh context, sonnet, high effort)");
  });
});

describe("a batch to one agent", () => {
  it("briefs the agent with every ticket in order, on one line", () => {
    const brief = delegateManyBrief("shop", [{ id: 10, title: "Cart  totals\nwrong" }, { id: 12, title: "Checkout" }, { id: 15, title: "Emails" }], " start with the API ");
    assert.ok(!brief.includes("\n"));
    assert.ok(brief.startsWith('Tickets #10, #12 and #15 of project "shop" are assigned to you, to do one after the other, in this order: 1) #10 "Cart totals wrong", 2) #12 "Checkout", 3) #15 "Emails".'));
    assert.ok(brief.includes("then go on to the next."));
    assert.ok(brief.endsWith("Note: start with the API"));
    assert.ok(!delegateManyBrief("shop", [{ id: 10, title: "A" }, { id: 12, title: "B" }], null).includes("Note:"));
    assert.ok(delegateManyBrief("shop", [{ id: 10, title: "A" }, { id: 12, title: "B" }], null).startsWith("Tickets #10 and #12 of"));
  });

  it("says in each ticket's thread where it stands in the batch", () => {
    assert.equal(batchNote(0, [10, 12, 15], null), "1 of 3, in order #10, #12, #15");
    assert.equal(batchNote(2, [10, 12, 15], "start with the API"), "3 of 3, in order #10, #12, #15. start with the API");
    assert.equal(delegationLine("shop-10", { model: "opus", effort: "high", note: batchNote(1, [10, 12], null) }), "Delegated to shop-10 (opus, high effort): 2 of 2, in order #10, #12");
  });
});

describe("restoreDefaults", () => {
  it("puts back the default effort /effort saved over, and keeps the rest of the settings as they are now", () => {
    const before = JSON.stringify({ effortLevel: "xhigh", theme: "dark" });
    const after = JSON.stringify({ effortLevel: "low", theme: "light", env: { A: "1" } });
    assert.deepEqual(JSON.parse(restoreDefaults(before, after)!), { effortLevel: "xhigh", theme: "light", env: { A: "1" } });
  });
  it("puts back the default model too", () => {
    const before = JSON.stringify({ model: "opus", effortLevel: "xhigh" });
    const after = JSON.stringify({ model: "haiku", effortLevel: "xhigh", modelSettings: { "claude-haiku-5-5": { effortLevel: "low" } } });
    assert.deepEqual(JSON.parse(restoreDefaults(before, after)!), { model: "opus", effortLevel: "xhigh" });
  });
  it("takes away a default that wasn't there, per model too", () => {
    const after = JSON.stringify({ theme: "dark", effortLevel: "low", modelSettings: { "claude-opus-5-5": { effortLevel: "low" } } });
    assert.deepEqual(JSON.parse(restoreDefaults(JSON.stringify({ theme: "dark" }), after)!), { theme: "dark" });
    assert.deepEqual(JSON.parse(restoreDefaults(null, JSON.stringify({ effortLevel: "low" }))!), {});
  });
  it("leaves alone what didn't change, and a file it can't read", () => {
    const same = JSON.stringify({ effortLevel: "xhigh" });
    assert.equal(restoreDefaults(same, same), null);
    assert.equal(restoreDefaults("{ broken", same), null);
    assert.equal(restoreDefaults(same, "[]"), null);
  });
});

describe("delegateRule", () => {
  const on955 = { id: 955, title: "opponent classifier", status: "in_progress", project: "armata" };
  const on960 = { id: 960, title: "maps", status: "in_progress", project: "rts" };
  const agent = (status: string, holding = [on955], chief = false) => ({ name: chief ? "Chief of Staff" : "armata-530", status, chief, holding });

  it("doesn't offer an agent on another ticket in progress", () => {
    const v = delegateRule(agent("claude-idle"), [958]);
    assert.equal(v.why, "on #955 · armata");
    assert.equal(v.reason, "armata-530 is on #955 (armata), still in progress: pick a free agent");
  });
  it("offers it its own ticket again, and a batch that holds it", () => {
    assert.equal(delegateRule(agent("claude-working"), [955]).why, null);
    assert.equal(delegateRule(agent("claude-idle"), [958, 955]).why, null);
  });
  it("offers the Chief of Staff whatever it holds and whatever it's doing, saying what it's on", () => {
    for (const status of ["claude-idle", "claude-working", "claude-background"]) {
      const v = delegateRule(agent(status, [on955, on960], true), [958]);
      assert.equal(v.why, null, status);
      assert.equal(v.reason, null, status);
      assert.equal(v.note, "on #955 +1 · armata · takes more", status);
    }
    assert.equal(delegateRule(agent("claude-working", [], true), [958]).note, null);
  });
  it("puts no brief into a prompt, the Chief of Staff's neither: typed text could answer it", () => {
    assert.equal(delegateRule(agent("claude-input", [], false), [958]).why, "at a prompt");
    assert.equal(delegateRule(agent("claude-input", [on955], true), [958]).why, "at a prompt");
    assert.match(delegateRule(agent("claude-input", [], true), [958]).reason!, /answer it first/);
  });
  it("clears no context the Chief of Staff's work is in, nor one at work", () => {
    const v = delegateRule(agent("claude-idle", [on955], true), [958], { fresh: true });
    assert.equal(v.why, "on #955 · armata · keeps its context");
    assert.match(v.reason!, /a \/clear would lose that work/);
    assert.equal(delegateRule(agent("claude-working", [], true), [958], { fresh: true }).why, "working");
    assert.equal(delegateRule(agent("claude-background", [], true), [958], { fresh: true }).why, "background work");
    assert.equal(delegateRule(agent("claude-idle", [], true), [958], { fresh: true }).why, null);
  });
  it("gives another agent a model and an effort only when idle", () => {
    assert.equal(delegateRule(agent("claude-working", []), [958], { tune: true }).why, "working");
    assert.deepEqual(delegateRule(agent("claude-idle", []), [958], { tune: true }), { why: null, reason: null, note: null, tune: true, kept: false });
  });
  it("leaves the Chief of Staff its own model and effort, at work or not, and says so", () => {
    for (const status of ["claude-idle", "claude-working"]) {
      const v = delegateRule(agent(status, [on955], true), [958], { tune: true });
      assert.equal(v.why, null);
      assert.equal(v.tune, false);
      assert.equal(v.kept, true);
    }
  });
  it("offers nothing that isn't running Claude", () => {
    assert.equal(delegateRule(agent("idle", [], true), [958]).why, "not Claude");
    assert.equal(delegateRule(agent("busy", []), [958]).why, "not Claude");
  });
  it("counts only the tickets in progress", () => {
    assert.equal(delegateRule(agent("claude-idle", [{ ...on955, status: "done" }]), [958]).why, null);
  });
});

describe("alongsideLine", () => {
  it("tells an agent on other tickets that this one comes on top, not in their place", () => {
    assert.equal(alongsideLine([]), null);
    assert.equal(
      alongsideLine([{ id: 955, title: "opponent\nclassifier", status: "in_progress", project: "armata" }]),
      'It comes on top of what you\'re on, #955 ("opponent classifier", armata), not in its place: keep that one going, don\'t release or close it for this.',
    );
    assert.match(
      alongsideLine([
        { id: 1, title: "a", status: "in_progress", project: "p" },
        { id: 2, title: "b", status: "in_progress", project: "q" },
      ])!,
      /#1 \("a", p\) and #2 \("b", q\), not in its place: keep those going, don't release or close them/,
    );
  });
  it("goes into a batch's brief too", () => {
    const brief = delegateManyBrief("shop", [{ id: 10, title: "x" }], null, [{ id: 9, title: "y", status: "in_progress", project: "shop" }]);
    assert.ok(brief.includes('They come on top of what you\'re on, #9 ("y", shop)'));
    assert.ok(!brief.includes("\n"));
  });
});
