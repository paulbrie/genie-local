// For the tests only (parse.test.ts, rollup.test.ts): stand-in records as each source writes them. Not a test file itself (the
// runner takes *.test.ts), and nothing in the app imports it.

/** An assistant entry as Claude Code writes it: one content block a line, the answer's usage on each. */
export function claudeLine(o: { id: string; model?: string; ts: string; input?: number; output?: number; read?: number; write?: number; write1h?: number; agentId?: string; sessionId?: string; cwd?: string; block?: unknown }): string {
  return JSON.stringify({
    parentUuid: "p",
    isSidechain: !!o.agentId,
    ...(o.agentId ? { agentId: o.agentId } : {}),
    sessionId: o.sessionId ?? "11111111-2222-3333-4444-555555555555",
    cwd: o.cwd ?? "/opt/project",
    type: "assistant",
    uuid: `u-${o.id}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: o.ts,
    requestId: `req_${o.id}`,
    message: {
      id: o.id,
      type: "message",
      role: "assistant",
      model: o.model ?? "claude-opus-5-5",
      content: [o.block ?? { type: "text", text: "a usage line, with words that say usage and assistant" }],
      stop_reason: null,
      usage: {
        input_tokens: o.input ?? 0,
        output_tokens: o.output ?? 0,
        cache_read_input_tokens: o.read ?? 0,
        cache_creation_input_tokens: o.write ?? 0,
        cache_creation: { ephemeral_5m_input_tokens: (o.write ?? 0) - (o.write1h ?? 0), ephemeral_1h_input_tokens: o.write1h ?? 0 },
      },
    },
  });
}
