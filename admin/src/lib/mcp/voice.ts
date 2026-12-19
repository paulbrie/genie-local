import "server-only";

import { db } from "@/db";
import type { VoiceFocusView } from "@/lib/chief/voice-follow-core";

import { voiceCallOn } from "../voice/core";
import { mcpEnabled } from "./core";
import { getOwner } from "./store";
import { focusForSubject, subjectEmail, voiceFocusStore } from "./voice-focus";

// The voice focus as the Chief of Staff page's chat route reads it (src/lib/chief/index.ts): each read of the page
// noted (in memory, never the database), and the focus handed to the connector's owner's own session only: a session
// `user:<their email>`, never another person's, never the shared password login's. The owner is read from the
// database at most once a minute; with the connector off in this process (a dev admin without MCP_ON_DEV) and voice
// calls off too (VOICE_CALL: a call's tools set the same focus), nobody.
// See AGENTS.md "The Claude connector", the voice focus.

const g = globalThis as unknown as { __voiceOwner?: { at: number; email: string | null } };

/** The connector's owner, kept a minute (none before migration 0050, or while it can't be read). */
async function ownerNow(): Promise<string | null> {
  const c = g.__voiceOwner;
  if (c && Date.now() - c.at < 60_000) return c.email;
  const email = await getOwner(db).catch(() => null);
  g.__voiceOwner = { at: Date.now(), email: email ? email.trim().toLowerCase() : null };
  return g.__voiceOwner.email;
}

export const chiefVoice = {
  /** a page of this session read the chat now */
  poll: (subject: string) => voiceFocusStore().polled(subject),
  /** the owner's focus (null: none now) for the owner's session; undefined for anyone else (the key stays out of the answer) */
  async focus(subject: string): Promise<VoiceFocusView | null | undefined> {
    const on = mcpEnabled({ NODE_ENV: process.env.NODE_ENV, MCP: process.env.MCP, MCP_ON_DEV: process.env.MCP_ON_DEV }) || voiceCallOn({ VOICE_CALL: process.env.VOICE_CALL });
    if (!subjectEmail(subject) || !on) return undefined;
    return focusForSubject(voiceFocusStore(), subject, await ownerNow());
  },
};
