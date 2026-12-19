// The Chief of Staff page following Claude's voice (voice-follow-core.test.ts): when the owner talks to Claude through
// the connector (src/lib/mcp) and it shows, reads, answers or opens a thread, the server keeps that thread as the
// owner's "voice focus" for 10 minutes (src/lib/mcp/voice-focus.ts), and the page's 5 s read hands it to the owner's
// own session only (`voiceFocus`). This is the page's rule for what to do with one: open that thread as a click would,
// offer a small "Show" chip instead, wait for the tab to be seen, or leave it. Pure, client-safe. See AGENTS.md "The
// Claude connector", the voice focus.

/** The voice focus as `GET /api/chief/chat` hands it to the owner: the thread ("T-12", or "main"), its id, when. */
export type VoiceFocusView = { thread: string; id: string; at: string };

export const VOICE_FOLLOW = {
  /** a focus older than this is never acted on (a page opened late, a tab seen again late, a reload) */
  maxAgeMs: 60_000,
  /** the quiet note in the thread's header ("Shown by Claude · voice") */
  noteMs: 4_000,
  /** the chip offered instead of a switch ("Claude is on T-12 · Show") */
  chipMs: 30_000,
  /** a field focused or typed in this recently means the person is typing */
  typingMs: 5_000,
} as const;

/** The browser's setting (localStorage): "off" stops the switches, the chip stays. */
export const FOLLOW_VOICE_KEY = "admin.chief.followVoice";
/** This tab's last focus acted on (sessionStorage), so a reload never plays it again. */
export const VOICE_ACTED_KEY = "admin.chief.voiceActed";

/** A focus's thread: a number, or null for the main chat; undefined when it is neither. */
export function focusThread(v: string | null | undefined): number | null | undefined {
  if (v === "main") return null;
  const m = /^T-(\d{1,9})$/.exec(v ?? "");
  const n = m ? Number(m[1]) : 0;
  return n > 0 ? n : undefined;
}

/** What the person is in the middle of, as the page sees it. */
export type Busy = {
  /** a draft in the chat bar (words or attachments) or in any box of the page, or a field focused or typed in within the last 5 s */
  typing: boolean;
  /** the microphone of the chat bar is on */
  dictating: boolean;
  /** an attachment is still being sent */
  uploading: boolean;
  /** a modal dialog, a menu or the pictures' lightbox is open */
  dialog: boolean;
  /** the focus is inside a decision's card */
  inCard: boolean;
};

export const isBusy = (b: Busy) => b.typing || b.dictating || b.uploading || b.dialog || b.inCard;

export type VoiceFacts = {
  focus: { id: string; thread: number | null; ageMs: number } | null;
  /** the last focus this tab acted on (or let go) */
  lastActed: string | null;
  /** the tab is seen */
  visible: boolean;
  /** "Follow Claude's voice" (default on) */
  follow: boolean;
  busy: Busy;
  /** the thread open on the page, and whether a voice focus opened it (not the person) */
  threadId: number | null;
  openedByVoice: boolean;
  /** the Decisions tab is on screen (the Chat or, on a phone, the Threads tab otherwise) */
  onDecisions: boolean;
};

/**
 * What to do with the voice focus:
 * - `switch`: open its thread as a click on its row would (the Chat tab, on a phone the thread), with the note;
 * - `chip`: offer "Claude is on T-12 · Show" instead (the person is busy, or follows not), 30 s;
 * - `wait`: the tab isn't seen: decide when it is, if the focus is still under 60 s old;
 * - `drop`: let it go, showing nothing (too old, already on screen, or the main chat over a thread the person opened);
 * - `none`: nothing new (no focus, or this one was acted on already).
 * `switch`, `chip` and `drop` make it acted on: it never pulls the page again, so a person's own click always wins.
 */
export function voiceAction(f: VoiceFacts): "switch" | "chip" | "wait" | "drop" | "none" {
  const v = f.focus;
  if (!v || v.id === f.lastActed) return "none";
  if (v.ageMs >= VOICE_FOLLOW.maxAgeMs) return "drop";
  if (!f.visible) return "wait";
  if (v.thread === null) {
    // the main chat: shown already, or behind a thread the person opened themselves (that one stays)
    if (f.threadId === null && !f.onDecisions) return "drop";
    if (f.threadId !== null && !f.openedByVoice) return "drop";
  } else if (v.thread === f.threadId && !f.onDecisions) return "drop";
  if (!f.follow || isBusy(f.busy)) return "chip";
  return "switch";
}

/** The chip's words: "Claude is on T-12", "Claude is on the main chat". */
export const chipWords = (thread: number | null) => `Claude is on ${thread === null ? "the main chat" : `T-${thread}`}`;
