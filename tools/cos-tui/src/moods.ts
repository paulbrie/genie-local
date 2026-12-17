// The wisp's mood, read from the chief of staff rather than the box: calm when it is at rest, busy while it works,
// attentive when something waits for the owner (a question it asked, a choice in its terminal), worried when it is
// lost (no terminal, no Claude in it, the admin unreachable) or stuck (at work, and nothing new said for a long while).
// Pure, so moods.test.ts runs it directly.

import type { CosStatus, Snapshot } from "./model.ts";
import type { Mood } from "./wisp.ts";

/** At work with nothing new in the conversation this long: stuck. */
export const STUCK_MS = 20 * 60_000;
/** Not knowing its state this long after starting: lost. */
export const UNKNOWN_MS = 30_000;

export type ChiefReading = {
  status: CosStatus;
  conn: Snapshot["conn"]["state"];
  /** questions open, and whether its terminal shows a choice */
  waiting: number;
  /** a reply's words still arriving */
  streaming: boolean;
  /** since the conversation last changed, ms */
  quietMs: number;
  /** since this app started, ms */
  upMs: number;
};

/** The mood, and why, in a few words (for the wisp's tooltip-less terminal: the header says it). */
export function chiefMood(r: ChiefReading): { mood: Mood; why: string } {
  if (r.status === "missing") return { mood: "worried", why: "no chief of staff terminal" };
  if (r.status === "not-claude") return { mood: "worried", why: "its terminal isn't running Claude" };
  if (r.conn === "error") return { mood: "worried", why: "the admin can't be reached" };
  if (r.status === "unknown" && r.upMs > UNKNOWN_MS) return { mood: "worried", why: "its state can't be read" };
  if (r.status === "working" && !r.streaming && r.quietMs > STUCK_MS) return { mood: "worried", why: "at work, nothing new for a while" };
  if (r.status === "prompt" || r.waiting > 0) return { mood: "attentive", why: r.status === "prompt" ? "waiting on a choice" : "waiting for you" };
  if (r.status === "working" || r.streaming) return { mood: "busy", why: "at work" };
  return { mood: "calm", why: "at rest" };
}
