import "server-only";

import { promises as fs } from "node:fs";
import path from "node:path";

import { genieServices, parseMcpResponse, toolAnswer, toolCallBody, type GenieService } from "@/lib/genie-mcp-core";

/** The repo, whose .mcp.json registers the box's Genie services (as src/lib/claude-memory.ts). */
const REPO = process.env.ADMIN_REPO || "/opt/project";
const TIMEOUT_MS = 20_000;

/** Why a call to Genie couldn't be made or wasn't accepted: shown to the person as it is. */
export class GenieError extends Error {}

let nextId = 1;

/** The box's Genie services from /opt/project/.mcp.json, read each time (the token may be edited in place). */
export async function listGenieServices(): Promise<Record<string, GenieService>> {
  const text = await fs.readFile(path.join(REPO, ".mcp.json"), "utf8").catch(() => null);
  return genieServices(text);
}

/** Whether the box can reach Genie's `service` ("tracker", "notify"…): registered in .mcp.json with a real token. */
export async function hasGenieService(service: string): Promise<boolean> {
  return service in (await listGenieServices());
}

/**
 * Calls the tool `name` of Genie's `service` with `args` (an MCP tools/call over HTTP, the box's token as bearer) and
 * returns what it answered. GenieError when the service isn't set up on this box, doesn't answer, or refuses.
 */
export async function callGenieTool(service: string, name: string, args: Record<string, unknown>): Promise<string> {
  const svc = (await listGenieServices())[service];
  if (!svc) throw new GenieError(`Genie's ${service} isn't set up on this server (no genie-${service} in /opt/project/.mcp.json).`);
  const id = nextId++;
  let res: Response;
  try {
    res = await fetch(svc.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${svc.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(toolCallBody(id, name, args)),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new GenieError(`Genie's ${service} didn't answer (${e instanceof Error ? e.message : String(e)}).`);
  }
  const text = await res.text();
  if (!res.ok) throw new GenieError(`Genie's ${service} answered ${res.status}${res.status === 401 || res.status === 403 ? ": the box's token isn't accepted" : ""}.`);
  const msg = parseMcpResponse(text, id);
  if (!msg) throw new GenieError(`Genie's ${service} sent back nothing readable.`);
  if (msg.error) throw new GenieError(`Genie's ${service}: ${msg.error.message ?? `error ${msg.error.code}`}`);
  const answer = toolAnswer(msg.result);
  if (answer.isError) throw new GenieError(`Genie's ${service}: ${answer.text || "the tool refused"}`);
  return answer.text;
}
