import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { agentReply, callReducer, INITIAL_CALL, pendingOf, type CallState, type ToolRequest } from "./call-core";
import { clientToolsFor, DROPPED_WORDS, endOf, IncomingEvents, micErrorName, modeOf, pageNote, sessionOptions, startFailureWords, statusOf, StreamedReply } from "./elevenlabs-driver-core";

// The ElevenLabs driver's rules: what startSession gets, its callbacks as the panel's states, a dropped call, the tool
// call ids, and a write's two steps through the client tools as the SDK runs them (the route's answers given).

describe("startSession's options", () => {
  it("the token over WebRTC or the signed URL over WebSocket; the language as the only override; no wake lock of the SDK's", () => {
    assert.deepEqual(sessionOptions({ kind: "elevenlabs", transport: "webrtc", conversationToken: "tok" }, "fr"), {
      overrides: { agent: { language: "fr" } },
      useWakeLock: false,
      conversationToken: "tok",
      connectionType: "webrtc",
    });
    assert.deepEqual(sessionOptions({ kind: "elevenlabs", transport: "websocket", signedUrl: "wss://x/y?s=1" }, "en"), {
      overrides: { agent: { language: "en" } },
      useWakeLock: false,
      signedUrl: "wss://x/y?s=1",
      connectionType: "websocket",
    });
  });
});

describe("its callbacks as the panel's states", () => {
  it("status and mode", () => {
    assert.deepEqual(["connecting", "connected", "disconnecting", "disconnected"].map(statusOf), ["connecting", "listening", null, null]);
    assert.deepEqual(["speaking", "listening"].map(modeOf), ["speaking", "listening"]);
  });

  it("a disconnection: ours, the agent's goodbye, its time limit, a drop", () => {
    assert.deepEqual(endOf({ reason: "user" }), { kind: "ours" });
    assert.deepEqual(endOf({ reason: "agent", context: { type: "close" } }), { kind: "ended", how: "ended", why: "agent_ended" });
    assert.deepEqual(endOf({ reason: "error", message: "x", context: { type: "max_duration_exceeded" } }), { kind: "ended", how: "expired", why: "max_duration" });
    assert.deepEqual(endOf({ reason: "agent", context: { type: "close", reason: "Maximum duration exceeded" } }), { kind: "ended", how: "expired", why: "max_duration" });
    assert.deepEqual(endOf({ reason: "error", message: "The connection was closed by the server.", context: { type: "close", code: 1006 } }), { kind: "error", words: DROPPED_WORDS, why: "connection_lost" });
    assert.match(DROPPED_WORDS, /Call again/);
  });

  it("a start that failed, in words (their message cut and cleaned); a microphone's failure known by its name", () => {
    assert.equal(startFailureWords(new Error("Connection closed unexpectedly before session could be established.‮")), "The call couldn't connect to ElevenLabs (Connection closed unexpectedly before session could be established.). Nothing was posted. Press Call again to try once more.");
    assert.match(startFailureWords(null), /^The call couldn't connect to ElevenLabs\. Nothing/);
    assert.equal(micErrorName(Object.assign(new Error("denied"), { name: "NotAllowedError" })), "NotAllowedError");
    assert.equal(micErrorName(new Error("x")), null);
  });

  it("the owner's tentative words from the raw events; the agent's streamed reply until it stops", () => {
    const ev = new IncomingEvents();
    assert.deepEqual(ev.take({ type: "tentative_user_transcript", tentative_user_transcription_event: { user_transcript: "Quel est", event_id: 3 } }), { tentative: "Quel est" });
    assert.equal(ev.take({ type: "audio" }), null);
    assert.equal(ev.take(null), null);
    const r = new StreamedReply();
    assert.equal(r.take({ type: "start", text: "" }), "");
    assert.equal(r.take({ type: "delta", text: "Le fil " }), "Le fil ");
    assert.equal(r.take({ type: "delta", text: "12 attend." }), "Le fil 12 attend.");
    assert.equal(r.take({ type: "stop" }), null);
  });

  it("the panel's lines: the agent's streamed words tentative, then its final line; the owner's likewise", () => {
    let s: CallState = callReducer(callReducer(INITIAL_CALL, { type: "starting" }), { type: "started", at: 0 });
    s = callReducer(s, { type: "said", line: { role: "agent", text: "Le fil", final: false }, at: 1 });
    s = callReducer(s, { type: "said", line: { role: "you", text: "Oui", final: false }, at: 2 });
    assert.deepEqual([s.tentativeAgent, s.tentative], ["Le fil", "Oui"]);
    s = callReducer(s, { type: "said", line: { role: "agent", text: "Le fil 12 attend.", final: true }, at: 3 });
    assert.deepEqual([s.tentativeAgent, s.tentative, s.lines.map((l) => l.text)], [null, "Oui", ["Le fil 12 attend."]]);
    s = callReducer(s, { type: "error", words: "x", at: 4 });
    assert.deepEqual([s.tentativeAgent, s.tentative], [null, null]);
  });
});

describe("the client tools as the SDK runs them", () => {
  it("each tool call's id from the raw event before it, in order per tool; ours when none came", async () => {
    const ev = new IncomingEvents();
    const seen: ToolRequest[] = [];
    const tools = clientToolsFor(async (req) => (seen.push(req), "{}"), ev);
    ev.take({ type: "client_tool_call", client_tool_call: { tool_name: "read_thread", tool_call_id: "call_a", parameters: {}, event_id: 1 } });
    ev.take({ type: "client_tool_call", client_tool_call: { tool_name: "read_thread", tool_call_id: "call_b", parameters: {}, event_id: 2 } });
    await tools.read_thread({ thread: "T-12" });
    await tools.read_thread({ thread: "T-13" });
    await tools.get_factory_status(null);
    assert.deepEqual(
      seen.map((r) => [r.id, r.tool, r.params]),
      [
        ["call_a", "read_thread", { thread: "T-12" }],
        ["call_b", "read_thread", { thread: "T-13" }],
        ["el-get_factory_status-3", "get_factory_status", {}],
      ],
    );
  });

  it("a write's two steps: held (the panel shows it), then the same arguments with the confirm post; the agent gets spoken and the id", async () => {
    // the route, as /api/voice/tool answers (api.test.ts checks it for real): held, then posted
    const route = async (req: ToolRequest) =>
      typeof req.params.confirm === "string"
        ? agentReply({ spoken: "C'est posté dans le fil T-12.", outcome: "ok" })
        : agentReply({ spoken: "Je poste dans le fil T-12 : « Oui, déploie ». Je confirme ?", confirm: { id: "vcc_0123456789abcdefghijkl", expiresAt: "2026-12-19T10:02:00Z" }, details: { pending: { thread: "T-12", text: "Oui, déploie" } } });
    const tools = clientToolsFor(route, new IncomingEvents());
    const first = JSON.parse(await tools.reply_thread({ thread: "T-12", text: "Oui, déploie" })) as { spoken: string; needs_confirm: boolean; confirm: string };
    assert.deepEqual([first.needs_confirm, first.confirm], [true, "vcc_0123456789abcdefghijkl"]);
    assert.match(first.spoken, /Je confirme \?/);
    const p = pendingOf("reply_thread", { thread: "T-12", text: "Oui, déploie" }, { spoken: first.spoken, confirm: { id: first.confirm, expiresAt: "2026-12-19T10:02:00Z" }, details: { pending: { thread: "T-12", text: "Oui, déploie" } } });
    assert.deepEqual([p?.where, p?.text], ["T-12", "Oui, déploie"]);
    const second = JSON.parse(await tools.reply_thread({ thread: "T-12", text: "Oui, déploie", confirm: first.confirm })) as { spoken: string; needs_confirm?: boolean };
    assert.deepEqual([second.spoken, second.needs_confirm], ["C'est posté dans le fil T-12.", undefined]);
  });

  it("what the agent is told of a Post or Cancel on the panel: a note from the page, never a message in the owner's name", () => {
    assert.match(pageNote("C'est posté."), /^From the owner's page, not spoken: .*C'est posté\. Don't ask for that yes again\.$/);
  });
});
