"use client";

import { Mic, MicOff, X } from "lucide-react";
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { insertAtCursor } from "@/components/dictation";
import { Button } from "@/components/ui/button";
import { DICTATE_ARIA_KEYS, DICTATE_KEYS, DICTATION_PRIVACY, interimParts, isDictateKey, speechLangName } from "@/lib/speech-input-core";
import { type SpeechInput, useSpeechInput } from "@/lib/use-speech-input";

/** Without a word for this long, dictation stops by itself (the microphone isn't left on). */
const IDLE_STOP_MS = 120_000;

type Sel = { start: number; end: number };

/** The page's dictations listening now, each its stop: one starting stops the others (one microphone, one box). */
const listening = new Set<() => void>();

/** Marks a box's own area (the rail's New request box): the keys pressed in it dictate there, not in the chat bar. */
export const OWN_DICTATION = "data-own-dictation";

/**
 * Dictation for the chat bar's box (the same Web Speech input as the terminals' Talk and the task forms' Voice, through
 * `useSpeechInput`): each final phrase goes in at the box's caret through `insertAtCursor` (Undo takes it back), the
 * words not final yet are drawn muted at the caret (`InterimGhost`), and nothing is ever sent by it. The keys:
 * Ctrl+Shift+Space starts and stops it anywhere on the page (not in a terminal or a dialog), Esc stops it. A second
 * box with its own (the rail's New request box: `within`, its area marked OWN_DICTATION) takes the keys pressed in that
 * area, the chat bar the others; only one listens at a time.
 */
export function useChatDictation(box: RefObject<HTMLTextAreaElement | null>, enabled: boolean, within?: RefObject<HTMLElement | null>) {
  const [sel, setSel] = useState<Sel | null>(null);
  const speech = useSpeechInput({
    onText: (t) => {
      const el = box.current;
      if (!el) return;
      const caret = insertAtCursor(el, t);
      if (caret !== null) setSel({ start: caret, end: caret });
    },
    keepInterimOnEnd: true,
    idleStopMs: IDLE_STOP_MS,
  });
  // (turned off while on, a voice call starting: the two never listen at once) it stops
  useEffect(() => {
    if (!enabled && speech.listening) speech.stop();
  }, [enabled, speech]);
  // listening, it is the page's one: another box starting stops it
  const { stop } = speech;
  useEffect(() => {
    if (!speech.listening) return;
    listening.add(stop);
    return () => {
      listening.delete(stop);
    };
  }, [speech.listening, stop]);
  /** where the caret is in the box (its selection survives a blur: the words go there even after a tap elsewhere) */
  const track = useCallback((el: HTMLTextAreaElement) => setSel({ start: el.selectionStart, end: el.selectionEnd }), []);

  /** The microphone pressed (or the keys): start or stop; on a computer the box takes the focus, to see the caret. */
  const press = useCallback(() => {
    const el = box.current;
    if (speech.unsupported || !enabled) {
      el?.focus();
      return;
    }
    if (!speech.listening && el && document.activeElement !== el && !window.matchMedia("(pointer: coarse)").matches) {
      el.focus({ preventScroll: true });
      track(el);
    }
    if (!speech.listening) for (const other of listening) if (other !== speech.stop) other();
    speech.toggle();
  }, [box, enabled, speech, track]);

  // The keys, page-wide while the bar is there: never in a terminal or a dialog (a native one too: the pictures'
  // lightbox, whose Esc closes it and nothing else). The box handles its own Esc.
  const live = useRef({ press, speech });
  useEffect(() => {
    live.current = { press, speech };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target instanceof Element ? e.target : null;
      if (t?.closest(".xterm, dialog, [role='dialog'], [role='alertdialog']")) return;
      // (the keys in a box's own area are its; elsewhere the chat bar's)
      const mine = within ? !!t && !!within.current?.contains(t) : !t?.closest(`[${OWN_DICTATION}]`);
      if (!mine && isDictateKey(e)) return;
      const { press, speech } = live.current;
      if (isDictateKey(e) && !e.repeat) {
        e.preventDefault();
        press();
      } else if (e.key === "Escape" && speech.listening && t !== box.current) {
        speech.stop();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [box, within]);

  return { speech, sel, track, press };
}

/**
 * The words heard and not final yet, drawn at the caret over the box: a copy of its text (before, the words muted,
 * after) in the same grid cell, font and wrapping, while the box's own text is made transparent; the box grows with it
 * (up to its 5 lines) and its value is never touched until a phrase is final. Scrolled with the box, and on to the
 * words' end when they run past 5 lines.
 */
export function InterimGhost({ box, text, sel, interim }: { box: RefObject<HTMLTextAreaElement | null>; text: string; sel: Sel | null; interim: string }) {
  const ghost = useRef<HTMLDivElement>(null);
  const mark = useRef<HTMLSpanElement>(null);
  const parts = interimParts(text, sel?.start ?? text.length, sel?.end ?? sel?.start ?? text.length, interim);

  useLayoutEffect(() => {
    const g = ghost.current;
    const ta = box.current;
    if (!g || !ta) return;
    const cs = getComputedStyle(ta);
    // the box's scrollbar, where it takes room, narrows its text: the copy keeps the same width
    const bar = ta.offsetWidth - ta.clientWidth - parseFloat(cs.borderLeftWidth) - parseFloat(cs.borderRightWidth);
    g.style.paddingRight = `calc(${cs.paddingRight} + ${Math.max(0, bar)}px)`;
    g.scrollTop = ta.scrollTop;
    const m = mark.current;
    if (m) {
      const bottom = m.offsetTop + m.offsetHeight + parseFloat(cs.paddingBottom);
      if (bottom > g.scrollTop + g.clientHeight) g.scrollTop = bottom - g.clientHeight;
    }
  });
  useEffect(() => {
    const ta = box.current;
    if (!ta) return;
    const follow = () => {
      if (ghost.current) ghost.current.scrollTop = ta.scrollTop;
    };
    ta.addEventListener("scroll", follow);
    return () => ta.removeEventListener("scroll", follow);
  }, [box]);

  return (
    <div ref={ghost} className="chf-bar-ghost" aria-hidden>
      {parts.before}
      <span ref={mark} className="chf-bar-interim">
        {parts.interim}
      </span>
      {parts.after}
      {"​"}
    </div>
  );
}

/** The microphone: a real button, pressed or not; where dictation can't work, still focusable and saying why. */
export function DictateButton({ speech, disabled, why, onPress }: { speech: SpeechInput; disabled: boolean; why?: string | null; onPress: () => void }) {
  const on = speech.listening;
  const off = !!speech.unsupported || disabled;
  const name = speech.lang ? speechLangName(speech.lang) : "";
  return (
    <Button
      type="button"
      size="icon-lg"
      variant="outline"
      className="chf-bar-mic"
      data-on={on ? "" : undefined}
      aria-pressed={on}
      aria-disabled={off || undefined}
      aria-label={on ? "Stop dictating" : "Dictate"}
      aria-keyshortcuts={DICTATE_ARIA_KEYS}
      title={
        why ??
        speech.unsupported ??
        (on ? `Listening in ${name} (${speech.lang}): press again, Esc or ${DICTATE_KEYS} to stop. Nothing is sent until you send it.` : `Dictate into the message (${DICTATE_KEYS}); press again or Esc to stop. ${DICTATION_PRIVACY}`)
      }
      // keep the caret (and the focus) where it is in the box
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPress}
    >
      {speech.unsupported ? <MicOff aria-hidden /> : <Mic aria-hidden />}
    </Button>
  );
}

/**
 * Dictation's line in the bar's foot: "Listening… · ro-RO" while on, the language picker (remembered in this browser,
 * shared with the terminals and the task forms), why it can't work here, its errors in plain words, a notice; and a
 * live region saying when it starts and stops.
 */
export function DictationLine({ speech }: { speech: SpeechInput }) {
  const on = speech.listening;
  const name = speech.lang ? speechLangName(speech.lang) : "";
  const say = on ? `Dictation on, ${name}. Escape or the microphone button stops it.` : "Dictation off.";
  return (
    <>
      {on && (
        <span className="chf-dict-live" title={DICTATION_PRIVACY}>
          <span className="chf-dict-dot" aria-hidden />
          {speech.phase === "starting" ? "Starting… allow the microphone if the browser asks" : speech.phase === "installing" ? "Getting the language…" : "Listening…"}
          <span className="chf-mono">· {speech.lang}</span>
        </span>
      )}
      {speech.unsupported ? (
        <span className="chf-dict-why">{speech.unsupported}</span>
      ) : (
        speech.supported &&
        speech.lang && (
          <label className="chf-dict-pick" title={`The language you dictate in, kept in this browser. ${DICTATION_PRIVACY}`}>
            <Mic aria-hidden />
            <select className="chf-dict-lang" value={speech.lang} onChange={(e) => speech.setLang(e.target.value)} aria-label="Dictation language">
              {speech.langChoices.map((l) => (
                <option key={l.value} value={l.value}>
                  {l.label}
                </option>
              ))}
            </select>
          </label>
        )
      )}
      {speech.error && (
        <span className="chf-dict-error" role="alert">
          <span>{speech.error}</span>
          <button type="button" onClick={speech.clearMessage} aria-label="Dismiss the dictation message">
            <X aria-hidden />
          </button>
        </span>
      )}
      {speech.notice && !speech.error && <span className="chf-dict-notice">{speech.notice}</span>}
      <span className="sr-only" aria-live="polite">
        {speech.supported ? say : ""}
      </span>
    </>
  );
}
