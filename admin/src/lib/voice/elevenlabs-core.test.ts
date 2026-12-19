import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  changeLine,
  ELEVENLABS_API,
  elevenLabsBase,
  failureKind,
  failureWords,
  fieldChanges,
  keyShapeRefusal,
  theirUsage,
  toolPlans,
  transportOf,
  validationDetail,
  type ToolConfig,
} from "./elevenlabs-core";

// ElevenLabs for the voice call, pure: the API's base, a key's shape, failures in words, their count of minutes, and
// the agent's plan.

const KEY = "sk_0123456789abcdef0123456789abcdef0123456789abcdef";

describe("where their API is", () => {
  it("api.elevenlabs.io; a fake on the loopback only outside production; anything else ignored and said", () => {
    const logs: string[] = [];
    const log = (l: string) => logs.push(l);
    assert.equal(elevenLabsBase({}, log), ELEVENLABS_API);
    assert.equal(elevenLabsBase({ ELEVENLABS_API_BASE: "http://127.0.0.1:4555/x" }, log), "http://127.0.0.1:4555");
    assert.equal(elevenLabsBase({ ELEVENLABS_API_BASE: "http://localhost:4555" }, log), "http://localhost:4555");
    assert.equal(logs.length, 0);
    assert.equal(elevenLabsBase({ ELEVENLABS_API_BASE: "http://127.0.0.1:4555", NODE_ENV: "production" }, log), ELEVENLABS_API);
    assert.equal(elevenLabsBase({ ELEVENLABS_API_BASE: "https://evil.example.com" }, log), ELEVENLABS_API);
    assert.equal(elevenLabsBase({ ELEVENLABS_API_BASE: "http://user:pw@127.0.0.1:1" }, log), ELEVENLABS_API);
    assert.equal(logs.length, 3);
  });

  it("WebRTC unless VOICE_TRANSPORT=websocket", () => {
    assert.equal(transportOf({}), "webrtc");
    assert.equal(transportOf({ VOICE_TRANSPORT: "WebSocket " }), "websocket");
    assert.equal(transportOf({ VOICE_TRANSPORT: "carrier pigeon" }), "webrtc");
  });
});

describe("a key's shape", () => {
  it("their sk_ keys and older hex ones pass; empty, spaced, short, long and odd ones are refused without quoting them", () => {
    assert.equal(keyShapeRefusal(KEY), null);
    assert.equal(keyShapeRefusal("0123456789abcdef0123456789abcdef"), null);
    for (const k of ["", "sk_abc def0123456789abcdef0123", "sk_short", "x".repeat(201), "sk_0123456789abcdef0123456789?!"]) {
      const r = keyShapeRefusal(k);
      assert.ok(r, k);
      if (k.length > 3) assert.ok(!r.includes(k), "never the key itself");
    }
  });
});

describe("failures in words", () => {
  it("each status a kind and a sentence naming what to do; never the key", () => {
    assert.deepEqual([401, 403, 404, 422, 400, 429, 500, 503, 418].map(failureKind), ["key", "forbidden", "not_found", "invalid", "invalid", "limited", "down", "down", "other"]);
    assert.match(failureWords("key", 401, "getting a conversation token"), /refused the key \(401\) while getting a conversation token.*key set/);
    assert.match(failureWords("limited", 429, "x"), /minutes or credits are used up \(429\)/);
    assert.match(failureWords("down", 500, "x"), /had a problem \(500\)/);
    assert.match(failureWords("timeout", null, "x"), /didn't answer in time/);
  });

  it("a validation's own message, cut, one line, the key masked; nothing else of a body", () => {
    assert.equal(validationDetail({ detail: [{ loc: ["body", "conversation_config", "agent", "prompt", "llm"], msg: "Input should be 'gpt-4o' or …" }] }, KEY), "body.conversation_config.agent.prompt.llm: Input should be 'gpt-4o' or …");
    assert.equal(validationDetail({ detail: { status: "x", message: `bad key ${KEY}\nnext line` } }, KEY), "bad key [the key] next line");
    assert.equal(validationDetail({ error: "no detail" }, KEY), null);
    assert.equal(validationDetail({ detail: "a".repeat(1000) }, KEY)!.length, 401);
  });
});

describe("their count of minutes", () => {
  it("the last 24 hours and 30 days from their list; credits and dollars summed when given", () => {
    const now = 1_800_000_000;
    const u = theirUsage(
      [
        { start_time_unix_secs: now - 60, call_duration_secs: 125, cost: 900, cost_fiat: 0.21 },
        { start_time_unix_secs: now - 2 * 86400, call_duration_secs: 300.4, cost: 2000 },
        { start_time_unix_secs: now - 40 * 86400, call_duration_secs: 999 },
        { call_duration_secs: 5 },
      ],
      now,
    );
    assert.deepEqual(u, { day: { calls: 1, seconds: 125 }, month: { calls: 2, seconds: 425 }, credits: 2900, usd: 0.21, capped: false });
    assert.deepEqual(theirUsage([], now, true), { day: { calls: 0, seconds: 0 }, month: { calls: 0, seconds: 0 }, credits: null, usd: null, capped: true });
  });
});

describe("the agent's plan", () => {
  it("only the settings we set, added or changed; theirs left alone; null as unset; long texts by length", () => {
    const desired = { conversation_config: { agent: { language: "fr", prompt: { llm: "claude-haiku-5-5", prompt: "p".repeat(500), tool_ids: ["a"] } } }, platform_settings: { privacy: { record_voice: false } } };
    const live = { conversation_config: { agent: { language: "en", prompt: { llm: "claude-haiku-5-5", prompt: "old", temperature: 0.4 } } }, platform_settings: { privacy: { record_voice: null } } };
    const c = fieldChanges(desired, live, ["conversation_config.agent.prompt.tool_ids"]);
    assert.deepEqual(
      c.map((x) => [x.path, x.kind]),
      [
        ["conversation_config.agent.language", "change"],
        ["conversation_config.agent.prompt.prompt", "change"],
        ["platform_settings.privacy.record_voice", "add"],
      ],
    );
    assert.equal(changeLine(c[1]), '  ~ conversation_config.agent.prompt.prompt: "old" → a text of 500 characters');
    assert.deepEqual(fieldChanges(desired, structuredClone(desired), ["conversation_config.agent.prompt.tool_ids"]), []);
    assert.equal(fieldChanges({ a: [1, 2] }, { a: [2, 1] }).length, 1, "an array is compared whole");
  });

  it("tools: made, updated with what changed, left, and one no longer wanted only taken off", () => {
    const t = (name: string, description = `${name} does it`): ToolConfig => ({ type: "client", name, description, parameters: { type: "object", required: [], properties: {} }, expects_response: true, response_timeout_secs: 20 });
    const plans = toolPlans(
      [t("a"), t("b"), t("c")],
      [
        { id: "id-b", tool_config: { ...t("b", "older words"), id: "ignored" } },
        { id: "id-c", tool_config: { ...t("c"), extra: "theirs" } },
        { id: "id-x", tool_config: t("x") },
      ],
    );
    assert.deepEqual(
      plans.map((p) => [p.name, p.action, p.id, p.changes]),
      [
        ["a", "create", null, []],
        ["b", "update", "id-b", ["description"]],
        ["c", "same", "id-c", []],
        ["x", "detach", "id-x", []],
      ],
    );
  });
});
