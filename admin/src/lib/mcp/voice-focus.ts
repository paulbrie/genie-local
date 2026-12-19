// The owner's "voice focus" (voice-focus.test.ts): the thread the Claude connector last showed, read, answered or opened
// for its owner (show_thread, read_thread, reply_thread, create_task), so the owner's Chief of Staff page can open it
// while they talk (src/lib/chief/voice-follow-core.ts). Kept in this process only, never in the database: per owner
// (the token's person), `{thread, at, id}`, 10 minutes; and per session subject, when its page last read the chat (the
// page asks every 5 s while it is seen), so a tool can say whether a page is open. The connector's routes and the
// chief's are separate bundles of one process: they share it through globalThis, as the peers' bridges share their
// jobs. A restart forgets it, which is fine: it is only where the page should look now. See AGENTS.md "The Claude
// connector", the voice focus.

import type { VoiceFocusView } from "../chief/voice-follow-core";

export const VOICE_FOCUS = {
  /** how long a focus holds */
  ttlMs: 10 * 60_000,
  /** a page that read the chat this recently is open (it reads every 5 s while seen) */
  pageOpenMs: 20_000,
  /** subjects whose last read is kept, at most (the oldest go first) */
  maxSubjects: 500,
} as const;

/** A focus: the thread (null: the main chat), when, and an id the page remembers having acted on. */
export type VoiceFocus = { thread: number | null; at: number; id: string };

/** What a tool learns when it sets the focus. */
export type FocusSet = { focus: VoiceFocus; expiresAt: number; pageOpen: boolean; pageSeenAt: number | null };

const keyOf = (email: string) => email.trim().toLowerCase();
/** A session's email (`user:<email>`), or null: the shared password login has none. */
export const subjectEmail = (subject: string) => (subject.startsWith("user:") && subject.length > 5 ? keyOf(subject.slice(5)) : null);

let counter = 0;
/** An id no earlier focus had, in this process or a restarted one (time, a counter, chance). */
const newId = (now: number) => `vf-${now.toString(36)}-${(++counter).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export class VoiceFocusStore {
  private focuses = new Map<string, VoiceFocus>();
  private polls = new Map<string, number>();
  constructor(private readonly clock: () => number = Date.now) {}

  /** The owner (by email) wants this thread shown (null: the main chat): a new focus, whatever was there. */
  show(email: string, thread: number | null): FocusSet {
    const now = this.clock();
    const focus: VoiceFocus = { thread, at: now, id: newId(now) };
    this.focuses.set(keyOf(email), focus);
    const seen = this.lastPoll(`user:${keyOf(email)}`);
    return { focus, expiresAt: now + VOICE_FOCUS.ttlMs, pageOpen: seen !== null && now - seen < VOICE_FOCUS.pageOpenMs, pageSeenAt: seen };
  }

  /** The owner's focus while it holds (10 minutes), else null. */
  focusOf(email: string): VoiceFocus | null {
    const f = this.focuses.get(keyOf(email));
    if (!f) return null;
    if (this.clock() - f.at >= VOICE_FOCUS.ttlMs) {
      this.focuses.delete(keyOf(email));
      return null;
    }
    return f;
  }

  /** A page of this session read the chat now (no database write: this map only). */
  polled(subject: string): void {
    const s = subject.startsWith("user:") ? `user:${keyOf(subject.slice(5))}` : subject;
    this.polls.delete(s);
    this.polls.set(s, this.clock());
    // (a Map keeps its order of insertion: the first is the least recent)
    while (this.polls.size > VOICE_FOCUS.maxSubjects) this.polls.delete(this.polls.keys().next().value!);
  }

  /** When a page of this session last read the chat, or null. */
  lastPoll(subject: string): number | null {
    const s = subject.startsWith("user:") ? `user:${keyOf(subject.slice(5))}` : subject;
    return this.polls.get(s) ?? null;
  }

  /** Whether a page of the owner's read the chat in the last 20 s, as far as this process can tell. */
  pageOpen(email: string): boolean {
    const seen = this.lastPoll(`user:${keyOf(email)}`);
    return seen !== null && this.clock() - seen < VOICE_FOCUS.pageOpenMs;
  }
}

/** A focus as the page gets it. */
export const focusView = (f: VoiceFocus): VoiceFocusView => ({ thread: f.thread === null ? "main" : `T-${f.thread}`, id: f.id, at: new Date(f.at).toISOString() });

/**
 * What a session's read of the chat gets: the owner's own session (`user:<the owner's email>`) their focus, or null
 * when none holds; anyone else, the shared password login included, undefined (the answer leaves the key out).
 */
export function focusForSubject(store: VoiceFocusStore, subject: string, owner: string | null): VoiceFocusView | null | undefined {
  const email = subjectEmail(subject);
  if (!email || !owner || keyOf(owner) !== email) return undefined;
  const f = store.focusOf(email);
  return f ? focusView(f) : null;
}

const g = globalThis as unknown as { __voiceFocus?: VoiceFocusStore };

/** The process's one store (the connector's tools and the chief's chat route both reach it). */
export const voiceFocusStore = (): VoiceFocusStore => (g.__voiceFocus ??= new VoiceFocusStore());
