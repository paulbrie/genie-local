// `npm run voice -- agent plan | apply` (agent-apply.test.ts runs both against a fake of ElevenLabs' API): what the
// agent kept there is, next to voice/agent.ts, and making it so. Stateless: the agent is found by the id kept in
// voice_settings, its tools by the ids it carries (`prompt.tool_ids`), matched by name; a tool no longer wanted is only
// taken off the agent, never deleted (it may be someone else's), and nothing else of the account is read or touched.
// `plan` only reads; `apply` makes the missing tools, updates the changed ones, then makes or updates the agent, and
// says what it did.

import { changeLine, fieldChanges, toolLine, toolPlans, type FieldChange, type LiveTool, type ToolConfig, type ToolPlan } from "./elevenlabs-core";
import type { ElevenLabsClient } from "./elevenlabs";

/** The agent as voice/agent.ts makes it, for some tool ids. */
export type DesiredAgent = (toolIds: string[]) => Record<string, unknown>;

export type AgentPlan = {
  /** the agent kept, as ElevenLabs answers it, or null (none kept, or they don't know it any more) */
  agentId: string | null;
  lost: boolean;
  tools: ToolPlan[];
  fields: FieldChange[];
  /** whether apply would update the agent itself (made, a setting, its list of tools) */
  agentChanges: boolean;
  /** whether apply would change anything (the agent or a tool) */
  changes: boolean;
};

const TOOL_IDS = "conversation_config.agent.prompt.tool_ids";

const canonicalIds = (ids: readonly string[]) => JSON.stringify(ids);

const toolIdsOf = (agent: Record<string, unknown> | null): string[] => {
  const ids = (((agent?.conversation_config as Record<string, unknown> | undefined)?.agent as Record<string, unknown> | undefined)?.prompt as Record<string, unknown> | undefined)?.tool_ids;
  return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : [];
};

async function liveState(client: ElevenLabsClient, agentId: string | null) {
  const agent = agentId ? await client.getAgent(agentId) : null;
  const tools: LiveTool[] = [];
  for (const id of toolIdsOf(agent)) {
    const t = await client.getTool(id);
    if (t) tools.push(t);
  }
  return { agent, tools };
}

/** What apply would do. Reads only. */
export async function planAgent(client: ElevenLabsClient, agentId: string | null, desired: DesiredAgent, tools: readonly ToolConfig[]): Promise<AgentPlan> {
  const live = await liveState(client, agentId);
  const tp = toolPlans(tools, live.tools);
  const fields = fieldChanges(desired([]), live.agent, [TOOL_IDS]);
  // (the agent's list of tools moves when one is made or taken off, or their order isn't CALL_TOOLS')
  const kept = tp.filter((t) => t.action !== "detach").map((t) => t.id);
  const listMoves = kept.some((id) => id === null) || canonicalIds(toolIdsOf(live.agent)) !== canonicalIds(kept as string[]);
  const agentChanges = !live.agent || fields.length > 0 || listMoves;
  return { agentId: live.agent ? agentId : null, lost: !!agentId && !live.agent, tools: tp, fields, agentChanges, changes: agentChanges || tp.some((t) => t.action !== "same") };
}

/** The plan in lines, for the CLI. */
export function planLines(p: AgentPlan, name: string): string[] {
  const out: string[] = [];
  if (p.lost) out.push("The agent kept here isn't known to ElevenLabs any more (deleted there?): apply makes a new one.");
  out.push(p.agentId ? `Agent ${p.agentId} ("${name}"):` : `No agent yet: apply makes "${name}" with:`);
  if (p.fields.length) out.push(...p.fields.map(changeLine));
  else out.push("  (its settings are as voice/agent.ts says)");
  out.push(`Client tools (${p.tools.filter((t) => t.action !== "detach").length}):`, ...p.tools.map(toolLine));
  out.push(p.changes ? "Nothing was changed: `npm run -s voice -- agent apply` does the above." : "Nothing to change.");
  return out;
}

/**
 * Make it so: the tools first (made or updated, in CALL_TOOLS' order), then the agent with their ids (made, its id
 * handed to `keep` at once so a later failure leaves nothing unknown, or updated). Lines saying what was done.
 */
export async function applyAgent(
  client: ElevenLabsClient,
  agentId: string | null,
  desired: DesiredAgent,
  tools: readonly ToolConfig[],
  keep: (agentId: string) => Promise<void>,
): Promise<{ agentId: string; lines: string[] }> {
  const plan = await planAgent(client, agentId, desired, tools);
  const lines: string[] = [];
  const ids: string[] = [];
  for (const t of tools) {
    const p = plan.tools.find((x) => x.name === t.name)!;
    if (p.action === "create") {
      ids.push(await client.createTool(t));
      lines.push(`Made the tool ${t.name}.`);
    } else if (p.action === "update" && p.id) {
      await client.patchTool(p.id, t);
      ids.push(p.id);
      lines.push(`Updated the tool ${t.name} (${p.changes.join(", ")}).`);
    } else if (p.id) ids.push(p.id);
  }
  for (const p of plan.tools) if (p.action === "detach") lines.push(`Took ${p.name} off the agent (the tool itself stays in the account).`);
  if (!plan.agentId) {
    const id = await client.createAgent(desired(ids));
    await keep(id);
    lines.push(`Made the agent ${id} and kept its id here.`);
    return { agentId: id, lines };
  }
  if (plan.agentChanges) {
    await client.patchAgent(plan.agentId, desired(ids));
    lines.push(`Updated the agent ${plan.agentId}${plan.fields.length ? ` (${plan.fields.length} setting${plan.fields.length === 1 ? "" : "s"})` : ""}.`);
  } else lines.push(`The agent ${plan.agentId} is as voice/agent.ts says${lines.length ? "" : ": nothing changed"}.`);
  await keep(plan.agentId);
  return { agentId: plan.agentId, lines };
}
