import "server-only";

import { promises as fs } from "node:fs";
import path from "node:path";

import { genieServices, isUnknownTool, parseMcpResponse, toolAnswer, toolCallBody, type GenieService } from "@/lib/genie-mcp-core";

/** The repo, whose .mcp.json registers the box's Genie services (as src/lib/claude-memory.ts). */
const REPO = process.env.ADMIN_REPO || "/opt/project";
const TIMEOUT_MS = 20_000;

/** What kind of failure a GenieError is, for a caller that words it itself (src/lib/mail-requests). */
export type GenieErrorKind = "not_set_up" | "timeout" | "unreachable" | "unauthorized" | "http" | "unreadable" | "unknown_tool" | "rpc" | "refused";

/** Why a call to Genie couldn't be made or wasn't accepted: shown to the person as it is. */
export class GenieError extends Error {
  constructor(
    message: string,
    public kind: GenieErrorKind = "rpc",
  ) {
    super(message);
  }
}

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

/** A tool's whole answer: its text, its structuredContent (null when it sent none) and whether it called it an error. */
export type GenieAnswer = { text: string; structured: Record<string, unknown> | null; isError: boolean };

/**
 * Calls the tool `name` of Genie's `service` with `args` (an MCP tools/call over HTTP, the box's token as bearer; the
 * answer a JSON body or an event stream) and returns its whole answer, an error the tool answered included.
 * GenieError (with its `kind`) when the service isn't set up on this box, doesn't answer, refuses the call, or
 * doesn't know the tool (`unknown_tool`: a manager from before it).
 */
export async function callGenieToolResult(service: string, name: string, args: Record<string, unknown>, opts: { timeoutMs?: number } = {}): Promise<GenieAnswer> {
  const svc = (await listGenieServices())[service];
  if (!svc) throw new GenieError(`Genie's ${service} isn't set up on this server (no genie-${service} in /opt/project/.mcp.json).`, "not_set_up");
  const id = nextId++;
  let res: Response;
  let text: string;
  try {
    res = await fetch(svc.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${svc.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(toolCallBody(id, name, args)),
      signal: AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS),
    });
    text = await res.text();
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    throw new GenieError(`Genie's ${service} didn't answer (${e instanceof Error ? e.message : String(e)}).`, timedOut ? "timeout" : "unreachable");
  }
  if (!res.ok) {
    const denied = res.status === 401 || res.status === 403;
    throw new GenieError(`Genie's ${service} answered ${res.status}${denied ? ": the box's token isn't accepted" : ""}.`, denied ? "unauthorized" : "http");
  }
  const msg = parseMcpResponse(text, id);
  if (!msg) throw new GenieError(`Genie's ${service} sent back nothing readable.`, "unreadable");
  if (msg.error) throw new GenieError(`Genie's ${service}: ${msg.error.message ?? `error ${msg.error.code}`}`, isUnknownTool(msg.error) ? "unknown_tool" : "rpc");
  const answer = toolAnswer(msg.result);
  if (answer.isError && isUnknownTool(null, answer.text)) throw new GenieError(`Genie's ${service}: ${answer.text}`, "unknown_tool");
  return { text: answer.text, structured: answer.structured, isError: answer.isError };
}

/**
 * Calls the tool `name` of Genie's `service` with `args` (an MCP tools/call over HTTP, the box's token as bearer) and
 * returns what it answered. GenieError when the service isn't set up on this box, doesn't answer, or refuses.
 */
export async function callGenieTool(service: string, name: string, args: Record<string, unknown>): Promise<string> {
  const answer = await callGenieToolResult(service, name, args);
  if (answer.isError) throw new GenieError(`Genie's ${service}: ${answer.text || "the tool refused"}`, "refused");
  return answer.text;
}
