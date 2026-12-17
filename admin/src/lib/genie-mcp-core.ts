// Pure (tested): the box's Genie manager services as MCP servers over HTTP, as /opt/project/.mcp.json registers them
// (genie-mcp.ts calls them). Each `genie-<service>` entry there is `{ type: "http", url, headers: { Authorization:
// "Bearer <the box's token>" } }`, written by deploy/install.sh or the manager; the admin uses the same entries rather
// than a second copy of the token.

/** A Genie service the box can call: its MCP endpoint and the bearer token the manager gave the box. */
export type GenieService = { url: string; token: string };

/** The `genie-<name>` services of .mcp.json's text, by name ("tracker", "notify"…); {} for a file that isn't one. */
export function genieServices(text: string | null): Record<string, GenieService> {
  if (!text?.trim()) return {};
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return {};
  }
  const servers = (doc as { mcpServers?: unknown } | null)?.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return {};
  const out: Record<string, GenieService> = {};
  for (const [name, v] of Object.entries(servers as Record<string, unknown>)) {
    const m = /^genie-(.+)$/.exec(name);
    if (!m || !v || typeof v !== "object") continue;
    const { url, headers } = v as { url?: unknown; headers?: unknown };
    const auth = headers && typeof headers === "object" ? (headers as Record<string, unknown>).Authorization : undefined;
    const token = typeof auth === "string" ? /^Bearer\s+(\S+)$/.exec(auth)?.[1] : undefined;
    if (typeof url !== "string" || !/^https?:\/\//.test(url) || !token || token.startsWith("REPLACE_")) continue;
    out[m[1]] = { url, token };
  }
  return out;
}

/** The JSON-RPC body for a tool call. */
export function toolCallBody(id: number, name: string, args: Record<string, unknown>) {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } };
}

type RpcMessage = { id?: unknown; result?: unknown; error?: { code?: number; message?: string } };

/**
 * The JSON-RPC answer in an MCP HTTP response's text: a JSON body, or the `data:` lines of a text/event-stream (the
 * manager answers every POST as one), the message with `id` when several come. Null when there is none.
 */
export function parseMcpResponse(text: string, id?: number): RpcMessage | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const candidates: string[] = trimmed.startsWith("{") ? [trimmed] : trimmed.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
  const messages: RpcMessage[] = [];
  for (const c of candidates) {
    try {
      const m = JSON.parse(c);
      if (m && typeof m === "object") messages.push(m as RpcMessage);
    } catch {
      /* a keep-alive or a partial line */
    }
  }
  if (id !== undefined) {
    const mine = messages.find((m) => m.id === id);
    if (mine) return mine;
  }
  return messages.find((m) => "result" in m || "error" in m) ?? null;
}

/**
 * The text a tool answered with (its text contents joined), whether it called that an error, and its
 * `structuredContent` (an object; null when there is none, as from the older tools that answer text only).
 */
export function toolAnswer(result: unknown): { text: string; isError: boolean; structured: Record<string, unknown> | null } {
  const r = (result ?? {}) as { content?: unknown; isError?: unknown; structuredContent?: unknown };
  const content = Array.isArray(r.content) ? r.content : [];
  const text = content
    .map((c) => (c && typeof c === "object" && (c as { type?: unknown }).type === "text" ? String((c as { text?: unknown }).text ?? "") : ""))
    .filter(Boolean)
    .join("\n");
  const sc = r.structuredContent;
  const structured = sc && typeof sc === "object" && !Array.isArray(sc) ? (sc as Record<string, unknown>) : null;
  return { text, isError: r.isError === true, structured };
}

/**
 * Whether an answer says the tool doesn't exist: a manager from before it answers the JSON-RPC error -32602
 * "Unknown tool: <name>" (or, from inside a tool, the same words as an error text).
 */
export function isUnknownTool(error: { code?: number; message?: string } | null | undefined, text = ""): boolean {
  if (error && /\bunknown tool\b/i.test(error.message ?? "")) return true;
  return /^\s*unknown tool\b/i.test(text);
}
