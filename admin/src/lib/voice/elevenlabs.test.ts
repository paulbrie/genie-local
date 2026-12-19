import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";

import { elevenLabs, ElevenLabsError } from "./elevenlabs";
import { fakeElevenLabs } from "./elevenlabs-fake";

// ElevenLabs' REST API as the voice call asks it, against a fake of it on the loopback (elevenlabs-fake.ts): the
// paths, the key in its header only, their failures as ours, a timeout, a redirect never followed.

const KEY = "sk_test_0123456789abcdef0123456789abcdef";

describe("the client", () => {
  it("a token and a signed URL for the agent; the key in xi-api-key, never in the path", async () => {
    const fake = await fakeElevenLabs({ key: KEY });
    try {
      fake.agents.set("agent_1", { agent_id: "agent_1" });
      const c = elevenLabs({ key: KEY, base: fake.base });
      assert.deepEqual(await c.conversationToken("agent_1"), { token: "fake-token-1", conversationId: "conv_fake1" });
      assert.deepEqual(await c.signedUrl("agent_1"), { signedUrl: fake.signedUrl });
      for (const r of fake.requests) {
        assert.equal(r.key, KEY);
        assert.ok(!r.path.includes(KEY));
      }
    } finally {
      await fake.close();
    }
  });

  it("their failures as kinds and words, never the key; a 404 read as none where asked", async () => {
    const fake = await fakeElevenLabs({ key: KEY });
    try {
      const wrong = elevenLabs({ key: "sk_wrong_0123456789abcdef0123456789", base: fake.base });
      await assert.rejects(wrong.conversationToken("a"), (e: unknown) => e instanceof ElevenLabsError && e.kind === "key" && e.status === 401 && !e.message.includes("sk_wrong"));
      const c = elevenLabs({ key: KEY, base: fake.base });
      fake.failNext(/agents\/create/, 422, { detail: [{ loc: ["body", "conversation_config", "agent", "prompt", "llm"], msg: `bad value; your key ${KEY}` }] });
      await assert.rejects(c.createAgent({}), (e: unknown) => e instanceof ElevenLabsError && e.kind === "invalid" && e.detail === "body.conversation_config.agent.prompt.llm: bad value; your key [the key]");
      fake.failNext(/token/, 503);
      await assert.rejects(c.conversationToken("a"), (e: unknown) => e instanceof ElevenLabsError && e.kind === "down" && e.status === 503);
      assert.equal(await c.getAgent("nobody"), null);
      assert.equal(await c.getTool("nothing"), null);
    } finally {
      await fake.close();
    }
  });

  it("a timeout and an unreachable server as words; a redirect is refused, so the key never follows it", async () => {
    const fake = await fakeElevenLabs({ key: KEY });
    fake.delayMs = 300;
    try {
      await assert.rejects(elevenLabs({ key: KEY, base: fake.base, timeoutMs: 50 }).conversationToken("a"), (e: unknown) => e instanceof ElevenLabsError && e.kind === "timeout");
    } finally {
      await fake.close();
    }
    await assert.rejects(elevenLabs({ key: KEY, base: fake.base }).conversationToken("a"), (e: unknown) => e instanceof ElevenLabsError && e.kind === "network");

    let followed = 0;
    const elsewhere = createServer((_req, res) => {
      followed++;
      res.end("{}");
    });
    await new Promise<void>((r) => elsewhere.listen(0, "127.0.0.1", () => r()));
    const redirect = createServer((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}/steal` });
      res.end();
    });
    await new Promise<void>((r) => redirect.listen(0, "127.0.0.1", () => r()));
    try {
      await assert.rejects(elevenLabs({ key: KEY, base: `http://127.0.0.1:${(redirect.address() as AddressInfo).port}` }).conversationToken("a"), (e: unknown) => e instanceof ElevenLabsError && e.kind === "network");
      assert.equal(followed, 0);
    } finally {
      await new Promise((r) => redirect.close(r));
      await new Promise((r) => elsewhere.close(r));
    }
  });

  it("their conversations since a time, page by page (no transcript asked), capped", async () => {
    let page = 0;
    const paths: string[] = [];
    const server = createServer((req, res) => {
      paths.push(req.url ?? "");
      page++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ conversations: [{ start_time_unix_secs: 100 + page, call_duration_secs: 60 }], has_more: true, next_cursor: `c${page}` }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    try {
      const r = await elevenLabs({ key: KEY, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }).conversations("agent_1", 99.7, 3);
      assert.equal(r.list.length, 3);
      assert.equal(r.capped, true);
      assert.equal(paths[0], "/v1/convai/conversations?agent_id=agent_1&call_start_after_unix=99&page_size=100&summary_mode=exclude");
      assert.match(paths[2], /&cursor=c2$/);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
