import { strict as assert } from "node:assert";
import { it } from "node:test";
import { chiefPreference, codexChiefArgs, codexComposer, validChiefModel } from "./model-core";

it("remembers explicit Codex permission separately from the model", () => {
  assert.equal(chiefPreference("codex:gpt-6.3-astra").defaultCodexAccess, false);
  assert.equal(chiefPreference("invalid\ncodex-full-access").defaultCodexAccess, false);
  assert.deepEqual(chiefPreference("sonnet\ncodex-full-access"), { defaultModel: "sonnet", defaultCodexAccess: true });
});

it("grants unattended server access only on explicit request", () => {
  assert.deepEqual(codexChiefArgs("codex", false), []);
  assert.deepEqual(codexChiefArgs("codex:test", false), ["--model", "test"]);
  const access = ["--sandbox", "danger-full-access", "--ask-for-approval", "never"];
  assert.deepEqual(codexChiefArgs("codex", true), access);
  assert.deepEqual(codexChiefArgs("codex:test", true), ["--model", "test", ...access]);
});

it("allows only Claude aliases and models from the signed-in Codex catalog", () => {
  assert.ok(validChiefModel("opus", null));
  assert.ok(validChiefModel("codex", []));
  assert.ok(validChiefModel("codex:gpt-6.2-sol", ["gpt-6.2-sol"]));
  for (const value of ["codex", "codex:gpt-6.2-sol", "opus --help", "shell", undefined]) {
    assert.equal(validChiefModel(value, null), false);
  }
  assert.equal(validChiefModel("codex:not-listed", ["listed"]), false);
});

it("only types into an idle Codex prompt and verifies wrapped drafts", () => {
  const footer = "\n\n  GPT-6.2-Sol default · /opt/project\n  ← for agents · ? for shortcuts\n";
  const prompt = "› Ask Codex to do anything" + footer;
  assert.equal(codexComposer(prompt, 2, 0), "codex-idle");
  assert.equal(codexComposer("Working (esc to interrupt)\n" + prompt, 2, 1), "codex-working");
  assert.equal(codexComposer("› an unfinished draft" + footer, 2, 0), "codex-input");
  assert.equal(codexComposer("› 1. Yes, proceed" + footer, 2, 0), "codex-input");
  assert.equal(codexComposer("› Chat: read\n  unread" + footer, 8, 1, "Chat: read unread"), "draft");
  assert.equal(codexComposer("› Chat: read something else" + footer, 27, 0, "Chat: read unread"), "codex-input");
});
