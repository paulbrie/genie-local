// A fake of ElevenLabs' REST API on this machine's loopback, for the tests (elevenlabs.test.ts, agent-apply.test.ts,
// cli.test.ts) and a test instance's browser run (ELEVENLABS_API_BASE): the calls the voice call makes and nothing
// else, with their paths, the key in `xi-api-key`, their 401 for a wrong key, and failures on demand. It keeps every
// request it got (the key it carried, never logged) so a test can say what was sent, and that nothing was. Not their
// behaviour beyond the shapes their API reference gives (2026-12-19): no validation of the agent's settings. A tool is
// kept as they keep one (`theirTool`, read from their API on 2026-12-20): their own settings and the parameters'
// fields filled in at their defaults, so a plan compares what they really give back.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { TheirConversation } from "./elevenlabs-core";

export type FakeRequest = { method: string; path: string; key: string | null; body: unknown; origin: string | null };

export type FakeElevenLabs = {
  base: string;
  requests: FakeRequest[];
  agents: Map<string, Record<string, unknown>>;
  tools: Map<string, { id: string; tool_config: Record<string, unknown> }>;
  conversations: TheirConversation[];
  /** the next requests whose path matches answer this instead (each used once) */
  failNext(path: RegExp, status: number, body?: unknown): void;
  /** answer nothing for this long first (a timeout) */
  delayMs: number;
  /** what get-signed-url answers (a fake conversation server's address, for a browser run) */
  signedUrl: string;
  /** the writes it got (POST and PATCH) */
  writes(): FakeRequest[];
  close(): Promise<void>;
};

/**
 * A schema node as they give it back: every field they have filled in at its default, what was sent kept over it. Read
 * from their API on 2026-12-20 (GET /v1/convai/tools/<id> of the tools `agent apply` made): an object gains
 * description "", dynamic_variable "", is_omitted false; a literal gains enum null, is_system_provided false,
 * dynamic_variable "", allowed_values null, allowed_values_dynamic_variable "", constant_value "", is_omitted false.
 */
function theirNode(v: unknown): unknown {
  if (!v || typeof v !== "object" || Array.isArray(v)) return v;
  const n = v as Record<string, unknown>;
  const node = { description: "", dynamic_variable: "", is_omitted: false };
  if (n.type === "object") {
    const properties = Object.fromEntries(Object.entries((n.properties ?? {}) as Record<string, unknown>).map(([k, p]) => [k, theirNode(p)]));
    return { ...node, ...n, properties };
  }
  if (n.type === "array") return { ...node, ...n, items: theirNode(n.items) };
  return { ...node, enum: null, is_system_provided: false, allowed_values: null, allowed_values_dynamic_variable: "", constant_value: "", ...n };
}

/** A client tool as they give it back: their settings for it at their defaults, the parameters filled in as above. */
const theirTool = (c: Record<string, unknown>): Record<string, unknown> => ({
  disable_interruptions: false,
  interruption_mode: "allow",
  force_pre_tool_speech: false,
  pre_tool_speech: "auto",
  assignments: [],
  tool_call_sound: null,
  tool_call_sound_behavior: "auto",
  tool_error_handling_mode: "auto",
  large_result_handling: { enabled: true, max_text_result_length: null, max_voice_result_length: null },
  dynamic_variables: { dynamic_variable_placeholders: {} },
  execution_mode: "immediate",
  ...structuredClone(c),
  ...(c.parameters === undefined ? {} : { parameters: theirNode(structuredClone(c.parameters)) }),
});

const merge = (a: unknown, b: unknown): unknown => {
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const out: Record<string, unknown> = { ...(a as Record<string, unknown>) };
    for (const [k, v] of Object.entries(b as Record<string, unknown>)) out[k] = merge(out[k], v);
    return out;
  }
  return structuredClone(b);
};

export async function fakeElevenLabs(o: { key: string; signedUrl?: string }): Promise<FakeElevenLabs> {
  const fails: { path: RegExp; status: number; body: unknown }[] = [];
  let n = 0;
  const fake: FakeElevenLabs = {
    base: "",
    requests: [],
    agents: new Map(),
    tools: new Map(),
    conversations: [],
    failNext: (path, status, body) => void fails.push({ path, status, body: body ?? { detail: { status: "error", message: `fake ${status}` } } }),
    delayMs: 0,
    signedUrl: o.signedUrl ?? "wss://fake.invalid/v1/convai/conversation?conversation_signature=sig",
    writes: () => fake.requests.filter((r) => r.method !== "GET"),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    const url = new URL(req.url ?? "/", "http://fake");
    const key = typeof req.headers["xi-api-key"] === "string" ? req.headers["xi-api-key"] : null;
    fake.requests.push({ method: req.method ?? "GET", path: `${url.pathname}${url.search}`, key, body, origin: typeof req.headers.origin === "string" ? req.headers.origin : null });
    if (fake.delayMs) await new Promise((r) => setTimeout(r, fake.delayMs));
    const fail = fails.findIndex((f) => f.path.test(url.pathname));
    if (fail >= 0) {
      const f = fails.splice(fail, 1)[0];
      return send(res, f.status, f.body);
    }
    if (key !== o.key) return send(res, 401, { detail: { status: "invalid_api_key", message: "Invalid API key" } });
    const m = req.method;
    const p = url.pathname;
    const agentOf = (id: string | null) => (id ? fake.agents.get(id) : undefined);
    if (m === "GET" && p === "/v1/convai/conversation/token") {
      if (!agentOf(url.searchParams.get("agent_id"))) return send(res, 404, { detail: { status: "agent_not_found", message: "Agent not found" } });
      n++;
      return send(res, 200, { token: `fake-token-${n}`, conversation_id: `conv_fake${n}` });
    }
    if (m === "GET" && p === "/v1/convai/conversation/get-signed-url") {
      if (!agentOf(url.searchParams.get("agent_id"))) return send(res, 404, { detail: { status: "agent_not_found", message: "Agent not found" } });
      return send(res, 200, { signed_url: fake.signedUrl });
    }
    if (m === "POST" && p === "/v1/convai/agents/create") {
      const id = `agent_fake${++n}`;
      fake.agents.set(id, { ...(body as Record<string, unknown>), agent_id: id });
      return send(res, 200, { agent_id: id });
    }
    let r = /^\/v1\/convai\/agents\/([\w-]+)$/.exec(p);
    if (r) {
      const a = fake.agents.get(r[1]);
      if (!a) return send(res, 404, { detail: { status: "not_found", message: "Agent not found" } });
      if (m === "GET") return send(res, 200, a);
      if (m === "PATCH") {
        fake.agents.set(r[1], merge(a, body) as Record<string, unknown>);
        return send(res, 200, fake.agents.get(r[1]));
      }
    }
    if (m === "POST" && p === "/v1/convai/tools") {
      const id = `tool_fake${++n}`;
      const t = { id, tool_config: theirTool((body as { tool_config: Record<string, unknown> }).tool_config) };
      fake.tools.set(id, t);
      return send(res, 200, t);
    }
    r = /^\/v1\/convai\/tools\/([\w-]+)$/.exec(p);
    if (r) {
      const t = fake.tools.get(r[1]);
      if (!t) return send(res, 404, { detail: { status: "not_found", message: "Tool not found" } });
      if (m === "GET") return send(res, 200, t);
      if (m === "PATCH") {
        t.tool_config = theirTool((body as { tool_config: Record<string, unknown> }).tool_config);
        return send(res, 200, t);
      }
    }
    if (m === "GET" && p === "/v1/convai/conversations") {
      const after = Number(url.searchParams.get("call_start_after_unix") ?? 0);
      const list = fake.conversations.filter((c) => (c.start_time_unix_secs ?? 0) > after);
      return send(res, 200, { conversations: list, has_more: false, next_cursor: null });
    }
    return send(res, 404, { detail: "Not Found" });
  }

  const server = createServer((req, res) => void handle(req, res).catch(() => send(res, 500, { detail: "fake failed" })));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  fake.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}
