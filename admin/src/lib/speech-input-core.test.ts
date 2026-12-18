// Dictation's pure parts (speech-input-core.ts): the languages and their memory, where the words go in a text, the
// browser's results read, the browsers told apart, the errors in words, and the state machine with a fake recognizer.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import {
  DictationController,
  type DictationSnapshot,
  initialSpeechLang,
  insertPhrase,
  interimParts,
  isDictateKey,
  loadSpeechLang,
  normalizeSpeechLang,
  QUICK_END_MS,
  recognitionCtorOf,
  saveSpeechLang,
  SPEECH_LANG_KEY,
  type SpeechAvailability,
  type SpeechEnv,
  speechEnv,
  speechErrorText,
  speechLangChoices,
  type SpeechRecognitionCtor,
  type SpeechRecognitionEventLike,
  type SpeechRecognitionLike,
  STOP_GRACE_MS,
  takeResults,
  unsupportedReason,
} from "./speech-input-core";

// ─── Fakes ──────────────────────────────────────────────────────────────────

type Piece = { t: string; final?: boolean };

/** A browser recognizer: records what it was told; the test plays the browser's events. */
class FakeRec implements SpeechRecognitionLike {
  lang = "";
  continuous = false;
  interimResults = false;
  processLocally?: boolean;
  onstart: (() => void) | null = null;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  calls: string[] = [];
  list: Piece[] = [];
  throwOnStart: string | null = null;
  constructor(private all: FakeRec[]) {
    all.push(this);
  }
  start() {
    this.calls.push("start");
    if (this.throwOnStart) throw Object.assign(new Error("no"), { name: this.throwOnStart });
  }
  stop() {
    this.calls.push("stop");
  }
  abort() {
    this.calls.push("abort");
  }
  started() {
    this.onstart?.();
  }
  /** the browser's list for this session, from `from` on reported as changed */
  say(pieces: Piece[], from = 0) {
    this.list = pieces;
    const results = Object.assign(
      pieces.map((p) => Object.assign([{ transcript: p.t }], { isFinal: !!p.final })),
      { length: pieces.length },
    );
    this.onresult?.({ resultIndex: from, results } as unknown as SpeechRecognitionEventLike);
  }
  fail(code: string) {
    this.onerror?.({ error: code });
  }
  end() {
    this.onend?.();
  }
}

function fakeCtor(all: FakeRec[], statics: { available?: SpeechAvailability; install?: boolean | Promise<boolean>; throwOnStart?: string } = {}): SpeechRecognitionCtor {
  const C = function (this: unknown) {
    const r = new FakeRec(all);
    if (statics.throwOnStart) r.throwOnStart = statics.throwOnStart;
    return r;
  } as unknown as SpeechRecognitionCtor;
  if (statics.available) {
    C.available = async () => statics.available!;
    C.install = async () => statics.install ?? true;
  }
  return C;
}

function clock() {
  let now = 1_000_000;
  let next = 1;
  const due = new Map<number, { at: number; fn: () => void }>();
  return {
    timers: {
      now: () => now,
      set: (fn: () => void, ms: number) => {
        const id = next++;
        due.set(id, { at: now + ms, fn });
        return id;
      },
      clear: (h: unknown) => void due.delete(h as number),
    },
    advance(ms: number) {
      now += ms;
      for (const [id, d] of [...due].sort((a, b) => a[1].at - b[1].at)) {
        if (d.at <= now && due.has(id)) {
          due.delete(id);
          d.fn();
        }
      }
    },
  };
}

const CHROME_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const SAFARI_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15";
const SAFARI_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1";
const CHROME_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0.7499.92 Mobile/15E148 Safari/604.1";
const CHROME_ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36";
const FIREFOX_LINUX = "Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0";
const FIREFOX_ANDROID = "Mozilla/5.0 (Android 15; Mobile; rv:162.0) Gecko/162.0 Firefox/162.0";

const envOf = (ua: string, more: Partial<Parameters<typeof speechEnv>[0]> = {}): SpeechEnv => speechEnv({ ua, secure: true, hasApi: true, ...more });

function setup(o: { env?: SpeechEnv; statics?: Parameters<typeof fakeCtor>[1]; keep?: boolean; idle?: number; lang?: string; noCtor?: boolean } = {}) {
  const recs: FakeRec[] = [];
  const finals: string[] = [];
  const errors: string[] = [];
  const states: DictationSnapshot[] = [];
  const c = clock();
  const Ctor = fakeCtor(recs, o.statics);
  const ctl = new DictationController({
    getCtor: () => (o.noCtor ? null : Ctor),
    env: o.env ?? envOf(CHROME_MAC),
    lang: o.lang ?? "en-US",
    onFinal: (t) => finals.push(t),
    onChange: (s) => states.push(s),
    onError: (m) => errors.push(m),
    keepInterimOnEnd: o.keep,
    idleStopMs: o.idle,
    timers: c.timers,
  });
  return { ctl, recs, finals, errors, states, clock: c, last: () => recs[recs.length - 1] };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

// ─── Languages ──────────────────────────────────────────────────────────────

describe("dictation languages", () => {
  it("normalises tags as recognisers take them, a bare language given its usual region", () => {
    assert.equal(normalizeSpeechLang("en_us"), "en-US");
    assert.equal(normalizeSpeechLang("RO-ro"), "ro-RO");
    assert.equal(normalizeSpeechLang("ro"), "ro-RO");
    assert.equal(normalizeSpeechLang("en"), "en-US");
    assert.equal(normalizeSpeechLang("en-GB"), "en-GB");
    assert.equal(normalizeSpeechLang("sv"), "sv");
    assert.equal(normalizeSpeechLang(""), null);
    assert.equal(normalizeSpeechLang(null), null);
    assert.equal(normalizeSpeechLang("not a tag"), null);
    assert.equal(normalizeSpeechLang("x"), null);
  });

  it("offers the browser's languages first, then en-US, en-GB and ro-RO, each once", () => {
    const v = (b: string[], cur: string) => speechLangChoices(b, cur).map((c) => c.value);
    assert.deepEqual(v(["en-US", "en", "ro"], "en-US"), ["en-US", "ro-RO", "en-GB"]);
    assert.deepEqual(v(["de-DE"], "en-US"), ["de-DE", "en-US", "en-GB", "ro-RO"]);
    // the one in use, picked in a terminal from the longer list, stays choosable (first)
    assert.deepEqual(v(["en-US"], "fr-FR"), ["fr-FR", "en-US", "en-GB", "ro-RO"]);
    assert.deepEqual(v([], ""), ["en-US", "en-GB", "ro-RO"]);
    const labels = speechLangChoices(["ro-RO"], "ro-RO").map((c) => c.label);
    assert.deepEqual(labels, ["ro-RO · Română", "en-US · English (US)", "en-GB · English (UK)"]);
  });

  it("remembers the choice in this browser's storage, under the key the terminals use", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    assert.equal(loadSpeechLang(storage), null);
    saveSpeechLang(storage, "ro-RO");
    assert.equal(store.get(SPEECH_LANG_KEY), "ro-RO");
    assert.equal(SPEECH_LANG_KEY, "admin-term-speech-lang");
    assert.equal(loadSpeechLang(storage), "ro-RO");
    store.set(SPEECH_LANG_KEY, "garbage value");
    assert.equal(loadSpeechLang(storage), null);
    const refusing = {
      getItem: () => {
        throw new Error("private mode");
      },
      setItem: () => {
        throw new Error("full");
      },
    };
    assert.equal(loadSpeechLang(refusing), null);
    assert.doesNotThrow(() => saveSpeechLang(refusing, "en-US"));
    assert.equal(loadSpeechLang(null), null);
  });

  it("starts in the kept language, else the browser's first, else en-US", () => {
    assert.equal(initialSpeechLang("ro-RO", ["en-US"]), "ro-RO");
    assert.equal(initialSpeechLang(null, ["en-GB", "ro"]), "en-GB");
    assert.equal(initialSpeechLang(null, ["ro"]), "ro-RO");
    assert.equal(initialSpeechLang(null, ["*"]), "en-US");
    assert.equal(initialSpeechLang(null, []), "en-US");
  });
});

// ─── Where the words go ─────────────────────────────────────────────────────

describe("dictated words in the text", () => {
  it("starts an empty box with a capital and leaves no stray space", () => {
    assert.deepEqual(insertPhrase("", 0, 0, " hello there "), { value: "Hello there", chunk: "Hello there", start: 0, end: 0, caret: 11 });
  });

  it("goes in at the caret, spaced off the words around it, the text already typed untouched", () => {
    // after a word: a space before
    assert.equal(insertPhrase("Deploy armata", 13, 13, "to production")?.value, "Deploy armata to production");
    // in the middle, before a word: a space after too
    const mid = insertPhrase("Push the commits", 9, 9, "three");
    assert.equal(mid?.value, "Push the three commits");
    assert.equal(mid?.caret, 15);
    // after a sentence: a capital
    assert.equal(insertPhrase("Done.", 5, 5, "next one please")?.value, "Done. Next one please");
    // after a new line: a capital, no space
    assert.equal(insertPhrase("Hi\n", 3, 3, "two things")?.value, "Hi\nTwo things");
    // a word already capitalised oddly stays as it is
    assert.equal(insertPhrase("", 0, 0, "iPhone first")?.value, "iPhone first");
    // inside an opening bracket or quote: no space
    assert.equal(insertPhrase("see (", 5, 5, "the log")?.value, "see (the log");
    assert.equal(insertPhrase('he said "', 9, 9, "go")?.value, 'he said "go');
    // before punctuation: no space after; punctuation itself: no space before
    assert.equal(insertPhrase("ok, then", 2, 2, "fine")?.value, "ok fine, then");
    assert.equal(insertPhrase("ok", 2, 2, ",")?.value, "ok,");
  });

  it("replaces a selection as typing would", () => {
    const r = insertPhrase("Close T-4 now", 6, 9, "thread five");
    assert.equal(r?.value, "Close thread five now");
    assert.equal(r?.start, 6);
    assert.equal(r?.end, 9);
  });

  it("is cut to the box's limit, and nothing goes in when it's full or blank", () => {
    assert.equal(insertPhrase("abc", 3, 3, "defgh", 6)?.value, "abc de");
    assert.equal(insertPhrase("abcdef", 6, 6, "more", 6), null);
    assert.equal(insertPhrase("abc", 3, 3, "   "), null);
    // a caret past the end (a stale one) is the end
    assert.equal(insertPhrase("abc", 99, 99, "d")?.value, "abc d");
    assert.equal(insertPhrase("abc", null, null, "d")?.value, "abc d");
  });

  it("shows the words not final yet at the caret, as they would go in", () => {
    assert.deepEqual(interimParts("Push the commits", 9, 9, "three"), { before: "Push the ", interim: "three ", after: "commits" });
    assert.deepEqual(interimParts("", 0, 0, "hello"), { before: "", interim: "Hello", after: "" });
    assert.deepEqual(interimParts("abc", 3, 3, ""), { before: "abc", interim: "", after: "" });
  });

  it("reads a result event: new finals once each, the interim words after them", () => {
    const taken = new Map<number, string>();
    const ev = (pieces: Piece[], from: number) =>
      ({
        resultIndex: from,
        results: Object.assign(
          pieces.map((p) => Object.assign([{ transcript: p.t }], { isFinal: !!p.final })),
          { length: pieces.length },
        ),
      }) as unknown as SpeechRecognitionEventLike;
    assert.deepEqual(takeResults(ev([{ t: "hello" }], 0), taken), { finals: [], interim: "hello" });
    assert.deepEqual(takeResults(ev([{ t: "hello world", final: true }, { t: " and" }], 0), taken), { finals: ["hello world"], interim: "and" });
    // the same final handed again (Chrome on Android, Safari): not taken twice
    assert.deepEqual(takeResults(ev([{ t: "hello world", final: true }, { t: " and then", final: true }], 0), taken), { finals: [" and then"], interim: "" });
    assert.deepEqual(takeResults(ev([{ t: "x", final: true }, { t: "y", final: true }, { t: " so  far" }], 2), taken), { finals: [], interim: "so far" });
    // other words at a taken index (a browser starting its list again): a new phrase
    assert.deepEqual(takeResults(ev([{ t: "fresh start", final: true }], 0), taken), { finals: ["fresh start"], interim: "" });
  });

  it("knows its shortcut, Ctrl+Shift+Space, and nothing near it", () => {
    const k = (o: Partial<Parameters<typeof isDictateKey>[0]>) => isDictateKey({ code: "Space", key: " ", ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...o });
    assert.equal(k({ ctrlKey: true, shiftKey: true }), true);
    assert.equal(k({ ctrlKey: true }), false); // the Mac's input source
    assert.equal(k({ metaKey: true }), false); // Spotlight
    assert.equal(k({ ctrlKey: true, metaKey: true }), false); // the emoji picker
    assert.equal(k({ ctrlKey: true, shiftKey: true, altKey: true }), false);
    assert.equal(k({ ctrlKey: true, shiftKey: true, code: "KeyK", key: "K" }), false);
  });
});

// ─── The browser ────────────────────────────────────────────────────────────

describe("the browsers told apart", () => {
  it("reads the user agents that matter", () => {
    const e = (ua: string, touch = 0) => speechEnv({ ua, maxTouchPoints: touch, secure: true, hasApi: true });
    assert.deepEqual([e(CHROME_MAC).mac, e(CHROME_MAC).safari, e(CHROME_MAC).ios], [true, false, false]);
    assert.deepEqual([e(SAFARI_MAC).safari, e(SAFARI_MAC).mac], [true, true]);
    assert.deepEqual([e(SAFARI_IPHONE).ios, e(SAFARI_IPHONE).safari, e(SAFARI_IPHONE).iosOther], [true, true, false]);
    assert.deepEqual([e(CHROME_IPHONE).ios, e(CHROME_IPHONE).safari, e(CHROME_IPHONE).iosOther], [true, false, true]);
    assert.deepEqual([e(CHROME_ANDROID).android, e(CHROME_ANDROID).safari], [true, false]);
    assert.deepEqual([e(FIREFOX_LINUX).firefox, e(FIREFOX_ANDROID).firefox, e(FIREFOX_ANDROID).android], [true, true, true]);
    // an iPad asks for the desktop site: a Mac's agent, with a touch screen
    assert.equal(e(SAFARI_MAC, 5).ios, true);
  });

  it("says why dictation can't be offered: plain http, no API", () => {
    assert.equal(unsupportedReason(envOf(CHROME_MAC)), null);
    assert.match(unsupportedReason(envOf(CHROME_MAC, { secure: false }))!, /https/);
    assert.match(unsupportedReason(envOf(FIREFOX_ANDROID, { hasApi: false }))!, /Firefox for Android.*microphone key/);
    assert.match(unsupportedReason(envOf(FIREFOX_LINUX, { hasApi: false }))!, /Firefox 160/);
    assert.match(unsupportedReason(envOf(SAFARI_IPHONE, { hasApi: false }))!, /microphone key on your keyboard/);
    // Chrome on iPhone has the object (it fails later): offered, its error says why
    assert.equal(unsupportedReason(envOf(CHROME_IPHONE)), null);
  });

  it("puts each error in plain words, with what to do", () => {
    const t = (code: string, ua: string, restarting = false) => speechErrorText(code, { env: envOf(ua), lang: "ro-RO", restarting });
    assert.match(t("not-allowed", CHROME_MAC), /blocked.*address bar → Microphone → Allow.*System Settings/);
    assert.match(t("not-allowed", SAFARI_MAC), /Settings for This Website/);
    assert.match(t("not-allowed", SAFARI_IPHONE), /aA in the address bar/);
    assert.match(t("not-allowed", CHROME_MAC, true), /press the microphone again/);
    assert.doesNotMatch(t("not-allowed", CHROME_MAC, true), /blocked/);
    assert.match(t("service-not-allowed", CHROME_IPHONE), /only Safari.*microphone key/);
    assert.match(t("service-not-allowed", SAFARI_IPHONE), /Dictation/);
    assert.match(t("network", CHROME_MAC), /vendor's servers/);
    assert.match(t("audio-capture", CHROME_MAC), /No microphone/);
    assert.match(t("language-not-supported", CHROME_MAC), /Română \(ro-RO\) isn't available/);
    assert.match(t("weird<b>", CHROME_MAC), /the browser said "weird<b>"/);
  });

  it("finds the constructor, unprefixed first", () => {
    const A = function () {} as unknown as SpeechRecognitionCtor;
    const B = function () {} as unknown as SpeechRecognitionCtor;
    assert.equal(recognitionCtorOf({ SpeechRecognition: A, webkitSpeechRecognition: B }), A);
    assert.equal(recognitionCtorOf({ webkitSpeechRecognition: B }), B);
    assert.equal(recognitionCtorOf({}), null);
    assert.equal(recognitionCtorOf(undefined), null);
  });
});

// ─── The state machine ──────────────────────────────────────────────────────

describe("dictation's state machine", () => {
  it("starts a continuous recognizer with interim results in the chosen language", () => {
    const s = setup({ lang: "ro-RO" });
    s.ctl.start();
    const r = s.last();
    assert.equal(s.recs.length, 1);
    assert.deepEqual([r.lang, r.continuous, r.interimResults, r.calls], ["ro-RO", true, true, ["start"]]);
    assert.deepEqual([s.ctl.snapshot.on, s.ctl.snapshot.phase], [true, "starting"]);
    r.started();
    assert.equal(s.ctl.snapshot.phase, "listening");
    // pressed again while on: nothing more
    s.ctl.start();
    assert.equal(s.recs.length, 1);
  });

  it("shows the words as they come and hands each final phrase once", () => {
    const s = setup();
    s.ctl.start();
    const r = s.last();
    r.started();
    r.say([{ t: "push" }]);
    assert.equal(s.ctl.snapshot.interim, "push");
    r.say([{ t: "push the commits", final: true }]);
    r.say([{ t: "push the commits", final: true }, { t: " to" }], 1);
    assert.deepEqual(s.finals, ["push the commits"]);
    assert.equal(s.ctl.snapshot.interim, "to");
  });

  it("starts again when the browser stops by itself, while the button is on", () => {
    const s = setup();
    s.ctl.start();
    const first = s.last();
    first.started();
    first.say([{ t: "one", final: true }]);
    s.clock.advance(5_000);
    first.fail("no-speech"); // a silence: routine
    first.end();
    assert.equal(s.recs.length, 2);
    assert.deepEqual([s.ctl.snapshot.on, s.ctl.snapshot.phase, s.ctl.snapshot.error], [true, "listening", null]);
    // the old session's late events count for nothing
    first.say([{ t: "ghost", final: true }]);
    first.end();
    assert.deepEqual(s.finals, ["one"]);
    assert.equal(s.recs.length, 2);
  });

  it("stops on a press: no restart, the last phrase still taken, then idle", () => {
    const s = setup();
    s.ctl.start();
    const r = s.last();
    r.started();
    r.say([{ t: "almost" }]);
    s.ctl.stop();
    assert.deepEqual([s.ctl.snapshot.on, s.ctl.snapshot.phase], [false, "stopping"]);
    assert.deepEqual(r.calls, ["start", "stop"]);
    r.say([{ t: "almost done", final: true }]);
    r.end();
    assert.deepEqual(s.finals, ["almost done"]);
    assert.deepEqual([s.ctl.snapshot.phase, s.recs.length], ["idle", 1]);
  });

  it("cuts a session that won't end after a stop (iOS has kept listening)", () => {
    const s = setup();
    s.ctl.start();
    const r = s.last();
    r.started();
    s.ctl.stop();
    s.clock.advance(STOP_GRACE_MS + 1);
    assert.deepEqual(r.calls, ["start", "stop", "abort"]);
    assert.equal(s.ctl.snapshot.phase, "idle");
    r.say([{ t: "late", final: true }]);
    assert.deepEqual(s.finals, []);
  });

  it("keeps the words left interim when a session ends without a final, if asked (the chat bar)", () => {
    const kept = setup({ keep: true });
    kept.ctl.start();
    kept.last().say([{ t: "half a thought" }]);
    kept.ctl.stop();
    kept.last().end();
    assert.deepEqual(kept.finals, ["half a thought"]);
    const dropped = setup();
    dropped.ctl.start();
    dropped.last().say([{ t: "half a thought" }]);
    dropped.ctl.stop();
    dropped.last().end();
    assert.deepEqual(dropped.finals, []);
  });

  it("flushes before a send: the words heard so far go in, and it stops at once", () => {
    const s = setup({ keep: true });
    s.ctl.start();
    const r = s.last();
    r.say([{ t: "send it" }]);
    s.ctl.flush();
    assert.deepEqual(s.finals, ["send it"]);
    assert.deepEqual(r.calls, ["start", "abort"]);
    assert.deepEqual([s.ctl.snapshot.on, s.ctl.snapshot.phase, s.ctl.snapshot.interim], [false, "idle", ""]);
    // the aborted session's end and late results change nothing
    r.say([{ t: "send it", final: true }]);
    r.end();
    assert.deepEqual(s.finals, ["send it"]);
    assert.equal(s.recs.length, 1);
  });

  it("gives up after three quick ends in a row with nothing heard", () => {
    const s = setup();
    s.ctl.start();
    for (let i = 0; i < 3; i++) {
      s.clock.advance(QUICK_END_MS / 4);
      s.last().end();
    }
    assert.equal(s.recs.length, 3);
    assert.equal(s.ctl.snapshot.on, false);
    assert.match(s.ctl.snapshot.error ?? "", /keeps stopping by itself/);
    assert.equal(s.errors.length, 1);
  });

  it("a blocked microphone stops it and says how to allow it; on a restart it asks for a press", () => {
    const s = setup();
    s.ctl.start();
    s.last().fail("not-allowed");
    s.last().end();
    assert.equal(s.recs.length, 1);
    assert.deepEqual([s.ctl.snapshot.on, s.ctl.snapshot.phase], [false, "idle"]);
    assert.match(s.ctl.snapshot.error ?? "", /blocked/);
    // the next press clears it
    s.ctl.start();
    assert.equal(s.ctl.snapshot.error, null);
    const r = s.last();
    r.say([{ t: "fine", final: true }]);
    s.clock.advance(4_000);
    r.end();
    s.last().fail("not-allowed");
    assert.match(s.ctl.snapshot.error ?? "", /wants a press/);
  });

  it("a start the browser refuses outright is an error, not a hang", () => {
    const s = setup({ statics: { throwOnStart: "NotAllowedError" } });
    s.ctl.start();
    assert.deepEqual([s.ctl.snapshot.on, s.ctl.snapshot.phase], [false, "idle"]);
    assert.match(s.ctl.snapshot.error ?? "", /blocked/);
    const t = setup({ statics: { throwOnStart: "InvalidStateError" } });
    t.ctl.start();
    assert.match(t.ctl.snapshot.error ?? "", /couldn't start/);
  });

  it("doesn't start where it can't work: plain http, no API", () => {
    const s = setup({ env: envOf(CHROME_MAC, { secure: false }) });
    s.ctl.start();
    assert.equal(s.recs.length, 0);
    assert.match(s.ctl.snapshot.error ?? "", /https/);
    const n = setup({ noCtor: true, env: envOf(FIREFOX_ANDROID, { hasApi: false }) });
    n.ctl.start();
    assert.equal(n.recs.length, 0);
    assert.match(n.ctl.snapshot.error ?? "", /Firefox for Android/);
  });

  it("isn't continuous on Android, where the setting does nothing and repeats phrases", () => {
    const s = setup({ env: envOf(CHROME_ANDROID) });
    s.ctl.start();
    assert.equal(s.last().continuous, false);
  });

  it("a language changed mid-session comes back in the new one", () => {
    const s = setup();
    s.ctl.start();
    const r = s.last();
    r.started();
    s.ctl.setLang("ro-RO");
    assert.deepEqual(r.calls, ["start", "stop"]);
    s.clock.advance(3_000);
    r.end();
    assert.equal(s.recs.length, 2);
    assert.equal(s.last().lang, "ro-RO");
    assert.equal(s.ctl.snapshot.lang, "ro-RO");
    // changed while off: kept for the next start
    s.ctl.stop();
    s.last().end();
    s.ctl.setLang("en-GB");
    s.ctl.start();
    assert.equal(s.last().lang, "en-GB");
  });

  it("stops by itself after a long silence, saying so", () => {
    const s = setup({ idle: 120_000 });
    s.ctl.start();
    s.clock.advance(60_000);
    s.last().say([{ t: "still here", final: true }]);
    s.clock.advance(100_000);
    assert.equal(s.ctl.snapshot.on, true);
    s.clock.advance(30_000);
    assert.equal(s.ctl.snapshot.on, false);
    assert.match(s.ctl.snapshot.notice ?? "", /after 2 minutes without a word/);
  });

  it("fetches an on-device language pack when the browser has no online service for it (Firefox)", async () => {
    let installed!: (ok: boolean) => void;
    const gate = new Promise<boolean>((r) => (installed = r));
    const s = setup({ env: envOf(FIREFOX_LINUX), statics: { available: "downloadable", install: gate } });
    s.ctl.start();
    s.last().fail("service-not-allowed");
    assert.equal(s.ctl.snapshot.error, null);
    s.last().end();
    await tick();
    assert.equal(s.ctl.snapshot.phase, "installing");
    assert.equal(s.recs.length, 1);
    installed(true);
    assert.match(s.ctl.snapshot.notice ?? "", /on-device speech model for English \(US\)/);
    await tick();
    await tick();
    assert.equal(s.recs.length, 2);
    assert.equal(s.last().processLocally, true);
    assert.deepEqual([s.ctl.snapshot.local, s.ctl.snapshot.notice], [true, null]);
    // the restarts stay on the device
    s.last().say([{ t: "hi", final: true }]);
    s.clock.advance(5_000);
    s.last().end();
    assert.equal(s.last().processLocally, true);
  });

  it("says so when no pack exists for the language", async () => {
    const s = setup({ env: envOf(FIREFOX_LINUX), statics: { available: "unavailable" }, lang: "ro-RO" });
    s.ctl.start();
    s.last().fail("language-not-supported");
    s.last().end();
    await tick();
    assert.equal(s.ctl.snapshot.on, false);
    assert.match(s.ctl.snapshot.error ?? "", /Română \(ro-RO\) isn't available/);
    assert.equal(s.recs.length, 1);
  });

  it("without on-device support, the refusal is the error", () => {
    const s = setup({ env: envOf(CHROME_IPHONE) });
    s.ctl.start();
    s.last().fail("service-not-allowed");
    assert.match(s.ctl.snapshot.error ?? "", /only Safari/);
    s.last().end();
    assert.equal(s.recs.length, 1);
  });

  it("toggles, and after dispose says nothing more", () => {
    const s = setup();
    s.ctl.toggle();
    assert.equal(s.ctl.snapshot.on, true);
    s.ctl.toggle();
    assert.equal(s.ctl.snapshot.on, false);
    s.last().end();
    s.ctl.start();
    const r = s.last();
    const n = s.states.length;
    s.ctl.dispose();
    assert.deepEqual(r.calls, ["start", "abort"]);
    r.say([{ t: "late", final: true }]);
    r.end();
    assert.equal(s.states.length, n);
    s.ctl.start();
    assert.equal(s.recs.length, 2);
  });
});
