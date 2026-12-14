import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { batchNote, delegateManyBrief, delegationLine, EFFORTS, isEffort, isModel, MODELS, restoreDefaults } from "./delegate-options";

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
