/**
 * Dictation's pure parts, shared by every voice input of the admin (the terminals, the task forms, Jarvis, the Chief of
 * Staff page's chat bar) through `useSpeechInput`: the browser's Web Speech API typed (it isn't in TypeScript's DOM
 * lib), the languages and their memory, where the words go in a text, what the browser can do and what its errors mean
 * in plain words, and `DictationController`, the state machine around one recognizer (start, stop, the restarts after
 * the browser's own stops, errors). No React and no `window` here: the hook hands the browser in, tests a fake.
 *
 * What the browsers do (MDN's browser-compat-data, api/SpeechRecognition.json, 2026-11; MDN's "Using the Web Speech
 * API"; WebKit bug 239816; Firefox 160's release notes): Chrome and Edge since 33 as webkitSpeechRecognition,
 * unprefixed since 139, the audio sent to the vendor's speech service unless a page asks for on-device
 * (`processLocally`, Chrome 139, desktop only); Chrome on Android has it but ignores `continuous` (one phrase a
 * session, so the restarts carry dictation on); Safari 14.1+ on macOS and iOS as webkitSpeechRecognition (`continuous`
 * whole from 17); other iOS browsers expose the object but WebKit refuses them (service-not-allowed); Firefox 160+ on
 * computers, on-device only, with a language pack to install; Firefox for Android has none.
 */

// ─── The browser's API, typed ───────────────────────────────────────────────

export interface SpeechAlternativeLike {
  transcript: string;
}
export interface SpeechResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechAlternativeLike;
}
export interface SpeechResultListLike {
  length: number;
  [index: number]: SpeechResultLike;
}
export interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: SpeechResultListLike;
}
export interface SpeechErrorEventLike {
  error: string;
}
export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  /** on-device only (Chrome 139+, Firefox 160+); absent elsewhere */
  processLocally?: boolean;
  start(): void;
  stop(): void;
  abort(): void;
  onstart: (() => void) | null;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onerror: ((e: SpeechErrorEventLike) => void) | null;
  onend: (() => void) | null;
}
export type SpeechAvailability = "available" | "downloadable" | "downloading" | "unavailable";
export interface SpeechRecognitionCtor {
  new (): SpeechRecognitionLike;
  /** whether a language can be recognised (Chrome 139+, Firefox 160+) */
  available?: (o: { langs: string[]; processLocally?: boolean }) => Promise<SpeechAvailability | string>;
  /** fetch a language pack for on-device recognition */
  install?: (o: { langs: string[]; processLocally?: boolean }) => Promise<boolean>;
}

/** The constructor a window offers, unprefixed first. */
export function recognitionCtorOf(w: unknown): SpeechRecognitionCtor | null {
  if (!w || typeof w !== "object") return null;
  const o = w as { SpeechRecognition?: SpeechRecognitionCtor; webkitSpeechRecognition?: SpeechRecognitionCtor };
  return o.SpeechRecognition ?? o.webkitSpeechRecognition ?? null;
}

// ─── Languages ──────────────────────────────────────────────────────────────

/** A curated set of BCP-47 language tags offered in the voice-input picker. */
export const SPEECH_LANGS: { value: string; label: string }[] = [
  { value: "en-US", label: "English (US)" },
  { value: "en-GB", label: "English (UK)" },
  { value: "ro-RO", label: "Română" },
  { value: "fr-FR", label: "Français" },
  { value: "de-DE", label: "Deutsch" },
  { value: "es-ES", label: "Español (ES)" },
  { value: "es-MX", label: "Español (MX)" },
  { value: "it-IT", label: "Italiano" },
  { value: "pt-BR", label: "Português (BR)" },
  { value: "pt-PT", label: "Português (PT)" },
  { value: "nl-NL", label: "Nederlands" },
  { value: "pl-PL", label: "Polski" },
  { value: "ru-RU", label: "Русский" },
  { value: "uk-UA", label: "Українська" },
  { value: "ja-JP", label: "日本語" },
  { value: "ko-KR", label: "한국어" },
  { value: "zh-CN", label: "中文 (简体)" },
  { value: "zh-TW", label: "中文 (繁體)" },
  { value: "hi-IN", label: "हिन्दी" },
  { value: "ar-SA", label: "العربية" },
];

/** Always offered beside the browser's own: the owner writes in English and may speak Romanian. */
export const SPEECH_LANGS_ALWAYS = ["en-US", "en-GB", "ro-RO"];

/** One choice for this browser, kept in localStorage (the terminals, the task forms and the chat bar share it). */
export const SPEECH_LANG_KEY = "admin-term-speech-lang";

/** A bare language ("ro") gets the region the curated list has first for it ("ro-RO"): recognisers want one. */
const REGION_OF: Record<string, string> = {};
for (const l of SPEECH_LANGS) {
  const base = l.value.split("-")[0];
  REGION_OF[base] ??= l.value;
}

/** A tag as recognisers take it ("en_us" → "en-US", "ro" → "ro-RO"), or null when it isn't one. */
export function normalizeSpeechLang(tag: string | null | undefined): string | null {
  const t = (tag ?? "").trim().replace(/_/g, "-");
  if (!/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{1,8})*$/.test(t)) return null;
  const parts = t.split("-");
  if (parts.length === 1) return REGION_OF[parts[0].toLowerCase()] ?? parts[0].toLowerCase();
  try {
    return Intl.getCanonicalLocales(t)[0] ?? null;
  } catch {
    return null;
  }
}

/** Its name for the picker: the curated label, else the language's own name for itself, else the tag. */
export function speechLangName(tag: string): string {
  const known = SPEECH_LANGS.find((l) => l.value === tag);
  if (known) return known.label;
  try {
    const name = new Intl.DisplayNames([tag], { type: "language" }).of(tag);
    if (name && name !== tag) return name.charAt(0).toLocaleUpperCase(tag) + name.slice(1);
  } catch {
    /* an odd tag */
  }
  return tag;
}

/**
 * The picker's choices: the one in use (if it isn't among the rest), the browser's languages in its order, then
 * en-US, en-GB and ro-RO; each once.
 */
export function speechLangChoices(browser: readonly string[], current: string): { value: string; label: string }[] {
  const out: string[] = [];
  const add = (t: string | null) => {
    if (t && !out.includes(t)) out.push(t);
  };
  for (const b of browser) add(normalizeSpeechLang(b));
  for (const t of SPEECH_LANGS_ALWAYS) add(t);
  const cur = normalizeSpeechLang(current);
  if (cur && !out.includes(cur)) out.unshift(cur);
  return out.map((value) => ({ value, label: `${value} · ${speechLangName(value)}` }));
}

type StorageLike = { getItem(k: string): string | null; setItem(k: string, v: string): void };

/** The language kept in this browser, if any (storage refused: none). */
export function loadSpeechLang(storage: StorageLike | null | undefined): string | null {
  try {
    return normalizeSpeechLang(storage?.getItem(SPEECH_LANG_KEY));
  } catch {
    return null;
  }
}

/** Keep it (private mode, full storage: not kept, said nowhere). */
export function saveSpeechLang(storage: StorageLike | null | undefined, lang: string): void {
  try {
    storage?.setItem(SPEECH_LANG_KEY, lang);
  } catch {
    /* not kept */
  }
}

/** The language to start in: the one kept, else the browser's first, else en-US. */
export function initialSpeechLang(saved: string | null, browser: readonly string[]): string {
  if (saved) return saved;
  for (const b of browser) {
    const t = normalizeSpeechLang(b);
    if (t) return t;
  }
  return "en-US";
}

// ─── Where the words go ─────────────────────────────────────────────────────

/** Before is empty, or ends a sentence or a line: the phrase starts with a capital. */
function startsSentence(before: string): boolean {
  return !before.trim() || /[.!?…]\s*$/.test(before) || /\n\s*$/.test(before);
}

/**
 * The phrase as it goes between `before` and `after`: its spaces folded, a space before it unless the text before ends
 * in one or opens a bracket or a quote, a space after it when a word follows, a capital at a sentence's start (its
 * first word all lower case only, so "iPhone" stays).
 */
export function phraseChunk(before: string, after: string, phrase: string): string {
  let chunk = phrase.replace(/\s+/g, " ").trim();
  if (!chunk) return "";
  const first = chunk.split(" ")[0];
  if (startsSentence(before) && first === first.toLowerCase() && /^\p{Ll}/u.test(first)) chunk = chunk.charAt(0).toUpperCase() + chunk.slice(1);
  if (before && !/[\s([{]$/.test(before) && !/(^|\s)["'“‘«„]$/.test(before) && !/^[.,!?;:…]/.test(chunk)) chunk = " " + chunk;
  if (after && /^[\p{L}\p{N}]/u.test(after)) chunk += " ";
  return chunk;
}

export type Inserted = { value: string; chunk: string; start: number; end: number; caret: number };

/**
 * A final phrase put in a text at its caret (`start`–`end`, a selection being replaced as typing would), spaced off its
 * neighbours; cut to `maxLength` when one is set (>0). Null: nothing to put, or no room.
 */
export function insertPhrase(value: string, start: number | null, end: number | null, phrase: string, maxLength = 0): Inserted | null {
  const s = Math.min(Math.max(start ?? value.length, 0), value.length);
  const e = Math.min(Math.max(end ?? s, s), value.length);
  const before = value.slice(0, s);
  const after = value.slice(e);
  let chunk = phraseChunk(before, after, phrase);
  if (!chunk) return null;
  if (maxLength > 0) {
    const room = maxLength - (value.length - (e - s));
    if (room <= 0) return null;
    chunk = chunk.slice(0, room);
  }
  return { value: before + chunk + after, chunk, start: s, end: e, caret: s + chunk.length };
}

/** How a text reads with the words heard so far (not final yet) at its caret: drawn muted between before and after. */
export function interimParts(value: string, start: number | null, end: number | null, interim: string): { before: string; interim: string; after: string } {
  const s = Math.min(Math.max(start ?? value.length, 0), value.length);
  const e = Math.min(Math.max(end ?? s, s), value.length);
  const before = value.slice(0, s);
  const after = value.slice(e);
  const text = phraseChunk(before, after, interim);
  return text ? { before, interim: text, after } : { before: value, interim: "", after: "" };
}

/**
 * One result event read: the final phrases not taken yet and the interim words after them. A final is known by its
 * index in this session's list and its words: handed again as it was (Chrome on Android, Safari), it isn't taken
 * twice; other words at an index already taken are a new phrase.
 */
export function takeResults(e: SpeechRecognitionEventLike, taken: Map<number, string>): { finals: string[]; interim: string } {
  const finals: string[] = [];
  let interim = "";
  for (let i = Math.max(0, e.resultIndex); i < e.results.length; i++) {
    const r = e.results[i];
    const text = r?.[0]?.transcript ?? "";
    if (r?.isFinal) {
      if (taken.get(i) !== text) {
        taken.set(i, text);
        if (text.trim()) finals.push(text);
      }
    } else interim += text;
  }
  return { finals, interim: interim.replace(/\s+/g, " ").trim() };
}

// ─── The keys and the words around it ───────────────────────────────────────

/**
 * The shortcut that starts and stops dictation on the Chief of Staff page: Ctrl+Shift+Space (⌃⇧Space on a Mac), on
 * every platform. Free in the admin (⌘K / Ctrl+K the palette, ⌘/Ctrl+V a terminal's paste, j/k/y/n/a/l and 1–9 the
 * decisions outside fields) and in Chrome, Safari and the systems' defaults (⌃Space and ⌃⌥Space switch the Mac's
 * input source, ⌘Space and ⌃⌘Space are Spotlight and the emoji picker); usable while typing, unlike a letter.
 */
export const DICTATE_KEYS = "Ctrl+Shift+Space";
export const DICTATE_ARIA_KEYS = "Control+Shift+Space";

export function isDictateKey(e: { code?: string; key?: string; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }): boolean {
  return (e.code === "Space" || e.key === " ") && e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey;
}

/** Said once, in the microphone's tooltip (and in AGENTS.md): where the voice goes. */
export const DICTATION_PRIVACY =
  "Your browser turns your voice into text: Chrome and Edge send the audio to their vendor's online speech service, Safari uses Apple's speech recognition, Firefox works on this computer. The admin records and keeps no audio, only the text you send.";

// ─── The browser ────────────────────────────────────────────────────────────

export type SpeechEnv = {
  /** https or localhost: browsers give no microphone to a plain http page */
  secure: boolean;
  /** a SpeechRecognition constructor exists */
  hasApi: boolean;
  ios: boolean;
  /** an iOS browser other than Safari (Chrome, Firefox, Edge on iPhone or iPad) */
  iosOther: boolean;
  android: boolean;
  safari: boolean;
  firefox: boolean;
  mac: boolean;
};

export function speechEnv(o: { ua: string; maxTouchPoints?: number; secure: boolean; hasApi: boolean }): SpeechEnv {
  const ua = o.ua || "";
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && (o.maxTouchPoints ?? 0) > 1);
  return {
    secure: o.secure,
    hasApi: o.hasApi,
    ios,
    iosOther: ios && /CriOS|FxiOS|EdgiOS|OPiOS|GSA\/|DuckDuckGo|YaBrowser/.test(ua),
    android: /Android/.test(ua),
    safari: /Safari\//.test(ua) && !/Chrome\/|Chromium|CriOS|FxiOS|EdgiOS|Edg\/|OPR\/|Android/.test(ua),
    firefox: /Firefox\//.test(ua),
    mac: /Macintosh/.test(ua) && !ios,
  };
}

/** Why dictation can't be offered here at all, in a line; null when it can be tried. */
export function unsupportedReason(env: SpeechEnv): string | null {
  if (!env.secure) return "Dictation needs the admin over https (or on localhost): browsers give no microphone to a plain http page.";
  if (env.hasApi) return null;
  if (env.firefox && env.android) return "Firefox for Android has no speech recognition for web pages: use the microphone key on your keyboard.";
  if (env.firefox) return "This Firefox has no speech recognition for web pages (Firefox 160 and later on a computer has): update it, or use Chrome, Edge or Safari.";
  if (env.ios || env.android) return "This browser has no speech recognition for web pages: use the microphone key on your keyboard.";
  return "This browser has no speech recognition for web pages: use Chrome, Edge or Safari, or your system's own dictation.";
}

/** Where the microphone is allowed again, by browser (the voice call's words too: src/lib/voice/call-core.ts). */
export function allowHow(env: SpeechEnv): string {
  if (env.ios) return "on iPhone or iPad, aA in the address bar → Website Settings → Microphone → Allow (or Settings → Apps → Safari → Microphone)";
  if (env.safari) return "Safari → Settings for This Website… → Microphone → Allow (and System Settings → Privacy & Security → Microphone for Safari)";
  if (env.firefox) return "the permissions icon at the left of the address bar → Microphone (and the system's microphone privacy setting)";
  if (env.android) return "the icon at the left of the address bar → Permissions → Microphone → Allow";
  return `the icon at the left of the address bar → Microphone → Allow${env.mac ? " (and System Settings → Privacy & Security → Microphone for the browser)" : ""}`;
}

/**
 * A recognition error in plain words: what happened and what to do. `restarting`: it came on a restart after the
 * browser's own stop, not on the person's press.
 */
export function speechErrorText(code: string, ctx: { env: SpeechEnv; lang: string; restarting?: boolean }): string {
  const { env } = ctx;
  const name = speechLangName(ctx.lang);
  switch (code) {
    case "not-allowed":
      if (!env.secure) return unsupportedReason(env)!;
      if (ctx.restarting) return "The browser stopped the dictation and wants a press to go on: press the microphone again.";
      return `The microphone is blocked for this site. Allow it: ${allowHow(env)}; then press the microphone again.`;
    case "service-not-allowed":
      if (env.iosOther) return "On iPhone and iPad only Safari lets web pages use speech recognition; this browser refuses it. Use the microphone key on your keyboard, or open the admin in Safari.";
      if (env.safari) return "The system's speech recognition refused: check that Dictation (or Siri) is turned on in the system's settings, then press the microphone again; or use the microphone key on your keyboard.";
      if (env.firefox) return `Firefox has no on-device speech model for ${name} (${ctx.lang}) here and couldn't get one: pick another language.`;
      return "The browser's speech service refused to start: press the microphone again, or use your system's own dictation.";
    case "audio-capture":
      return "No microphone was found, or another app holds it: check the sound input in the system's settings, then press the microphone again.";
    case "network":
      return env.safari || env.ios
        ? "The speech service couldn't be reached: check the connection, then press the microphone again."
        : "The browser's speech service (online: Chrome and Edge send the audio to their vendor's servers to turn it into text) couldn't be reached: check the connection, then press the microphone again.";
    case "language-not-supported":
      return `${name} (${ctx.lang}) isn't available for dictation in this browser: pick another language beside the microphone.`;
    default:
      return `Dictation stopped (the browser said "${code.slice(0, 40)}"): press the microphone to try again.`;
  }
}

// ─── The state machine ──────────────────────────────────────────────────────

export type DictationPhase = "idle" | "starting" | "listening" | "installing" | "stopping";

export type DictationSnapshot = {
  phase: DictationPhase;
  /** the person wants it on (the button pressed); false from the press that stops it */
  on: boolean;
  /** the words heard and not final yet */
  interim: string;
  lang: string;
  /** what went wrong, in plain words; cleared by the next start */
  error: string | null;
  /** something said that isn't an error (a language pack coming, stopped after a silence) */
  notice: string | null;
  /** recognising on the device (after the browser asked for it) */
  local: boolean;
};

export type DictationTimers = {
  now(): number;
  set(fn: () => void, ms: number): unknown;
  clear(h: unknown): void;
};

export type DictationOptions = {
  getCtor: () => SpeechRecognitionCtor | null;
  env: SpeechEnv;
  lang: string;
  /** each final phrase, as the browser wrote it, in order */
  onFinal: (text: string) => void;
  onChange?: (s: DictationSnapshot) => void;
  /** each error's words, once (callers that toast) */
  onError?: (message: string) => void;
  /** the words still interim when a session ends without making them final are kept as a phrase (the composer's) */
  keepInterimOnEnd?: boolean;
  /** stop by itself after this long without a word (0: never) */
  idleStopMs?: number;
  timers?: DictationTimers;
};

/** A session ending this soon after its start, with nothing heard, counts towards giving up (3 in a row). */
export const QUICK_END_MS = 1_000;
export const QUICK_ENDS_MAX = 3;
/** After a stop, the browser has this long to end the session before it is cut (iOS has kept listening). */
export const STOP_GRACE_MS = 3_000;

const realTimers: DictationTimers = {
  now: () => Date.now(),
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/**
 * One dictation: a recognizer per session, continuous with interim results (not continuous on Android, where the
 * setting does nothing and repeats phrases), started again each time the browser ends a session by itself while the
 * person still wants it on; three quick ends in a row with nothing heard give up. Errors that need the person stop it
 * and say why. A language the browser can't do online but can on the device (Firefox) gets its pack and goes on.
 * Results after a stop still count: stop() asks the browser for the last phrase.
 */
export class DictationController {
  private o: DictationOptions;
  private t: DictationTimers;
  private rec: SpeechRecognitionLike | null = null;
  private s: DictationSnapshot;
  private taken = new Map<number, string>();
  private startedAt = 0;
  private heard = false;
  private sessions = 0;
  private quickEnds = 0;
  private tryLocal = false;
  private triedLocal = false;
  private idleTimer: unknown = null;
  private stopTimer: unknown = null;
  private disposed = false;

  constructor(o: DictationOptions) {
    this.o = o;
    this.t = o.timers ?? realTimers;
    this.s = { phase: "idle", on: false, interim: "", lang: o.lang, error: null, notice: null, local: false };
  }

  get snapshot(): DictationSnapshot {
    return this.s;
  }

  private set(patch: Partial<DictationSnapshot>) {
    this.s = { ...this.s, ...patch };
    if (!this.disposed) this.o.onChange?.(this.s);
  }

  private fail(message: string) {
    this.off();
    this.set({ on: false, phase: this.rec ? "stopping" : "idle", interim: "", error: message, notice: null });
    if (!this.disposed) this.o.onError?.(message);
  }

  /** the person's intent gone: no restart, no idle timer */
  private off() {
    this.tryLocal = false;
    if (this.idleTimer !== null) this.t.clear(this.idleTimer);
    this.idleTimer = null;
  }

  private armIdle() {
    if (!this.o.idleStopMs) return;
    if (this.idleTimer !== null) this.t.clear(this.idleTimer);
    this.idleTimer = this.t.set(() => {
      this.idleTimer = null;
      if (!this.s.on) return;
      const min = Math.round(this.o.idleStopMs! / 60_000);
      this.stop();
      this.set({ notice: `Stopped listening after ${min >= 1 ? `${min} minute${min === 1 ? "" : "s"}` : "a while"} without a word.` });
    }, this.o.idleStopMs);
  }

  /** The person pressed start. */
  start(): void {
    if (this.disposed || this.s.on) return;
    const why = unsupportedReason(this.o.env);
    if (why) {
      this.set({ error: why, notice: null });
      this.o.onError?.(why);
      return;
    }
    if (!this.o.getCtor()) {
      const msg = unsupportedReason({ ...this.o.env, hasApi: false })!;
      this.set({ error: msg, notice: null });
      this.o.onError?.(msg);
      return;
    }
    // a session still ending after a stop: cut it, so its late events can't mix with this one
    if (this.rec) this.drop();
    this.sessions = 0;
    this.quickEnds = 0;
    this.triedLocal = false;
    this.set({ on: true, error: null, notice: null, interim: "" });
    this.armIdle();
    this.session();
  }

  private session() {
    const Ctor = this.o.getCtor();
    if (!Ctor) return this.fail(unsupportedReason({ ...this.o.env, hasApi: false })!);
    const rec = new Ctor();
    rec.lang = this.s.lang;
    rec.continuous = !this.o.env.android;
    rec.interimResults = true;
    if (this.s.local) rec.processLocally = true;
    this.taken = new Map();
    this.heard = false;
    this.startedAt = this.t.now();
    this.sessions++;
    const restarting = this.sessions > 1;

    rec.onstart = () => {
      if (rec === this.rec && this.s.on) this.set({ phase: "listening" });
    };
    rec.onresult = (e) => {
      if (rec !== this.rec) return;
      const { finals, interim } = takeResults(e, this.taken);
      if (finals.length || interim) {
        this.heard = true;
        this.quickEnds = 0;
        if (this.s.on) this.armIdle();
      }
      for (const f of finals) this.o.onFinal(f);
      if (interim !== this.s.interim || this.s.phase === "starting") this.set({ interim, phase: this.s.phase === "starting" ? "listening" : this.s.phase });
    };
    rec.onerror = (e) => {
      if (rec !== this.rec) return;
      const code = String(e?.error ?? "");
      // routine: a silence, or our own abort; the end that follows restarts it
      if (code === "no-speech" || code === "aborted") return;
      if ((code === "service-not-allowed" || code === "language-not-supported") && !this.s.local && !this.triedLocal && Ctor.available && Ctor.install) {
        this.tryLocal = true;
        return;
      }
      this.fail(speechErrorText(code, { env: this.o.env, lang: this.s.lang, restarting }));
    };
    rec.onend = () => {
      if (rec !== this.rec) return;
      this.rec = null;
      if (this.stopTimer !== null) this.t.clear(this.stopTimer);
      this.stopTimer = null;
      const left = this.s.interim;
      if (this.o.keepInterimOnEnd && left) this.o.onFinal(left);
      if (left) this.set({ interim: "" });
      if (this.tryLocal && this.s.on) {
        this.tryLocal = false;
        void this.goLocal(Ctor);
        return;
      }
      if (!this.s.on) {
        this.set({ phase: "idle" });
        return;
      }
      const quick = !this.heard && this.t.now() - this.startedAt < QUICK_END_MS;
      this.quickEnds = quick ? this.quickEnds + 1 : 0;
      if (this.quickEnds >= QUICK_ENDS_MAX) {
        this.fail("Dictation keeps stopping by itself, so it's off: press the microphone again (if it goes on, the browser's speech service may be unavailable).");
        return;
      }
      this.session();
    };

    this.rec = rec;
    if (!restarting || this.s.phase !== "listening") this.set({ phase: "starting" });
    try {
      rec.start();
    } catch (err) {
      this.rec = null;
      const name = (err as { name?: string })?.name;
      this.fail(name === "NotAllowedError" ? speechErrorText("not-allowed", { env: this.o.env, lang: this.s.lang, restarting }) : "Dictation couldn't start: press the microphone again.");
    }
  }

  /** The language can't be done online here: on the device, after its pack if need be (Firefox). */
  private async goLocal(Ctor: SpeechRecognitionCtor) {
    this.triedLocal = true;
    const lang = this.s.lang;
    const opts = { langs: [lang], processLocally: true };
    try {
      const a = await Ctor.available!(opts);
      if (!this.s.on || this.disposed) return;
      if (a === "downloadable" || a === "downloading") {
        this.set({ phase: "installing", notice: `Getting the on-device speech model for ${speechLangName(lang)} (once)…` });
        const ok = await Ctor.install!(opts);
        if (!this.s.on || this.disposed) return;
        if (!ok) return this.fail(`The on-device speech model for ${speechLangName(lang)} (${lang}) couldn't be installed: pick another language, or try again later.`);
        this.set({ notice: null });
      } else if (a !== "available") {
        return this.fail(speechErrorText("language-not-supported", { env: this.o.env, lang }));
      }
      this.set({ local: true });
      this.session();
    } catch {
      if (this.s.on && !this.disposed) this.fail(speechErrorText("service-not-allowed", { env: this.o.env, lang }));
    }
  }

  /** The person pressed stop: no more restarts; the browser still hands the phrase it was on. */
  stop(): void {
    if (!this.s.on && !this.rec) return;
    this.off();
    const rec = this.rec;
    if (!rec) {
      this.set({ on: false, phase: "idle", interim: "" });
      return;
    }
    this.set({ on: false, phase: "stopping" });
    try {
      rec.stop();
    } catch {
      /* already ending */
    }
    if (this.stopTimer !== null) this.t.clear(this.stopTimer);
    this.stopTimer = this.t.set(() => {
      this.stopTimer = null;
      if (this.rec === rec) this.drop();
    }, STOP_GRACE_MS);
  }

  /** Stop and throw away what isn't final. */
  abort(): void {
    this.off();
    this.set({ on: false, interim: "" });
    this.drop();
  }

  /** Keep the words heard so far as a phrase now, and stop without waiting for the browser (sending a message). */
  flush(): void {
    const left = this.s.interim;
    this.s = { ...this.s, interim: "" };
    if (left) this.o.onFinal(left);
    this.abort();
  }

  /** The session cut at once: its late events are ignored. */
  private drop() {
    const rec = this.rec;
    this.rec = null;
    if (this.stopTimer !== null) this.t.clear(this.stopTimer);
    this.stopTimer = null;
    if (rec) {
      try {
        rec.abort();
      } catch {
        /* gone */
      }
    }
    this.set({ phase: "idle", interim: "" });
  }

  toggle(): void {
    if (this.s.on) this.stop();
    else this.start();
  }

  /** Another language: kept, and a live session ends and comes back in it (whatever is heard meanwhile counts). */
  setLang(lang: string): void {
    if (!lang || lang === this.s.lang) return;
    this.triedLocal = false;
    this.set({ lang, local: false });
    if (this.s.on && this.rec) {
      try {
        this.rec.stop();
      } catch {
        /* ending */
      }
    }
  }

  clearMessage(): void {
    if (this.s.error || this.s.notice) this.set({ error: null, notice: null });
  }

  dispose(): void {
    this.off();
    this.disposed = true;
    const rec = this.rec;
    this.rec = null;
    if (this.stopTimer !== null) this.t.clear(this.stopTimer);
    if (rec) {
      try {
        rec.abort();
      } catch {
        /* gone */
      }
    }
  }
}
