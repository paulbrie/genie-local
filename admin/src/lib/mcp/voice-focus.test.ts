import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { focusForSubject, focusView, subjectEmail, VOICE_FOCUS, VoiceFocusStore, voiceFocusStore } from "./voice-focus";

// The owner's voice focus, in memory (voice-focus.ts): set, held 10 minutes, per owner; the page's last read per
// session; and who may get it (the owner's own session only).

const T0 = Date.parse("2026-12-19T15:00:00Z");

function store() {
  let now = T0;
  const s = new VoiceFocusStore(() => now);
  return { s, tick: (ms: number) => (now += ms) };
}

describe("the voice focus", () => {
  it("set: a new focus each time, the thread or the main chat, with when it ends", () => {
    const { s, tick } = store();
    const a = s.show("paul@example.com", 12);
    assert.deepEqual([a.focus.thread, a.focus.at, a.expiresAt], [12, T0, T0 + VOICE_FOCUS.ttlMs]);
    assert.match(a.focus.id, /^vf-[0-9a-z]+-[0-9a-z]+-[0-9a-z]+$/);
    tick(1000);
    const b = s.show("paul@example.com", null);
    assert.notEqual(b.focus.id, a.focus.id);
    assert.deepEqual(s.focusOf("paul@example.com"), b.focus, "the latest wins");
    assert.deepEqual(focusView(b.focus), { thread: "main", id: b.focus.id, at: new Date(T0 + 1000).toISOString() });
    assert.equal(focusView(a.focus).thread, "T-12");
  });

  it("expires after 10 minutes", () => {
    const { s, tick } = store();
    s.show("paul@example.com", 3);
    tick(VOICE_FOCUS.ttlMs - 1);
    assert.equal(s.focusOf("paul@example.com")?.thread, 3);
    tick(1);
    assert.equal(s.focusOf("paul@example.com"), null);
  });

  it("per owner: another person's is their own (none), the email's case aside", () => {
    const { s } = store();
    s.show("Paul@Example.com", 7);
    assert.equal(s.focusOf("paul@example.com")?.thread, 7);
    assert.equal(s.focusOf("ana@example.com"), null);
  });

  it("the page's last read per session: whether a page of the owner's is open (20 s)", () => {
    const { s, tick } = store();
    assert.equal(s.show("paul@example.com", 1).pageOpen, false);
    assert.equal(s.lastPoll("user:paul@example.com"), null);
    s.polled("user:Paul@example.com");
    tick(5_000);
    const r = s.show("paul@example.com", 2);
    assert.deepEqual([r.pageOpen, r.pageSeenAt], [true, T0]);
    assert.equal(s.pageOpen("paul@example.com"), true);
    tick(VOICE_FOCUS.pageOpenMs - 5_000);
    assert.equal(s.pageOpen("paul@example.com"), false, "20 s without a read: no page open");
    // another person's page, or the shared login's, isn't the owner's
    s.polled("user:ana@example.com");
    s.polled("admin");
    assert.equal(s.pageOpen("paul@example.com"), false);
    assert.equal(s.lastPoll("admin"), T0 + VOICE_FOCUS.pageOpenMs);
  });

  it("keeps the last reads of 500 sessions at most, the least recent going first", () => {
    const { s, tick } = store();
    for (let i = 0; i < VOICE_FOCUS.maxSubjects + 10; i++) {
      s.polled(`user:u${i}@example.com`);
      tick(1);
    }
    assert.equal(s.lastPoll("user:u0@example.com"), null);
    assert.notEqual(s.lastPoll(`user:u${VOICE_FOCUS.maxSubjects + 9}@example.com`), null);
  });

  it("only the owner's own session gets it: never another person, never the shared password login", () => {
    const { s, tick } = store();
    assert.equal(focusForSubject(s, "user:paul@example.com", "paul@example.com"), null, "the owner, nothing shown now");
    const f = s.show("paul@example.com", 12).focus;
    assert.deepEqual(focusForSubject(s, "user:PAUL@example.com", "paul@example.com"), focusView(f));
    assert.equal(focusForSubject(s, "user:ana@example.com", "paul@example.com"), undefined);
    assert.equal(focusForSubject(s, "admin", "paul@example.com"), undefined);
    assert.equal(focusForSubject(s, "user:paul@example.com", null), undefined, "no owner named");
    assert.equal(focusForSubject(s, "user:paul@example.com", "ana@example.com"), undefined, "the owner changed");
    tick(VOICE_FOCUS.ttlMs);
    assert.equal(focusForSubject(s, "user:paul@example.com", "paul@example.com"), null);
    assert.equal(subjectEmail("user:"), null);
  });

  it("one store per process, on globalThis (the connector's routes and the chief's share it)", () => {
    assert.equal(voiceFocusStore(), voiceFocusStore());
    assert.equal((globalThis as { __voiceFocus?: unknown }).__voiceFocus, voiceFocusStore());
  });
});
