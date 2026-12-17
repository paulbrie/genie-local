// What the composer must not send as it is. What's typed here goes straight into the chief of staff's Claude Code
// terminal: ":q" or "quit", meant to close this app, would arrive there as a message, and "/exit" would end its
// session. So a word that means "close" offers to close this app, and a slash command that would end, wipe or swap the
// chief of staff's session asks first, its safe answer the default. Pure, so guard.test.ts runs it directly.

/** Typed alone, these mean "close this app": they offer that instead of being sent. */
export const LEAVE_WORDS: readonly string[] = [":q", "q", ":quit", "quit", "exit", ":q!", ":wq", ":x", ":qa", ":qa!", ":exit", "bye"];

/** Whether a message is only a word meaning "close this app". */
export function isLeaveWord(text: string): boolean {
  return LEAVE_WORDS.includes(text.trim().toLowerCase());
}

/**
 * Claude Code's slash commands that end, wipe or swap the session they're typed into, and what each would do to the
 * chief of staff's. `close` is true for the ones meant, most likely, to close this app.
 */
export const RISKY_COMMANDS: Readonly<Record<string, { does: string; close?: boolean }>> = {
  "/exit": { does: "ends the chief of staff's Claude session", close: true },
  "/quit": { does: "ends the chief of staff's Claude session", close: true },
  "/clear": { does: "wipes the chief of staff's conversation: all it holds of today's work" },
  "/reset": { does: "wipes the chief of staff's conversation: all it holds of today's work" },
  "/new": { does: "starts the chief of staff on a new, empty conversation" },
  "/compact": { does: "folds the chief of staff's conversation into a summary; details it holds now are lost" },
  "/resume": { does: "swaps the chief of staff's conversation for another one" },
  "/rewind": { does: "takes the chief of staff's conversation (and maybe its edits) back to an earlier point" },
  "/logout": { does: "signs the chief of staff's Claude Code out: it stops until someone signs in at its terminal" },
  "/login": { does: "starts a sign-in in the chief of staff's terminal, which waits there until it's done" },
};

export type Guarded =
  | { kind: "send" }
  /** a word that means "close this app" */
  | { kind: "leave"; word: string }
  /** a slash command that would end, wipe or swap the chief of staff's session */
  | { kind: "risky"; command: string; does: string; close: boolean };

/** What to do with a message about to be sent: send it, offer to close this app, or ask first. */
export function guard(message: string): Guarded {
  const text = message.trim();
  if (isLeaveWord(text)) return { kind: "leave", word: text };
  const command = /^\/([a-z][\w-]*)(?:\s|$)/i.exec(text)?.[1]?.toLowerCase();
  const risky = command ? RISKY_COMMANDS[`/${command}`] : undefined;
  if (command && risky) return { kind: "risky", command: `/${command}`, does: risky.does, close: risky.close === true };
  return { kind: "send" };
}
