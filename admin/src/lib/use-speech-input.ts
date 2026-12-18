"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  DictationController,
  type DictationPhase,
  type DictationSnapshot,
  initialSpeechLang,
  loadSpeechLang,
  recognitionCtorOf,
  saveSpeechLang,
  speechEnv,
  speechLangChoices,
  unsupportedReason,
} from "@/lib/speech-input-core";

/**
 * Voice dictation via the browser's Web Speech API (Chrome and Edge, Safari on macOS and iOS, Firefox 160+ on a
 * computer; see speech-input-core.ts for what each does). Each finalized phrase is handed to `onText`: the terminals
 * forward it to tmux, the task forms and the Chief of Staff page's chat bar put it at the caret. The state machine
 * (restarts after the browser's own stops, errors in plain words, the on-device fallback) is `DictationController`,
 * tested with a fake recognizer; this hook holds one per component.
 *
 * Callers gate the mic UI on `supported` (or show `unsupported`, the reason in a line, as the chat bar does).
 */

export { SPEECH_LANGS } from "@/lib/speech-input-core";

export type SpeechInput = {
  /** Whether this browser exposes the Web Speech API at all. */
  supported: boolean;
  /** Why dictation can't be offered here (no API, plain http), in a line; null when it can be tried. */
  unsupported: string | null;
  /** True while the person wants it on (from the press that starts it to the one that stops it). */
  listening: boolean;
  /** Where the recognizer is: starting (a permission prompt may show), listening, installing a language, stopping. */
  phase: DictationPhase;
  /** The BCP-47 language tag being recognized (e.g. "en-US"). */
  lang: string;
  /** Change the recognition language (persisted; restarts if mid-session). */
  setLang: (lang: string) => void;
  /** The picker's choices: the browser's languages, then en-US, en-GB, ro-RO. */
  langChoices: { value: string; label: string }[];
  /** Live, not-yet-finalized transcript (for an on-screen "…heard so far" hint). */
  interim: string;
  /** The last error in plain words (cleared by the next start), and a notice that isn't one. */
  error: string | null;
  notice: string | null;
  start: () => void;
  stop: () => void;
  toggle: () => void;
  /** Keep the words heard so far as a phrase now and stop at once (before sending a message). */
  flush: () => void;
  clearMessage: () => void;
};

const IDLE: DictationSnapshot = { phase: "idle", on: false, interim: "", lang: "", error: null, notice: null, local: false };

const getCtor = () => (typeof window === "undefined" ? null : recognitionCtorOf(window));

export function useSpeechInput({
  onText,
  onError,
  keepInterimOnEnd = false,
  idleStopMs = 0,
}: {
  /** Called once per finalized phrase, in order. */
  onText: (text: string) => void;
  onError?: (message: string) => void;
  /** Words still interim when a session ends without a final are kept as a phrase. */
  keepInterimOnEnd?: boolean;
  /** Stop by itself after this long without a word (0: never). */
  idleStopMs?: number;
}): SpeechInput {
  const [snap, setSnap] = useState<DictationSnapshot>(IDLE);
  const [env, setEnv] = useState<{ supported: boolean; unsupported: string | null; browserLangs: string[] }>({
    supported: false,
    unsupported: null,
    browserLangs: [],
  });
  const ctl = useRef<DictationController | null>(null);

  // Keep the latest callbacks without re-creating the controller each render.
  const onTextRef = useRef(onText);
  const onErrorRef = useRef(onError);
  useEffect(() => {
    onTextRef.current = onText;
    onErrorRef.current = onError;
  }, [onText, onError]);

  // One controller per mount, made in the browser (the options are read once).
  const opts = useRef({ keepInterimOnEnd, idleStopMs });
  useEffect(() => {
    const browserLangs = [...(navigator.languages?.length ? navigator.languages : [navigator.language || "en-US"])];
    const e = speechEnv({ ua: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints, secure: window.isSecureContext, hasApi: getCtor() !== null });
    const lang = initialSpeechLang(loadSpeechLang(localStorage), browserLangs);
    const c = new DictationController({
      getCtor,
      env: e,
      lang,
      onFinal: (t) => onTextRef.current(t),
      onChange: setSnap,
      onError: (m) => onErrorRef.current?.(m),
      keepInterimOnEnd: opts.current.keepInterimOnEnd,
      idleStopMs: opts.current.idleStopMs,
    });
    ctl.current = c;
    // the browser is only known once mounted (the server's render, and the first in the browser, say "not yet")
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setEnv({ supported: e.hasApi, unsupported: unsupportedReason(e), browserLangs });
    setSnap(c.snapshot);
    return () => {
      c.dispose();
      ctl.current = null;
    };
  }, []);

  const start = useCallback(() => ctl.current?.start(), []);
  const stop = useCallback(() => ctl.current?.stop(), []);
  const toggle = useCallback(() => ctl.current?.toggle(), []);
  const flush = useCallback(() => ctl.current?.flush(), []);
  const clearMessage = useCallback(() => ctl.current?.clearMessage(), []);
  const setLang = useCallback((next: string) => {
    if (!next) return;
    saveSpeechLang(localStorage, next);
    // If mid-session, the recognizer ends and comes back up in `next`.
    ctl.current?.setLang(next);
  }, []);

  const langChoices = useMemo(() => speechLangChoices(env.browserLangs, snap.lang), [env.browserLangs, snap.lang]);

  return {
    supported: env.supported,
    unsupported: env.unsupported,
    listening: snap.on,
    phase: snap.phase,
    lang: snap.lang,
    setLang,
    langChoices,
    interim: snap.interim,
    error: snap.error,
    notice: snap.notice,
    start,
    stop,
    toggle,
    flush,
    clearMessage,
  };
}
