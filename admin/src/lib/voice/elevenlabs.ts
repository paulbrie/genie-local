// ElevenLabs' REST API, the few calls the voice call makes (elevenlabs.test.ts runs them against a fake of the API on
// the loopback): a conversation token (WebRTC) or a signed URL (WebSocket) for one call, the agent and its client
// tools for `npm run voice -- agent plan|apply`, and their list of conversations for `voice status`. The key goes in
// `xi-api-key` and nowhere else: never in a URL, a log line or an error (failures are elevenlabs-core.ts' words);
// redirects are refused, so it never follows one elsewhere. No "server-only": the CLI uses it too. Endpoints as their
// API reference and generated client (@elevenlabs/elevenlabs-js 2.85.0) give them, 2026-12-19.

import { failureKind, failureWords, validationDetail, type FailureKind, type LiveTool, type TheirConversation, type ToolConfig } from "./elevenlabs-core";

export class ElevenLabsError extends Error {
  constructor(
    readonly kind: FailureKind,
    readonly status: number | null,
    message: string,
    /** a validation's own message (422), masked: for the CLI */
    readonly detail: string | null = null,
  ) {
    super(message);
  }
}

export type ElevenLabsClient = ReturnType<typeof elevenLabs>;

export function elevenLabs(o: { key: string; base: string; fetch?: typeof fetch; timeoutMs?: number }) {
  const f = o.fetch ?? fetch;
  const timeoutMs = o.timeoutMs ?? 10_000;

  async function request<T>(method: "GET" | "POST" | "PATCH", path: string, what: string, body?: unknown, opts: { notFound?: "null" } = {}): Promise<T> {
    let res: Response;
    try {
      res = await f(`${o.base}${path}`, {
        method,
        headers: { "xi-api-key": o.key, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        cache: "no-store",
      });
    } catch (e) {
      const timeout = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      throw new ElevenLabsError(timeout ? "timeout" : "network", null, failureWords(timeout ? "timeout" : "network", null, what));
    }
    const text = await res.text().catch(() => "");
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (res.status === 404 && opts.notFound === "null") return null as T;
    if (!res.ok) {
      const kind = failureKind(res.status);
      throw new ElevenLabsError(kind, res.status, failureWords(kind, res.status, what), kind === "invalid" ? validationDetail(json, o.key) : null);
    }
    if (json === null || typeof json !== "object") throw new ElevenLabsError("other", res.status, `ElevenLabs answered something other than JSON while ${what}.`);
    return json as T;
  }

  const q = (v: string) => encodeURIComponent(v);

  return {
    /** GET /v1/convai/conversation/token?agent_id=…: a WebRTC conversation token for one call of the private agent. */
    async conversationToken(agentId: string): Promise<{ token: string; conversationId: string | null }> {
      const r = await request<{ token?: unknown; conversation_id?: unknown }>("GET", `/v1/convai/conversation/token?agent_id=${q(agentId)}`, "getting a conversation token");
      if (typeof r.token !== "string" || !r.token) throw new ElevenLabsError("other", 200, "ElevenLabs answered without a conversation token.");
      return { token: r.token, conversationId: typeof r.conversation_id === "string" ? r.conversation_id : null };
    },

    /** GET /v1/convai/conversation/get-signed-url?agent_id=…: a WebSocket URL for one call (it must start within 15 minutes). */
    async signedUrl(agentId: string): Promise<{ signedUrl: string }> {
      const r = await request<{ signed_url?: unknown }>("GET", `/v1/convai/conversation/get-signed-url?agent_id=${q(agentId)}`, "getting a signed URL");
      if (typeof r.signed_url !== "string" || !/^wss?:\/\//.test(r.signed_url)) throw new ElevenLabsError("other", 200, "ElevenLabs answered without a usable signed URL.");
      return { signedUrl: r.signed_url };
    },

    /** GET /v1/convai/agents/<id>, or null when they don't know it. */
    getAgent: (id: string) => request<Record<string, unknown> | null>("GET", `/v1/convai/agents/${q(id)}`, "reading the agent", undefined, { notFound: "null" }),

    /** POST /v1/convai/agents/create: its id. */
    async createAgent(body: Record<string, unknown>): Promise<string> {
      const r = await request<{ agent_id?: unknown }>("POST", "/v1/convai/agents/create", "making the agent", body);
      if (typeof r.agent_id !== "string" || !r.agent_id) throw new ElevenLabsError("other", 200, "ElevenLabs made the agent but gave no id.");
      return r.agent_id;
    },

    /** PATCH /v1/convai/agents/<id>. */
    patchAgent: async (id: string, body: Record<string, unknown>) => void (await request("PATCH", `/v1/convai/agents/${q(id)}`, "updating the agent", body)),

    /** GET /v1/convai/tools/<id>, or null. */
    async getTool(id: string): Promise<LiveTool | null> {
      const r = await request<{ id?: unknown; tool_config?: unknown } | null>("GET", `/v1/convai/tools/${q(id)}`, "reading a tool", undefined, { notFound: "null" });
      if (!r) return null;
      return { id: typeof r.id === "string" ? r.id : id, tool_config: (r.tool_config ?? {}) as Record<string, unknown> };
    },

    /** POST /v1/convai/tools: its id. */
    async createTool(config: ToolConfig): Promise<string> {
      const r = await request<{ id?: unknown }>("POST", "/v1/convai/tools", `making the tool ${config.name}`, { tool_config: config });
      if (typeof r.id !== "string" || !r.id) throw new ElevenLabsError("other", 200, `ElevenLabs made the tool ${config.name} but gave no id.`);
      return r.id;
    },

    /** PATCH /v1/convai/tools/<id>. */
    patchTool: async (id: string, config: ToolConfig) => void (await request("PATCH", `/v1/convai/tools/${q(id)}`, `updating the tool ${config.name}`, { tool_config: config })),

    /**
     * GET /v1/convai/conversations?agent_id=…&call_start_after_unix=…&summary_mode=exclude: the agent's conversations
     * since then (no transcript, no summary), at most `pages` pages of 100; `capped` when there were more.
     */
    async conversations(agentId: string, sinceSecs: number, pages = 5): Promise<{ list: TheirConversation[]; capped: boolean }> {
      const list: TheirConversation[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < pages; i++) {
        const path: string = `/v1/convai/conversations?agent_id=${q(agentId)}&call_start_after_unix=${Math.floor(sinceSecs)}&page_size=100&summary_mode=exclude${cursor ? `&cursor=${q(cursor)}` : ""}`;
        const r: { conversations?: unknown; next_cursor?: unknown; has_more?: unknown } = await request("GET", path, "reading the agent's conversations");
        if (Array.isArray(r.conversations)) list.push(...(r.conversations as TheirConversation[]));
        if (r.has_more !== true || typeof r.next_cursor !== "string" || !r.next_cursor) return { list, capped: false };
        cursor = r.next_cursor;
      }
      return { list, capped: true };
    },
  };
}
