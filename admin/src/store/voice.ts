"use client";

import { Subject } from "subjecto";

/**
 * Settings for the spoken terminal alerts (see <TerminalVoiceMonitor>). Persisted
 * to localStorage so a browser remembers whether you want to be talked to.
 *
 * - `enabled`     — master on/off for the whole feature.
 * - `rate`        — utterance speed (0.5–2, 1 = normal).
 * - `voiceURI`    — a specific installed browser voice, or null to let the browser
 *                   pick.
 * - `jarvis`      — "Jarvis mode": instead of the fixed "<name> finished" alerts,
 *                   an LLM (Claude, via the server's CLI) watches every terminal
 *                   and decides when to speak a natural, non-repetitive update.
 *                   Requires `enabled`. See <TerminalNarrator> and /api/narrate.
 */
export type VoiceSettings = {
  enabled: boolean;
  rate: number;
  voiceURI: string | null;
  jarvis: boolean;
};

const KEY = "admin.terminals.voice";
const DEFAULTS: VoiceSettings = {
  enabled: false,
  rate: 1,
  voiceURI: null,
  jarvis: false,
};

// Start from defaults for a stable first render; `hydrateVoice()` loads the saved
// choice after mount (mirrors the terminal dock's localStorage handling).
export const voice = new Subject<VoiceSettings>(DEFAULTS, {
  name: "terminalVoice",
});

function persist(s: VoiceSettings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* private mode / no storage */
  }
}

/**
 * Read a saved value. Only the fields above are kept, so an old save that still
 * has `engine` / `kokoroVoice` (the removed Kokoro voice) loads and speaks with
 * the browser voice. Null for nothing saved or malformed.
 */
export function parseVoice(raw: string | null): VoiceSettings | null {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw);
    if (!s || typeof s !== "object") return null;
    return {
      enabled: !!s.enabled,
      rate:
        typeof s.rate === "number" ? Math.min(2, Math.max(0.5, s.rate)) : 1,
      voiceURI: typeof s.voiceURI === "string" ? s.voiceURI : null,
      jarvis: !!s.jarvis,
    };
  } catch {
    return null;
  }
}

/** Restore persisted settings. Call once, client-side, after mount. */
export function hydrateVoice() {
  try {
    const s = parseVoice(localStorage.getItem(KEY));
    if (s) voice.next(s);
  } catch {
    /* no storage */
  }
}

/** Patch settings (persisted). */
export function setVoice(patch: Partial<VoiceSettings>) {
  const next = { ...voice.getValue(), ...patch };
  persist(next);
  voice.next(next);
}
