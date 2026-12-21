import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { totalOf, zeroTokens } from "./core";
import { threadUsage } from "./thread";

it("groups model tiers, includes cache once, and only reads Muse counters for the linked job", async t => {
  const root = await mkdtemp(join(tmpdir(), "usage-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const job = "genie-local-20261220t112233z-0123456-abcd";
  await mkdir(join(root, "jobs"));
  await writeFile(join(root, "jobs", job + ".json"), JSON.stringify({ tokens_in: 100, tokens_out: 4, calls: 2 }));
  const row = { name: "Review", link: "abc1", model: "opus", tokens: { ...zeroTokens(), input: 5, cacheWrite: 10, cacheWrite1h: 2 } };
  const { tasks } = await threadUsage([
    row, { ...row, model: "opus@long" }, { ...row, model: "sonnet" },
    { name: "Build", link: "muse-" + job, model: null, tokens: null },
    { name: "Missing", link: "muse-../invalid", model: null, tokens: null },
  ], root);
  assert.deepEqual(tasks.map(t => t.models.map(m => [m.model, totalOf(m.tokens)])), [
    [["opus", 30], ["sonnet", 15]], [["Muse", 104]], [],
  ]);
});
