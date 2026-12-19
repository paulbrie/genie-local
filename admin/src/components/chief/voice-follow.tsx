"use client";

import { AudioLines, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { ChatData } from "@/lib/chief/chat-api";
import { chipWords, focusThread, FOLLOW_VOICE_KEY, VOICE_ACTED_KEY, VOICE_FOLLOW, voiceAction, type Busy } from "@/lib/chief/voice-follow-core";

import "./voice-follow.css";

// The Chief of Staff page following Claude's voice (the Claude connector's voice focus): the page's 5 s read brings the
// owner's voice focus (their session only); a new one opens its thread as a click on its row would, with a quiet note
// in the thread's header, or, while the person is typing, dictating, sending a file, in a dialog or a decision's card,
// or with "Follow Claude's voice" off, offers a small "Claude is on T-12 · Show" chip instead. The rule is
// voice-follow-core.ts's (pure, tested). Never moves the keyboard's focus. See AGENTS.md "The Claude connector", the voice focus.

type Ready = Extract<ChatData, { ready: true }>;

/** A field a person types or chooses in. */
const FIELD = 'input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="range"]), textarea, select, [contenteditable=""], [contenteditable="true"]';
/** What, open, means the person is busy with something else: a modal dialog (the app's, the pictures' lightbox), a menu, a list being chosen from. */
const MODAL = 'dialog[open], [role="alertdialog"], [aria-modal="true"], [data-slot="dialog-content"], [role="menu"], [role="listbox"]';

/** (a voice call's own panel is not "something else": what is typed there is the call, which the page follows) */
const isField = (t: EventTarget | null): boolean => t instanceof Element && t.matches(FIELD) && !t.closest("[data-voice-call]");
const shown = (el: Element) => el.getClientRects().length > 0;

/**
 * What the person is in the middle of, read from the page itself (so the chat bar and the cards need not tell): a draft
 * in any box of the page or files in the chat bar's tray; a field focused, typed in or left in the last 5 s (a cursor
 * resting in an empty box for longer is not typing: the switch moves no focus, and the bar then writes where the page
 * shows); the microphone on; a file still being sent; a modal dialog or a menu open; the focus in a decision's card.
 */
function busyNow(lastFieldAt: number): Busy {
  const page = document.querySelector("main.chf");
  const drafts = page ? [...page.querySelectorAll("textarea")].some((t) => t.value.trim() !== "") : false;
  const tray = document.querySelectorAll(".chf-tray-item");
  const active = document.activeElement;
  return {
    typing: drafts || tray.length > 0 || Date.now() - lastFieldAt < VOICE_FOLLOW.typingMs,
    dictating: !!document.querySelector('.chf-bar-mic[aria-pressed="true"]'),
    uploading: !!document.querySelector('.chf-tray-item[data-state="sending"]'),
    dialog: [...document.querySelectorAll(MODAL)].some(shown),
    inCard: !!active?.closest(".chf-card, .chf-tdec, .chf-needs"),
  };
}

const readFollow = () => {
  try {
    return localStorage.getItem(FOLLOW_VOICE_KEY) !== "off";
  } catch {
    return true;
  }
};

export type VoiceFollow = {
  /** the note for the open thread's header (null: none now) */
  headNote: ReactNode;
  /** the chip, or the main chat's note, in a row of its own under the page header (null: none) */
  layer: ReactNode;
  /** "Follow Claude's voice", for the chat bar: only on the connector's owner's page */
  toggle: ReactNode;
};

/**
 * The page's side: what a new voice focus does. `open` is the page's own "open this thread" (null: the main chat), the
 * one a click on a rail row calls (the Chat tab, on a phone the thread; the address and `seen` follow from it).
 */
export function useVoiceFollow({ chat, threadId, onDecisions, open }: { chat: Ready | null; threadId: number | null; onDecisions: boolean; open: (thread: number | null) => void }): VoiceFollow {
  const focus = chat?.voiceFocus ?? null;
  const owner = !!chat && "voiceFocus" in chat;
  const [follow, setFollow] = useState(() => (typeof window === "undefined" ? true : readFollow()));
  const [visible, setVisible] = useState(() => typeof document === "undefined" || document.visibilityState === "visible");
  const [chip, setChip] = useState<{ thread: number | null; id: string } | null>(null);
  const [note, setNote] = useState<{ thread: number | null; id: string } | null>(null);
  const acted = useRef<string | null | undefined>(undefined);
  const voiceOpened = useRef<number | null>(null);
  const lastFieldAt = useRef(0);
  const receivedAt = useRef(0);

  // the tab being seen
  useEffect(() => {
    const seen = () => setVisible(document.visibilityState === "visible");
    seen();
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, []);

  // a field focused, typed in or left: the person is typing (for 5 s)
  useEffect(() => {
    const touched = (e: Event) => {
      if (isField(e.target)) lastFieldAt.current = Date.now();
    };
    for (const k of ["focusin", "focusout", "keydown", "input", "compositionupdate"]) document.addEventListener(k, touched, true);
    return () => {
      for (const k of ["focusin", "focusout", "keydown", "input", "compositionupdate"]) document.removeEventListener(k, touched, true);
    };
  }, []);

  // when this read arrived here (the focus's age is the server's, plus the time since)
  const serverNow = chat?.now ?? null;
  useEffect(() => {
    receivedAt.current = Date.now();
  }, [serverNow]);

  // the person opened another thread (or the main chat) themselves: it is theirs, a main-chat focus won't close it
  useEffect(() => {
    if (threadId !== voiceOpened.current) voiceOpened.current = null;
  }, [threadId]);

  const markActed = useCallback((id: string) => {
    acted.current = id;
    try {
      sessionStorage.setItem(VOICE_ACTED_KEY, id);
    } catch {
      // (private mode: this tab's memory only)
    }
  }, []);

  const show = useCallback(
    (thread: number | null, id: string) => {
      voiceOpened.current = thread;
      setChip(null);
      setNote({ thread, id });
      open(thread);
    },
    [open],
  );

  // a focus not acted on yet: the rule says what to do
  useEffect(() => {
    if (!focus || !serverNow) return;
    const thread = focusThread(focus.thread);
    if (thread === undefined) return;
    if (acted.current === undefined) {
      try {
        acted.current = sessionStorage.getItem(VOICE_ACTED_KEY);
      } catch {
        acted.current = null;
      }
    }
    const ageMs = Date.parse(serverNow) - Date.parse(focus.at) + (Date.now() - receivedAt.current);
    const what = voiceAction({
      focus: { id: focus.id, thread, ageMs },
      lastActed: acted.current,
      visible,
      follow,
      busy: busyNow(lastFieldAt.current),
      threadId,
      openedByVoice: threadId !== null && voiceOpened.current === threadId,
      onDecisions,
    });
    if (what === "none" || what === "wait") return;
    markActed(focus.id);
    if (what === "switch") show(thread, focus.id);
    else if (what === "chip") setChip({ thread, id: focus.id });
  }, [focus, serverNow, visible, follow, threadId, onDecisions, markActed, show]);

  // the chip goes after 30 s, or once its thread is on screen anyway (the person opened it)
  useEffect(() => {
    if (!chip) return;
    const t = setTimeout(() => setChip(null), VOICE_FOLLOW.chipMs);
    return () => clearTimeout(t);
  }, [chip]);
  const offered = chip && (onDecisions || chip.thread !== threadId) ? chip : null;
  // (a note whose thread never came on screen doesn't wait for ever)
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(null), 15_000);
    return () => clearTimeout(t);
  }, [note]);

  const noteDone = useCallback(() => setNote(null), []);
  const setFollowing = useCallback((on: boolean) => {
    setFollow(on);
    try {
      localStorage.setItem(FOLLOW_VOICE_KEY, on ? "on" : "off");
    } catch {
      // (this page's memory only)
    }
  }, []);

  const headNote = note && note.thread !== null && note.thread === threadId ? <VoiceNote key={note.id} onDone={noteDone} /> : null;
  const layer =
    offered || (note && note.thread === null) ? (
      <div className="chf-vf-layer">
        {offered ? (
          <VoiceChip thread={offered.thread} onShow={() => show(offered.thread, offered.id)} onDismiss={() => setChip(null)} />
        ) : (
          <VoiceNote key={note!.id} onDone={noteDone} main />
        )}
      </div>
    ) : null;
  const toggle = owner ? <FollowVoiceToggle on={follow} onChange={setFollowing} /> : null;
  return { headNote, layer, toggle };
}

/** "Shown by Claude · voice": quiet, for 4 s, then gone; said politely to a screen reader (its text comes after its region). */
function VoiceNote({ onDone, main = false }: { onDone: () => void; main?: boolean }) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const a = setTimeout(() => setOn(true), 50);
    const b = setTimeout(onDone, VOICE_FOLLOW.noteMs);
    return () => {
      clearTimeout(a);
      clearTimeout(b);
    };
  }, [onDone]);
  const words = main ? "Main chat shown by Claude · voice" : "Shown by Claude · voice";
  return (
    <span className="chf-vf-anchor" data-main={main ? "" : undefined}>
      <span className="chf-vf-live" role="status" aria-live="polite">
        {on && (
          <Tooltip>
            <TooltipTrigger render={<span className="chf-vf-note" data-testid="voice-note" />}>
              <AudioLines aria-hidden /> {words}
            </TooltipTrigger>
            <TooltipContent side="bottom">Claude opened this through the connector, while you talk to it (Follow Claude&apos;s voice, in the chat bar).</TooltipContent>
          </Tooltip>
        )}
      </span>
    </span>
  );
}

/** "Claude is on T-12 · Show": offered when the page didn't move by itself; 30 s, or until acted on. */
function VoiceChip({ thread, onShow, onDismiss }: { thread: number | null; onShow: () => void; onDismiss: () => void }) {
  return (
    <div className="chf-vf-chip" role="status" aria-live="polite" data-testid="voice-chip">
      <AudioLines aria-hidden className="chf-vf-chip-icon" />
      <span>{chipWords(thread)}</span>
      <span aria-hidden>·</span>
      <button type="button" className="chf-vf-show" onClick={onShow}>
        Show
      </button>
      <button type="button" className="chf-vf-x" onClick={onDismiss} aria-label="Dismiss">
        <X aria-hidden />
      </button>
    </div>
  );
}

/** The chat bar's "Follow Claude's voice" (on by default, kept in this browser): off, the chip only, never a switch. */
function FollowVoiceToggle({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={<button type="button" className="chf-vf-toggle" aria-pressed={on} aria-label="Follow Claude's voice" data-testid="follow-voice" onClick={() => onChange(!on)} />}
      >
        <AudioLines aria-hidden /> <span className="chf-hide-phone">follow voice{on ? "" : ": off"}</span>
      </TooltipTrigger>
      <TooltipContent side="top">
        {on
          ? "Follow Claude's voice: on. When Claude shows, reads, answers or opens a thread through the connector, this page opens it (not while you type, dictate or answer a card: then a Show button). Kept in this browser."
          : "Follow Claude's voice: off. The page only offers a Show button when Claude is on a thread. Kept in this browser."}
      </TooltipContent>
    </Tooltip>
  );
}
