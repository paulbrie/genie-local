// Who carries a voice call's sound (AGENTS.md "The voice call in the admin"): the server mints what the owner's page
// needs to start one, behind one interface. Part 1 has two: the stand-in (no sound, no outside service: the page's own
// scripted agent, for tests and a developer's hands; only with VOICE_STAND_IN=1 and never in production) and the seam
// for ElevenLabs, which part 2 fills (an account, its key in voice_settings, the agent provisioned): until then it says
// it isn't configured and mints nothing. Nothing here calls any outside service.

import { standInAllowed, type CallRow, type ProviderName, type VoiceEnv, type VoiceSettings } from "./core";

/** What the page starts a call with. */
export type VoiceSession =
  /** the page drives its stand-in agent: nothing to fetch */
  | { kind: "stand-in" }
  /** part 2: a WebRTC conversation token for the private agent (minted per call, never kept) */
  | { kind: "elevenlabs"; conversationToken: string; agentId: string };

export class VoiceNotConfigured extends Error {}

export interface VoiceProvider {
  readonly name: ProviderName;
  /** whether it can start a call now; why not, in words */
  configured(): { ok: true } | { ok: false; why: string };
  /** what the page needs for this call (a token minted for it, or nothing for the stand-in) */
  mint(call: Pick<CallRow, "id" | "ownerEmail" | "expiresAt">): Promise<VoiceSession>;
}

/** The stand-in: the page's scripted agent; no sound leaves the browser, nothing is fetched. */
export const standInProvider: VoiceProvider = {
  name: "stand-in",
  configured: () => ({ ok: true }),
  mint: async () => ({ kind: "stand-in" }),
};

/** Why ElevenLabs can't carry a call yet. */
export const ELEVENLABS_NOT_CONFIGURED =
  "Voice calls aren't set up on this server yet: they need an ElevenLabs account, its key and the agent (part 2, with the owner). Nothing was started.";

/**
 * ElevenLabs (part 2 fills it: GET /v1/convai/conversation/token?agent_id=… with the key from voice_settings, decrypted
 * by src/lib/crypto.ts). Not configured until then, whatever the settings hold: it mints nothing and calls no one.
 */
export function elevenLabsProvider(settings: Pick<VoiceSettings, "keySet" | "agentId">): VoiceProvider {
  const why = settings.keySet && settings.agentId ? `${ELEVENLABS_NOT_CONFIGURED} (A key and an agent are kept, but this build has no ElevenLabs adapter.)` : ELEVENLABS_NOT_CONFIGURED;
  return {
    name: "elevenlabs",
    configured: () => ({ ok: false, why }),
    mint: async () => {
      throw new VoiceNotConfigured(why);
    },
  };
}

/**
 * The provider for a call now: ElevenLabs when a key is kept (part 2); else the stand-in where it is allowed (a test
 * instance with VOICE_STAND_IN=1, never production); else ElevenLabs' "not configured". In production VOICE_STAND_IN is
 * ignored and said so in the log: a call never silently goes to the stand-in there.
 */
export function pickProvider(env: VoiceEnv, settings: Pick<VoiceSettings, "keySet" | "agentId">, log: (line: string) => void = console.warn): VoiceProvider {
  if (settings.keySet) return elevenLabsProvider(settings);
  if (standInAllowed(env)) return standInProvider;
  if (env.VOICE_STAND_IN === "1") log("[voice] VOICE_STAND_IN=1 is ignored in production: no stand-in calls here.");
  return elevenLabsProvider(settings);
}
