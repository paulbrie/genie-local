import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { chipWords, focusThread, isBusy, VOICE_FOLLOW, voiceAction, type Busy, type VoiceFacts } from "./voice-follow-core";

// The page's rule for the voice focus (voice-follow-core.ts): switch, offer the chip, wait for the tab, or let it go.

const IDLE: Busy = { typing: false, dictating: false, uploading: false, dialog: false, inCard: false };
const base: VoiceFacts = { focus: { id: "vf-1", thread: 12, ageMs: 3_000 }, lastActed: null, visible: true, follow: true, busy: IDLE, shown: null, elsewhere: false };
const act = (over: Partial<VoiceFacts>) => voiceAction({ ...base, ...over });

describe("the page following Claude's voice", () => {
  it("a new focus on a page seen, nothing in hand: switch, from General, another thread, an empty view or the Decisions tab", () => {
    assert.equal(act({}), "switch");
    assert.equal(act({ shown: 4 }), "switch");
    assert.equal(act({ shown: undefined }), "switch");
    assert.equal(act({ shown: 4, elsewhere: true }), "switch");
    assert.equal(act({ shown: 12, elsewhere: true }), "switch", "its thread, but behind the Decisions tab or a phone's list");
  });

  it("acted on already (this tab, or before a reload): nothing; so a person's own click after it always wins", () => {
    assert.equal(act({ lastActed: "vf-1" }), "none");
    assert.equal(act({ lastActed: "vf-1", shown: 3 }), "none");
    assert.equal(act({ focus: null }), "none");
  });

  it("60 s old or more: let go, shown nothing (a page opened or a tab seen again late)", () => {
    assert.equal(act({ focus: { id: "vf-1", thread: 12, ageMs: VOICE_FOLLOW.maxAgeMs } }), "drop");
    assert.equal(act({ focus: { id: "vf-1", thread: 12, ageMs: 5 * 60_000 }, visible: false }), "drop");
    assert.equal(act({ focus: { id: "vf-1", thread: 12, ageMs: VOICE_FOLLOW.maxAgeMs - 1 } }), "switch");
  });

  it("a hidden tab waits, then acts when seen if still under 60 s", () => {
    assert.equal(act({ visible: false }), "wait");
    assert.equal(act({ visible: false, busy: { ...IDLE, typing: true } }), "wait");
    assert.equal(act({ visible: true, focus: { id: "vf-1", thread: 12, ageMs: 40_000 } }), "switch");
  });

  it("typing, dictating, sending a file, a dialog open, answering a card: the chip, never a switch", () => {
    for (const k of Object.keys(IDLE) as (keyof Busy)[]) {
      const busy = { ...IDLE, [k]: true };
      assert.equal(isBusy(busy), true, k);
      assert.equal(act({ busy }), "chip", k);
    }
    assert.equal(isBusy(IDLE), false);
  });

  it("Follow Claude's voice off: the chip only", () => {
    assert.equal(act({ follow: false }), "chip");
    assert.equal(act({ follow: false, shown: 12 }), "drop", "already on screen: nothing to offer");
  });

  it("its thread already on screen: nothing to do", () => {
    assert.equal(act({ shown: 12 }), "drop");
  });

  it("General (main) as a thread: opened in the view over any thread, nothing when it shows already", () => {
    const main = { id: "vf-2", thread: null, ageMs: 1_000 };
    assert.equal(act({ focus: main, shown: 12 }), "switch", "it is no longer beside the thread: it takes the view");
    assert.equal(act({ focus: main, shown: undefined }), "switch");
    assert.equal(act({ focus: main, shown: null }), "drop", "shown already");
    assert.equal(act({ focus: main, shown: null, elsewhere: true }), "switch", "back to the chat");
    assert.equal(act({ focus: main, shown: 12, busy: { ...IDLE, typing: true } }), "chip");
    assert.equal(act({ focus: main, shown: 12, follow: false }), "chip");
  });

  it("reads the focus's thread and says the chip", () => {
    assert.equal(focusThread("T-12"), 12);
    assert.equal(focusThread("main"), null);
    for (const bad of ["T-0", "12", "t-12", "T-12x", "", null, undefined, "T-1234567890"]) assert.equal(focusThread(bad), undefined, String(bad));
    assert.equal(chipWords(12), "Claude is on T-12");
    assert.equal(chipWords(null), "Claude is on General");
  });
});
