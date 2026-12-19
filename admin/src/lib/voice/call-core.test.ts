import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { speechEnv } from "../speech-input-core";
import { agentReply, autoEnd, CALL_PAGE, callReducer, clockOf, CONSENT_LINE, INITIAL_CALL, micProblem, pendingOf, shownState, TRANSCRIPT_MAX, type CallEvent, type CallState } from "./call-core";

// The call panel's rules: its states, the transcript, a write waiting for the yes, when the page ends a call itself,
// and what the agent gets back from a tool.

const run = (events: CallEvent[], from: CallState = INITIAL_CALL) => events.reduce(callReducer, from);

describe("the call's states", () => {
  it("consent, starting, connecting, then the driver's; muted and a write waiting shown over them; ended and error", () => {
    let s = run([{ type: "consent" }]);
    assert.equal(shownState(s), "consent");
    s = run([{ type: "starting" }, { type: "started", at: 1000 }], s);
    assert.deepEqual([s.phase, s.startedAt, shownState(s)], ["connecting", 1000, "connecting"]);
    s = run([{ type: "status", status: "listening", at: 2000 }], s);
    assert.equal(shownState(s), "listening");
    s = run([{ type: "muted", muted: true }], s);
    assert.equal(shownState(s), "muted");
    s = run([{ type: "pending", pending: { tool: "reply_thread", args: {}, confirm: "vcc_x", expiresAt: "", where: "T-1", whereTitle: null, text: "Oui." } }], s);
    assert.equal(shownState(s), "confirming");
    s = run([{ type: "posted" }, { type: "muted", muted: false }], s);
    assert.deepEqual([s.pending, s.writes, shownState(s)], [null, 1, "listening"]);
    s = run([{ type: "ended", at: 9000 }], s);
    assert.deepEqual([shownState(s), s.endedAt], ["ended", 9000]);
    assert.equal(run([{ type: "ended", at: 10_000 }], s).endedAt, 9000, "once");
    const e = run([{ type: "starting" }, { type: "error", words: "A call is already on.", busy: { id: 4, startedAt: "x" }, at: 5 }]);
    assert.deepEqual([shownState(e), e.error, e.busy?.id, e.endedAt], ["error", "A call is already on.", 4, null]);
    assert.deepEqual(run([{ type: "close" }], e), INITIAL_CALL);
  });

  it("the driver's status and words count only while the call is live", () => {
    const idle = run([{ type: "status", status: "speaking", at: 1 }, { type: "said", line: { role: "agent", text: "Bonjour.", final: true }, at: 1 }]);
    assert.deepEqual(idle, INITIAL_CALL);
  });
});

describe("the transcript", () => {
  it("final lines kept in order; the owner's words not final yet as one tentative line; the latest 200", () => {
    let s = run([{ type: "starting" }, { type: "started", at: 0 }]);
    s = run(
      [
        { type: "said", line: { role: "you", text: "Quel est", final: false }, at: 10 },
        { type: "said", line: { role: "you", text: "Quel est l'état", final: false }, at: 20 },
      ],
      s,
    );
    assert.deepEqual([s.tentative, s.lines.length, s.lastSoundAt], ["Quel est l'état", 0, 20]);
    s = run([{ type: "said", line: { role: "you", text: " Quel est l'état de l'usine ? ", final: true }, at: 30 }], s);
    assert.deepEqual([s.tentative, s.lines.map((l) => [l.role, l.text])], [null, [["you", "Quel est l'état de l'usine ?"]]]);
    s = run([{ type: "said", line: { role: "agent", text: "Le Chief of Staff tourne.", final: true }, at: 40 }], s);
    assert.deepEqual(
      s.lines.map((l) => l.role),
      ["you", "agent"],
    );
    for (let i = 0; i < TRANSCRIPT_MAX + 5; i++) s = callReducer(s, { type: "said", line: { role: "agent", text: `ligne ${i}`, final: true }, at: 50 });
    assert.equal(s.lines.length, TRANSCRIPT_MAX);
    assert.equal(s.lines.at(-1)!.text, `ligne ${TRANSCRIPT_MAX + 4}`);
  });

  it("the clock", () => {
    assert.deepEqual([clockOf(0), clockOf(59_999), clockOf(61_000), clockOf(3_723_000), clockOf(-5)], ["00:00", "00:59", "01:01", "1:02:03", "00:00"]);
  });
});

describe("when the page ends a call itself", () => {
  const live = { phase: "listening" as const, lastSoundAt: 0 };
  it("past its end, after 60 s of silence, a phone's page hidden 30 s; nothing while it isn't live", () => {
    assert.equal(autoEnd(live, { now: 10_000, expiresAt: 10_000, hiddenSince: null, phone: false }), "expired");
    assert.equal(autoEnd(live, { now: CALL_PAGE.silenceMs - 1, expiresAt: null, hiddenSince: null, phone: false }), null);
    assert.equal(autoEnd(live, { now: CALL_PAGE.silenceMs, expiresAt: null, hiddenSince: null, phone: false }), "silence");
    assert.equal(autoEnd({ ...live, lastSoundAt: 50_000 }, { now: 80_000, expiresAt: null, hiddenSince: 50_000, phone: true }), "hidden");
    assert.equal(autoEnd({ ...live, lastSoundAt: 50_000 }, { now: 80_000, expiresAt: null, hiddenSince: 50_000, phone: false }), null, "a computer's hidden tab goes on");
    assert.equal(autoEnd({ phase: "ended", lastSoundAt: 0 }, { now: 1e9, expiresAt: 0, hiddenSince: 0, phone: true }), null);
  });
});

describe("a tool's answer for the agent", () => {
  it("spoken to say as it is; a held write with its confirmation; a question; an error; details dropped past 8,000 characters", () => {
    assert.deepEqual(JSON.parse(agentReply({ spoken: "Bonjour.", details: { a: 1 } })), { spoken: "Bonjour.", details: { a: 1 } });
    assert.deepEqual(JSON.parse(agentReply({ spoken: "Je confirme ?", confirm: { id: "vcc_1", expiresAt: "x" } })), { spoken: "Je confirme ?", needs_confirm: true, confirm: "vcc_1" });
    assert.deepEqual(JSON.parse(agentReply({ spoken: "Lequel ?", isError: true, needs_input: { question: "Q", choices: ["A", "B"] } })), { spoken: "Lequel ?", needs_input: { question: "Q", choices: ["A", "B"] }, error: true });
    const big = JSON.parse(agentReply({ spoken: "Long.", details: { text: "x".repeat(CALL_PAGE.toolReplyChars) } }));
    assert.deepEqual(big, { spoken: "Long." });
  });

  it("the write the panel shows: where, its title, the exact text, the confirmation", () => {
    const r = { spoken: "…", confirm: { id: "vcc_1", expiresAt: "2026-12-19T10:02:00Z" }, details: { pending: { tool: "reply_thread", thread: "T-4", threadTitle: "Passerelle", text: "Oui." } } };
    assert.deepEqual(pendingOf("reply_thread", { thread: 4, text: "Oui." }, r), { tool: "reply_thread", args: { thread: 4, text: "Oui." }, confirm: "vcc_1", expiresAt: "2026-12-19T10:02:00Z", where: "T-4", whereTitle: "Passerelle", text: "Oui." });
    const t = { spoken: "…", confirm: { id: "vcc_2", expiresAt: "x" }, details: { pending: { tool: "create_task", project: { slug: "portal", name: "Portail" }, title: "Export", text: "Ajoute." } } };
    assert.deepEqual(pendingOf("create_task", { project: "portail", description: "Ajoute." }, t)!.where, "Portail");
    assert.equal(pendingOf("read_thread", {}, r), null);
    assert.equal(pendingOf("reply_thread", {}, { spoken: "C'est posté." }), null);
  });
});

describe("the microphone, asked before a call starts", () => {
  const chrome = speechEnv({ ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36", secure: true, hasApi: true });
  const iphone = speechEnv({ ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1", secure: true, hasApi: true });
  it("blocked (and where to allow it, per browser), declined, none, held, a plain http page; nothing started in each", () => {
    const blocked = micProblem("NotAllowedError", chrome, "denied");
    assert.equal(blocked.code, "blocked");
    assert.match(blocked.words, /blocked for this site\. Allow it: the icon at the left of the address bar → Microphone → Allow \(and System Settings/);
    assert.match(micProblem("NotAllowedError", iphone, "denied").words, /aA in the address bar → Website Settings → Microphone/);
    assert.equal(micProblem("NotAllowedError", chrome, "prompt").code, "declined");
    assert.equal(micProblem("NotFoundError", chrome).code, "none");
    assert.equal(micProblem("NotReadableError", chrome).code, "busy");
    assert.equal(micProblem("insecure", chrome).code, "insecure");
    assert.equal(micProblem("NotAllowedError", { ...chrome, secure: false }).code, "insecure");
    assert.match(micProblem("WeirdError", chrome).words, /the browser said WeirdError/);
    for (const n of ["NotAllowedError", "NotFoundError", "NotReadableError", "insecure", null]) assert.match(micProblem(n, chrome).words, /Nothing was started\.$/);
  });

  it("the consent says what ElevenLabs keeps: no recording, the transcript 1 day", () => {
    assert.match(CONSENT_LINE, /ElevenLabs keeps no recording and keeps the transcript 1 day/);
  });
});
