import { strict as assert } from "node:assert";
import { it } from "node:test";
import { listedModels } from "./codex-models";
import { requestTitle } from "./chat-core";

it("offers only distinct visible Codex model identifiers", () => {
  const valid = { slug: "gpt-5.1-codex", visibility: "list" };
  assert.deepEqual(listedModels({ models: [
    valid, null, valid, { ...valid, visibility: "hide", slug: "hidden" },
    { ...valid, slug: "--help" }, { ...valid, slug: "a; echo" },
  ] }), [valid.slug]);
  assert.deepEqual(listedModels(null), []);
});

it("keeps the worker preference out of short thread titles", () => {
  for (const choice of ["Claude Sonnet", "Claude Opus", "Codex", "Codex gpt-5.1"]) {
    assert.equal(requestTitle(`ok\n\n[Worker model for this request: ${choice}]`), requestTitle("ok"));
  }
});
