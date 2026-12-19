import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { argsKey, callExpiry, callLive, canonicalJson, capRefusal, standInAllowed, voiceCallOn, voiceOwnerRefusal, VOICE_LIMITS, VoiceConfirms } from "./core";
import { ELEVENLABS_NO_AGENT, ELEVENLABS_NOT_CONFIGURED, elevenLabsProvider, pickProvider, standInProvider, VoiceNotConfigured } from "./provider";

// The voice call's pure rules: the switches, who may call, the caps, a write's confirmation; and the providers.

const OWNER = "paul@example.com";
const CAPS = { dailyCapMinutes: 30, monthlyCapMinutes: 700 };

describe("the switches", () => {
  it("VOICE_CALL=on lets calls be; the stand-in only with VOICE_STAND_IN=1 and never in production", () => {
    assert.equal(voiceCallOn({ VOICE_CALL: "on" }), true);
    for (const v of [undefined, "", "1", "ON", "true"]) assert.equal(voiceCallOn({ VOICE_CALL: v }), false, String(v));
    assert.equal(standInAllowed({ VOICE_STAND_IN: "1", NODE_ENV: "development" }), true);
    assert.equal(standInAllowed({ VOICE_STAND_IN: "1" }), true);
    assert.equal(standInAllowed({ VOICE_STAND_IN: "1", NODE_ENV: "production" }), false);
    assert.equal(standInAllowed({ VOICE_STAND_IN: "true", NODE_ENV: "development" }), false);
  });

  it("the provider: a key kept means ElevenLabs (configured once an agent is kept too); else the stand-in where allowed; else not configured", async () => {
    const dev = { VOICE_CALL: "on", VOICE_STAND_IN: "1", NODE_ENV: "development" };
    const none = { keySet: false, agentId: null };
    assert.equal(pickProvider(dev, none), standInProvider);
    assert.deepEqual(await standInProvider.mint({ id: 1, ownerEmail: OWNER, expiresAt: new Date() }), { kind: "stand-in" });
    const logs: string[] = [];
    const prod = pickProvider({ ...dev, NODE_ENV: "production" }, none, (l) => logs.push(l));
    assert.equal(prod.name, "elevenlabs");
    assert.deepEqual(prod.configured(), { ok: false, why: ELEVENLABS_NOT_CONFIGURED });
    assert.match(logs[0], /ignored in production/);
    const el = { key: async () => "sk_x", base: "http://127.0.0.1:9", transport: "webrtc" as const };
    const keyed = pickProvider(dev, { keySet: true, agentId: "agent_1" }, () => {}, el);
    assert.equal(keyed.name, "elevenlabs", "a kept key wins over the stand-in");
    assert.deepEqual(keyed.configured(), { ok: true });
    assert.deepEqual(pickProvider(dev, { keySet: true, agentId: null }, () => {}, el).configured(), { ok: false, why: ELEVENLABS_NO_AGENT });
    await assert.rejects(elevenLabsProvider(none).mint({ id: 1, ownerEmail: OWNER, expiresAt: new Date() }), VoiceNotConfigured);
  });
});

describe("who may call", () => {
  it("the connector's owner, by a Genie session, an enabled admin now; each refusal in words", () => {
    const admin = { enabled: true, admin: true };
    assert.equal(voiceOwnerRefusal({ subject: `user:${OWNER}` }, OWNER, admin), null);
    assert.equal(voiceOwnerRefusal({ subject: "user:Paul@Example.com" }, " PAUL@example.com ", admin), null);
    assert.match(voiceOwnerRefusal(null, OWNER, admin)!, /Sign in/);
    assert.match(voiceOwnerRefusal({ subject: `user:${OWNER}` }, null, admin)!, /no owner is set/);
    assert.match(voiceOwnerRefusal({ subject: "admin" }, OWNER, admin)!, /shared password login/);
    assert.match(voiceOwnerRefusal({ subject: "user:ana@example.com" }, OWNER, admin)!, /owner only/);
    for (const a of [null, { enabled: false, admin: true }, { enabled: true, admin: false }]) assert.match(voiceOwnerRefusal({ subject: `user:${OWNER}` }, OWNER, a)!, /isn't an enabled admin/);
  });
});

describe("the caps", () => {
  it("refused once the day's or the month's minutes are used; a call ends at 15 minutes or what is left, a minute at least", () => {
    assert.equal(capRefusal({ daySeconds: 29 * 60, monthSeconds: 0 }, CAPS), null);
    assert.match(capRefusal({ daySeconds: 30 * 60, monthSeconds: 0 }, CAPS)!, /day's voice time is used up \(30 minutes in 24 hours\)/);
    assert.match(capRefusal({ daySeconds: 0, monthSeconds: 700 * 60 }, CAPS)!, /month's voice time is used up \(700 minutes in 30 days\)/);
    const now = new Date("2026-12-19T10:00:00Z");
    const after = (u: { daySeconds: number; monthSeconds: number }) => (callExpiry(now, u, CAPS).getTime() - now.getTime()) / 60_000;
    assert.equal(after({ daySeconds: 0, monthSeconds: 0 }), 15);
    assert.equal(after({ daySeconds: 25 * 60, monthSeconds: 0 }), 5);
    assert.equal(after({ daySeconds: 0, monthSeconds: 697 * 60 }), 3);
    assert.equal(after({ daySeconds: 29 * 60 + 50, monthSeconds: 0 }), 1);
    assert.equal(callLive({ endedAt: null, expiresAt: new Date(now.getTime() + 1) }, now), true);
    assert.equal(callLive({ endedAt: null, expiresAt: now }, now), false);
    assert.equal(callLive({ endedAt: now, expiresAt: new Date(now.getTime() + 60_000) }, now), false);
  });
});

describe("a write's confirmation", () => {
  it("the same arguments, however their keys came; others are others", () => {
    assert.equal(canonicalJson({ b: 1, a: [{ d: 2, c: null }] }), '{"a":[{"c":null,"d":2}],"b":1}');
    assert.equal(canonicalJson({ a: 1, b: undefined }), '{"a":1}');
    assert.equal(argsKey("reply_thread", { thread: "T-1", text: "Oui." }), argsKey("reply_thread", { text: "Oui.", thread: "T-1" }));
    assert.notEqual(argsKey("reply_thread", { thread: "T-1", text: "Oui." }), argsKey("reply_thread", { thread: "T-1", text: "Oui !" }));
    assert.notEqual(argsKey("reply_thread", { thread: 1 }), argsKey("reply_thread", { thread: "1" }));
    assert.notEqual(argsKey("reply_thread", {}), argsKey("create_task", {}));
  });

  it("bound to its call, owner, tool and arguments; 2 minutes; once; dropped by a no or the call's end", () => {
    let now = 1_000_000;
    const c = new VoiceConfirms(() => now);
    const w = { callId: 1, owner: OWNER, tool: "reply_thread", args: { thread: "T-1", text: "Oui." } };
    const h = c.hold(w);
    assert.match(h.id, /^vcc_[A-Za-z0-9_-]{22}$/);
    assert.equal(h.expiresAt.getTime(), now + VOICE_LIMITS.confirmMs);
    assert.deepEqual(c.take(h.id, { ...w, owner: OWNER.toUpperCase() }), { kind: "ok" });
    assert.deepEqual(c.take(h.id, { ...w, args: { thread: "T-1", text: "Non." } }), { kind: "mismatch" });
    assert.deepEqual(c.take(h.id, { ...w, tool: "create_task" }), { kind: "mismatch" });
    assert.deepEqual(c.take(h.id, { ...w, callId: 2 }), { kind: "unknown" });
    assert.deepEqual(c.take(h.id, { ...w, owner: "ana@example.com" }), { kind: "unknown" });
    assert.deepEqual(c.take("vcc_nope", w), { kind: "unknown" });
    c.markUsed(h.id);
    assert.deepEqual(c.take(h.id, w), { kind: "used" });
    now += VOICE_LIMITS.confirmMs;
    assert.deepEqual(c.take(h.id, w), { kind: "expired" });
    assert.deepEqual(c.take(h.id, w), { kind: "unknown" }, "gone once expired");
    const n = c.hold(w);
    assert.equal(c.drop(n.id, 2), null, "another call's no drops nothing");
    assert.deepEqual(c.drop(n.id, 1), { tool: "reply_thread" });
    assert.deepEqual(c.take(n.id, w), { kind: "unknown" });
    const a = c.hold(w);
    const b = c.hold({ ...w, callId: 2 });
    c.dropCall(1);
    assert.deepEqual([c.take(a.id, w).kind, c.take(b.id, { ...w, callId: 2 }).kind], ["unknown", "ok"]);
  });

  it("at most 200 kept, the oldest going first", () => {
    const c = new VoiceConfirms(() => 0);
    const w = { callId: 1, owner: OWNER, tool: "reply_thread", args: {} };
    const first = c.hold(w);
    for (let i = 0; i < VOICE_LIMITS.confirmsKept; i++) c.hold(w);
    assert.deepEqual(c.take(first.id, w), { kind: "unknown" });
  });
});
