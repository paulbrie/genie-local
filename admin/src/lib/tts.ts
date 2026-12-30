"use client";

import { speak as browserSpeak } from "@/lib/speech";
import type { VoiceSettings } from "@/store/voice";

/**
 * Entry point for spoken output, used by every caller (alerts, the Jarvis
 * narrator, Q&A answers, the settings Test button). The only voice is the
 * browser's own (Web Speech `speechSynthesis`, src/lib/speech.ts); the on-box
 * Kokoro voice was removed on 2026-12-30 (ticket #979).
 */
export function say(
  text: string,
  cfg: VoiceSettings,
  opts: { interrupt?: boolean } = {},
): void {
  const t = text?.trim();
  if (!t) return;
  browserSpeak(t, {
    rate: cfg.rate,
    voiceURI: cfg.voiceURI,
    interrupt: opts.interrupt,
  });
}
