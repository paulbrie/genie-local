import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { agentBody } from "../../../voice/agent";
import { applyAgent, planAgent, planLines } from "./agent-apply";
import { callToolConfigs } from "./agent-tools";
import { CALL_TOOLS } from "./call-core";
import { elevenLabs } from "./elevenlabs";
import { fakeElevenLabs } from "./elevenlabs-fake";

// `voice -- agent plan | apply` against a fake of ElevenLabs' API: plan writes nothing; apply makes the tools and the
// agent and keeps its id; again, nothing to change; a setting moved there, an extra tool, a lost agent.

const KEY = "sk_test_0123456789abcdef0123456789abcdef";
const ORIGIN = "https://box.example.com";

async function setup() {
  const fake = await fakeElevenLabs({ key: KEY });
  const client = elevenLabs({ key: KEY, base: fake.base });
  const desired = (toolIds: string[]) => agentBody({ origin: ORIGIN, toolIds });
  const tools = callToolConfigs();
  const kept: string[] = [];
  const keep = async (id: string) => void kept.push(id);
  return { fake, client, desired, tools, kept, keep };
}

describe("agent plan and apply", () => {
  it("from nothing: plan lists everything and writes nothing; apply makes 8 tools then the agent, keeps its id", async () => {
    const t = await setup();
    try {
      const plan = await planAgent(t.client, null, t.desired, t.tools);
      assert.equal(plan.changes, true);
      assert.equal(plan.tools.filter((x) => x.action === "create").length, CALL_TOOLS.length);
      const lines = planLines(plan, "Spiridush voice · box.example.com").join("\n");
      assert.match(lines, /No agent yet: apply makes "Spiridush voice · box.example.com"/);
      assert.match(lines, /\+ conversation_config\.agent\.prompt\.llm: "claude-haiku-5-5"/);
      assert.match(lines, /\+ platform_settings\.privacy\.retention_days: 1/);
      assert.match(lines, /\+ reply_thread \(a client tool, made\)/);
      assert.match(lines, /Nothing was changed/);
      assert.equal(t.fake.writes().length, 0, "plan writes nothing");

      const r = await applyAgent(t.client, null, t.desired, t.tools, t.keep);
      assert.deepEqual(t.kept, [r.agentId]);
      const writes = t.fake.writes();
      assert.deepEqual(
        writes.map((w) => `${w.method} ${w.path}`),
        [...CALL_TOOLS.map(() => "POST /v1/convai/tools"), "POST /v1/convai/agents/create"],
      );
      const made = t.fake.agents.get(r.agentId)!;
      const ids = (made.conversation_config as { agent: { prompt: { tool_ids: string[] } } }).agent.prompt.tool_ids;
      assert.deepEqual(
        ids.map((id) => t.fake.tools.get(id)!.tool_config.name),
        [...CALL_TOOLS],
      );
      assert.ok(writes.every((w) => w.key === KEY && !JSON.stringify(w.body).includes(KEY)), "the key in the header, never in a body");
    } finally {
      await t.fake.close();
    }
  });

  it("again: nothing to change, nothing written (their tools given back as they keep them, defaults filled in)", async () => {
    const t = await setup();
    try {
      const { agentId } = await applyAgent(t.client, null, t.desired, t.tools, t.keep);
      const ids = (t.fake.agents.get(agentId)!.conversation_config as { agent: { prompt: { tool_ids: string[] } } }).agent.prompt.tool_ids;
      const read = (await t.client.getTool(ids[CALL_TOOLS.indexOf("read_thread")]))!.tool_config as { parameters: Record<string, unknown> & { properties: Record<string, Record<string, unknown>> }; execution_mode: unknown };
      assert.deepEqual([read.parameters.is_omitted, read.parameters.properties.thread.enum, read.parameters.properties.thread.constant_value, read.execution_mode], [false, null, "", "immediate"]);
      const before = t.fake.writes().length;
      const plan = await planAgent(t.client, agentId, t.desired, t.tools);
      assert.deepEqual([plan.changes, plan.fields.length], [false, 0]);
      assert.match(planLines(plan, "x").join("\n"), /Nothing to change\./);
      const r = await applyAgent(t.client, agentId, t.desired, t.tools, t.keep);
      assert.equal(t.fake.writes().length, before);
      assert.match(r.lines.join("\n"), /nothing changed/);
    } finally {
      await t.fake.close();
    }
  });

  it("a setting moved there, a tool's words changed there, an extra tool on the agent: plan says each; apply puts them back", async () => {
    const t = await setup();
    try {
      const { agentId } = await applyAgent(t.client, null, t.desired, t.tools, t.keep);
      const a = t.fake.agents.get(agentId)! as { conversation_config: { agent: { prompt: { llm: string; tool_ids: string[] } } }; platform_settings: { privacy: { retention_days: number } } };
      a.conversation_config.agent.prompt.llm = "gpt-4o";
      a.platform_settings.privacy.retention_days = -1;
      const replyId = a.conversation_config.agent.prompt.tool_ids[CALL_TOOLS.indexOf("reply_thread")];
      t.fake.tools.get(replyId)!.tool_config.description = "edited in their dashboard";
      t.fake.tools.set("tool_theirs", { id: "tool_theirs", tool_config: { type: "client", name: "their_own" } });
      a.conversation_config.agent.prompt.tool_ids.push("tool_theirs");

      const plan = await planAgent(t.client, agentId, t.desired, t.tools);
      const lines = planLines(plan, "x").join("\n");
      assert.match(lines, /~ conversation_config\.agent\.prompt\.llm: "gpt-4o" → "claude-haiku-5-5"/);
      assert.match(lines, /~ platform_settings\.privacy\.retention_days: -1 → 1/);
      assert.match(lines, /~ reply_thread: description/);
      assert.match(lines, /- their_own \(taken off the agent; the tool itself stays in the account\)/);

      const before = t.fake.writes().length;
      const r = await applyAgent(t.client, agentId, t.desired, t.tools, t.keep);
      assert.deepEqual(
        t.fake
          .writes()
          .slice(before)
          .map((w) => `${w.method} ${w.path}`),
        [`PATCH /v1/convai/tools/${replyId}`, `PATCH /v1/convai/agents/${agentId}`],
      );
      assert.match(r.lines.join("\n"), /Took their_own off the agent/);
      assert.ok(t.fake.tools.has("tool_theirs"), "never deleted");
      const after = t.fake.agents.get(agentId)! as typeof a;
      assert.equal(after.conversation_config.agent.prompt.llm, "claude-haiku-5-5");
      assert.equal(after.conversation_config.agent.prompt.tool_ids.length, CALL_TOOLS.length);
      assert.equal((await planAgent(t.client, agentId, t.desired, t.tools)).changes, false);
    } finally {
      await t.fake.close();
    }
  });

  it("the agent kept here deleted there: plan says so, apply makes a new one and keeps its id", async () => {
    const t = await setup();
    try {
      const plan = await planAgent(t.client, "agent_gone", t.desired, t.tools);
      assert.deepEqual([plan.lost, plan.agentId], [true, null]);
      assert.match(planLines(plan, "x")[0], /isn't known to ElevenLabs any more/);
      const r = await applyAgent(t.client, "agent_gone", t.desired, t.tools, t.keep);
      assert.notEqual(r.agentId, "agent_gone");
      assert.deepEqual(t.kept, [r.agentId]);
    } finally {
      await t.fake.close();
    }
  });
});
