// The voice call's client tools as ElevenLabs keeps them (agent-tools.test.ts), made from the one definition the page
// registers too: CALL_TOOLS (call-core.ts) for the names, the Claude connector's own inputs and descriptions
// (src/lib/mcp/tools.ts TOOL_INPUTS, tools-core.ts TOOL_META) for the rest, with what a call adds (a write's
// `confirm`, cancel_write, the call's 1,000 characters). ElevenLabs' tool parameters are an object of literal
// properties (string, integer, number, boolean), each with a description (their API reference, ObjectJsonSchemaProperty,
// 2026-12-19): a union (a thread as "T-12" or 12) goes as a string. Used by voice/agent.ts and the CLI only (it imports
// the connector's tools, and through them the MCP SDK): never by the page.

import * as z from "zod/v4";

import { TOOL_INPUTS, WRITE_TOOLS } from "../mcp/tools";
import { TOOL_META, type ToolName } from "../mcp/tools-core";
import { CALL_TOOLS } from "./call-core";
import { VOICE_LIMITS } from "./core";
import type { ToolConfig } from "./elevenlabs-core";

type Literal = { type: "string" | "integer" | "number" | "boolean"; description: string; enum?: string[] };
export type ToolParams = { type: "object"; required: string[]; properties: Record<string, Literal> };

type JsonProp = { type?: string; anyOf?: JsonProp[]; description?: string; enum?: unknown[] };

/** A JSON schema's property as one of theirs: a union or anything not a plain literal goes as a string. */
function literalOf(name: string, p: JsonProp): Literal {
  const description = p.description?.trim() || name.replace(/_/g, " ");
  const t = p.type;
  if (t === "integer" || t === "number" || t === "boolean") return { type: t, description };
  if (t === "string" && Array.isArray(p.enum) && p.enum.every((x) => typeof x === "string")) return { type: "string", description, enum: p.enum as string[] };
  return { type: "string", description };
}

/** A zod object's inputs as their parameters. */
export function paramsOf(schema: z.ZodType): ToolParams {
  const j = z.toJSONSchema(schema) as { properties?: Record<string, JsonProp>; required?: string[] };
  const properties: Record<string, Literal> = {};
  for (const [k, v] of Object.entries(j.properties ?? {})) properties[k] = literalOf(k, v);
  return { type: "object", required: [...(j.required ?? [])], properties };
}

const CONFIRM_PARAM: Literal = {
  type: "string",
  description: "The confirmation id this tool's previous answer gave (needs_confirm), only after the owner's clear yes to the read-back, with the very same other arguments. Never made up.",
};

/** What a voice call adds to a write's description. */
const WRITE_NOTE = `In this call a write takes two steps: call it first without \`confirm\`: nothing is posted, the answer's \`spoken\` is the read-back and it has needs_confirm and a \`confirm\` id; read the read-back to the owner and wait for a clear yes; then call it again with exactly the same arguments plus \`confirm\`. On a no, a doubt or a change, call cancel_write with that \`confirm\` (and start again with the new words). In a call a text is ${VOICE_LIMITS.textChars.toLocaleString("en")} characters at most.`;

/** The call's own tool: the owner's no to a write read back. */
const CANCEL_WRITE: Omit<ToolConfig, "type" | "expects_response" | "response_timeout_secs"> = {
  name: "cancel_write",
  description:
    "The owner said no (or hesitated, or wants other words) to a write read back by reply_thread or create_task: drop it, nothing is posted. `confirm`: the id that write's answer gave. Returns `spoken` (French, to read aloud as it is).",
  parameters: { type: "object", required: ["confirm"], properties: { confirm: { type: "string", description: "The confirmation id of the write read back (its answer's `confirm`)." } } },
};

/** How long the agent waits for a tool's answer (the page asks this server, which reads its database). */
export const TOOL_TIMEOUT_SECONDS = 20;

/** Every client tool of a call, in CALL_TOOLS' order: the list the agent gets and the page registers. */
export function callToolConfigs(): ToolConfig[] {
  return CALL_TOOLS.map((name): ToolConfig => {
    const base = { type: "client" as const, expects_response: true, response_timeout_secs: TOOL_TIMEOUT_SECONDS };
    if (name === "cancel_write") return { ...base, ...CANCEL_WRITE };
    const tool = name as ToolName;
    const params = paramsOf(TOOL_INPUTS[tool]);
    const write = WRITE_TOOLS.includes(tool);
    if (write) params.properties.confirm = CONFIRM_PARAM;
    return { ...base, name, description: write ? `${TOOL_META[tool].description} ${WRITE_NOTE}` : TOOL_META[tool].description, parameters: params };
  });
}
