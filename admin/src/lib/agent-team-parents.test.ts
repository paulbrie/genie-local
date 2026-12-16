import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { type AgentParse, ingestLine, newParse, promptKey, resolveParents, spawnedId } from "./agent-team-core";

// Transcripts as Claude Code writes them: every entry carries the agent's own id (`agentId`, `isSidechain`); an Agent
// call is a tool_use whose answer is a user entry with the tool_result and, beside it, `toolUseResult` (sdk-tools.d.ts'
// AgentOutput: "completed" with the helper's agentId once it ends, "async_launched" with it and its outputFile at once).

const T0 = Date.parse("2026-12-16T10:00:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const env = (agent: string, s: number) => ({ isSidechain: true, agentId: agent, cwd: "/opt/project", sessionId: "s1", timestamp: at(s) });

const brief = (agent: string, s: number, text: string) =>
  JSON.stringify({ ...env(agent, s), type: "user", message: { role: "user", content: `<system-reminder>notes</system-reminder>${text}` } });
const call = (agent: string, s: number, id: string, prompt: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    ...env(agent, s),
    ...extra,
    type: "assistant",
    message: {
      id: `m-${id}`,
      model: "claude-opus-4-5",
      role: "assistant",
      content: [{ type: "tool_use", id, name: "Agent", input: { description: "A helper", prompt, run_in_background: true } }],
      stop_reason: "tool_use",
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });
const answer = (agent: string, s: number, id: string, content: unknown, toolUseResult?: unknown) =>
  JSON.stringify({
    ...env(agent, s),
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] },
    ...(toolUseResult === undefined ? {} : { toolUseResult }),
  });
const launched = (child: string) => ({
  status: "async_launched",
  agentId: child,
  description: "A helper",
  prompt: "…",
  outputFile: `/tmp/claude-1000/-opt-project/s1/tasks/${child}.output`,
});

function agent(id: string, lines: string[]): { id: string; p: AgentParse } {
  const p = newParse();
  for (const l of lines) ingestLine(p, l);
  return { id, p };
}
const resolve = (agents: { id: string; p: AgentParse }[]) =>
  resolveParents(agents.map(({ id, p }) => ({ id, startedAt: p.firstAt, brief: p.brief, spawns: p.spawns })));

describe("agent team: who started whom", () => {
  it("links a helper by the id its call's answer names, and the session's own to none", () => {
    const parent = agent("a1111111", [
      brief("a1111111", 0, "Build the importer."),
      call("a1111111", 5, "tu1", "Write the parser for the CSV files."),
      answer("a1111111", 6, "tu1", [{ type: "text", text: "Async agent launched successfully." }], launched("a2222222")),
    ]);
    const child = agent("a2222222", [brief("a2222222", 6, "Write the parser for the CSV files.")]);
    const own = agent("a3333333", [brief("a3333333", 1, "Review the plan.")]);
    const parents = resolve([parent, child, own]);
    assert.equal(parents.get("a2222222"), "a1111111");
    assert.equal(parents.get("a1111111"), null);
    assert.equal(parents.get("a3333333"), null);
    assert.deepEqual(parent.p.spawns.map((s) => s.child), ["a2222222"]);
  });

  it("knows a helper still running in the foreground by its brief, before the call is answered", () => {
    const parent = agent("a1111111", [brief("a1111111", 0, "Build it."), call("a1111111", 5, "tu1", "Run the  tests\nand report.")]);
    const child = agent("a2222222", [brief("a2222222", 6, "Run the tests and report.")]);
    assert.equal(resolve([parent, child]).get("a2222222"), "a1111111");
    // (one that started before the call isn't its helper)
    const early = agent("a2222222", [brief("a2222222", -30, "Run the tests and report.")]);
    assert.equal(resolve([parent, early]).get("a2222222"), null);
  });

  it("reads the id from the answer's text, or its output file, when that's all there is", () => {
    assert.equal(spawnedId(null, "Report: all done.\n\nagentId: a5555555 (use SendMessage to continue)"), "a5555555");
    // (a report that quotes another agent's id comes before the harness's own line)
    assert.equal(spawnedId(null, [{ type: "text", text: "agentId: a9999999 said so.\nagentId: a5555555" }]), "a5555555");
    assert.equal(spawnedId({ outputFile: "/tmp/claude-1000/p/s/tasks/a6666666.output" }, ""), "a6666666");
    assert.equal(spawnedId({ status: "completed", agentId: "a7777777" }, "agentId: a5555555"), "a7777777");
    assert.equal(spawnedId(null, "no id here"), null);
    assert.equal(spawnedId({ agentId: "../etc" }, ""), null);
    // two answers in one entry: the entry's toolUseResult can't be told apart, each answer's text says
    const p = newParse();
    for (const l of [
      brief("a1111111", 0, "Go."),
      call("a1111111", 1, "tu1", "First helper."),
      call("a1111111", 1, "tu2", "Second helper."),
      JSON.stringify({
        ...env("a1111111", 2),
        type: "user",
        toolUseResult: launched("a2222222"),
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tu1", content: "agentId: a2222222" },
            { type: "tool_result", tool_use_id: "tu2", content: "agentId: a3333333" },
          ],
        },
      }),
    ])
      ingestLine(p, l);
    assert.deepEqual(p.spawns.map((s) => s.child), ["a2222222", "a3333333"]);
  });

  it("follows helpers of helpers to any depth", () => {
    const chain = ["a1000000", "a2000000", "a3000000", "a4000000", "a5000000"];
    const agents = chain.map((id, i) => {
      const lines = [brief(id, i * 10, `Level ${i}.`)];
      const next = chain[i + 1];
      if (next) lines.push(call(id, i * 10 + 2, `tu${i}`, `Level ${i + 1}.`), answer(id, i * 10 + 3, `tu${i}`, "launched", launched(next)));
      return agent(id, lines);
    });
    const parents = resolve(agents);
    assert.deepEqual(chain.map((id) => parents.get(id)), [null, ...chain.slice(0, -1)]);
  });

  it("never guesses: a claim written under another agent's id, two parents alike, a loop", () => {
    // a call copied into another's transcript (its entries carry the first one's id) is no link for the copier
    const copier = agent("a1111111", [
      brief("a1111111", 0, "Fork of the session."),
      call("a1111111", 2, "tu1", "Helper.", { agentId: "a9999999" }),
      answer("a1111111", 3, "tu1", "x", launched("a2222222")),
    ]);
    const helper = agent("a2222222", [brief("a2222222", 3, "Helper.")]);
    assert.equal(resolve([copier, helper]).get("a2222222"), null);

    // two agents sent the same prompt at the same moment: which one started it isn't known
    const p1 = agent("a1111111", [brief("a1111111", 0, "A."), call("a1111111", 5, "tu1", "Same prompt.")]);
    const p2 = agent("a3333333", [brief("a3333333", 0, "B."), call("a3333333", 5, "tu9", "Same prompt.")]);
    const c = agent("a2222222", [brief("a2222222", 6, "Same prompt.")]);
    assert.equal(resolve([p1, p2, c]).get("a2222222"), null);
    // at different moments: the latest call before it started
    const p3 = agent("a3333333", [brief("a3333333", 0, "B."), call("a3333333", 1, "tu9", "Same prompt.")]);
    assert.equal(resolve([p1, p3, c]).get("a2222222"), "a1111111");

    // a loop (each says it started the other): cut at the earliest, which hangs under the session
    const x = agent("a1111111", [brief("a1111111", 0, "X."), call("a1111111", 1, "tu1", "Y."), answer("a1111111", 2, "tu1", "", launched("a2222222"))]);
    const y = agent("a2222222", [brief("a2222222", 2, "Y."), call("a2222222", 3, "tu2", "X."), answer("a2222222", 4, "tu2", "", launched("a1111111"))]);
    // (with times or without, the loop is cut at one end: here x, the earliest, or the first by id)
    const loose = [x, y].map(({ id, p }) => ({ id, startedAt: null, brief: p.brief, spawns: p.spawns.map((s) => ({ ...s, at: null })) }));
    const parents = resolveParents(loose);
    const rooted = [...parents.values()].filter((v) => v === null).length;
    assert.equal(rooted, 1);
    assert.equal(resolve([x, y]).get("a1111111"), null);
    assert.equal(resolve([x, y]).get("a2222222"), "a1111111");
  });

  it("is safe with nothing to go on: no spawns, no briefs, a self-claim, unknown ids", () => {
    const self = agent("a1111111", [brief("a1111111", 0, "Me."), call("a1111111", 1, "tu1", "Me."), answer("a1111111", 2, "tu1", "", launched("a1111111"))]);
    const ghost = agent("a2222222", [brief("a2222222", 0, "Ghost."), call("a2222222", 1, "tu1", "Z."), answer("a2222222", 2, "tu1", "", launched("a8888888"))]);
    const blank = agent("a3333333", []);
    const parents = resolve([self, ghost, blank]);
    assert.deepEqual([...parents.values()], [null, null, null]);
    assert.equal(promptKey(null), "");
    assert.equal(resolveParents([]).size, 0);
  });
});
