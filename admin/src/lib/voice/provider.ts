// Who carries a voice call's sound (AGENTS.md "The voice call in the admin"): the server mints what the owner's page
// needs to start one, behind one interface. Two: the stand-in (no sound, no outside service: the page's own scripted
// agent, for tests and a developer's hands; only with VOICE_STAND_IN=1 and never in production) and ElevenLabs, with
// the key kept encrypted in voice_settings and the agent `npm run voice -- agent apply` made: per call, one
// conversation token (WebRTC) or signed URL (WebSocket) for that private agent, nothing else. Until both a key and an
// agent are kept it says so in words and mints nothing; nothing here calls anyone before a call is started.

import { standInAllowed, type CallRow, type ProviderName, type VoiceEnv, type VoiceSettings } from "./core";
import { ElevenLabsError, elevenLabs } from "./elevenlabs";
import type { Transport } from "./elevenlabs-core";

/** What the page starts a call with: nothing for the stand-in; for ElevenLabs, what was minted for this call only. */
export type VoiceSession =
  /** the page drives its stand-in agent: nothing to fetch */
  | { kind: "stand-in" }
  /** a WebRTC conversation token for the private agent (minted per call, never kept) */
  | { kind: "elevenlabs"; transport: "webrtc"; conversationToken: string }
  /** a signed WebSocket URL for the private agent (minted per call, never kept; it must start within 15 minutes) */
  | { kind: "elevenlabs"; transport: "websocket"; signedUrl: string };

/** Not set up: why, in words (the start route's 503). */
export class VoiceNotConfigured extends Error {}

/** Set up, but the minting failed: why, in words, and a short code for the log (the start route's 502). */
export class VoiceMintFailed extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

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

/** Why ElevenLabs can't carry a call: no key kept. */
export const ELEVENLABS_NOT_CONFIGURED =
  "Voice calls aren't set up on this server yet: the ElevenLabs key isn't kept (on the box: npm run -s voice -- key set, then agent plan and agent apply). Nothing was started.";

/** A key, but no agent made. */
export const ELEVENLABS_NO_AGENT = "The ElevenLabs key is kept but the agent isn't made yet (on the box: npm run -s voice -- agent plan, then agent apply). Nothing was started.";

/** The key kept can't be read (APP_ENC_KEY changed since it was set). */
export const ELEVENLABS_KEY_UNREADABLE = "The ElevenLabs key kept on this server can't be read (APP_ENC_KEY changed since it was set?): set it again on the box with npm run -s voice -- key set. Nothing was started.";

/** What the ElevenLabs provider needs of the app: the key (decrypted when a call starts), where their API is, how to carry the call. */
export type ElevenLabsDeps = {
  key(): Promise<string | null>;
  base: string;
  transport: Transport;
  fetch?: typeof fetch;
  log?: (line: string) => void;
};

/**
 * ElevenLabs: configured once a key and an agent are kept. `mint` decrypts the key, asks ElevenLabs for one
 * conversation token (or signed URL) for the agent, and answers only that; the call's row is ended by the route when
 * it fails. The key never leaves this function, and no failure carries it.
 */
export function elevenLabsProvider(settings: Pick<VoiceSettings, "keySet" | "agentId">, deps?: ElevenLabsDeps): VoiceProvider {
  const why = !settings.keySet ? ELEVENLABS_NOT_CONFIGURED : !settings.agentId ? ELEVENLABS_NO_AGENT : !deps ? ELEVENLABS_NOT_CONFIGURED : null;
  return {
    name: "elevenlabs",
    configured: () => (why ? { ok: false, why } : { ok: true }),
    mint: async (call) => {
      if (why || !deps || !settings.agentId) throw new VoiceNotConfigured(why ?? ELEVENLABS_NOT_CONFIGURED);
      let key: string | null;
      try {
        key = await deps.key();
      } catch {
        throw new VoiceMintFailed(ELEVENLABS_KEY_UNREADABLE, "key_unreadable");
      }
      if (!key) throw new VoiceMintFailed(ELEVENLABS_NOT_CONFIGURED, "no_key");
      const client = elevenLabs({ key, base: deps.base, fetch: deps.fetch });
      try {
        if (deps.transport === "websocket") return { kind: "elevenlabs", transport: "websocket", signedUrl: (await client.signedUrl(settings.agentId)).signedUrl };
        const t = await client.conversationToken(settings.agentId);
        if (t.conversationId) deps.log?.(`[voice] call ${call.id} is ElevenLabs conversation ${t.conversationId.replace(/[^\w-]/g, "").slice(0, 64)}`);
        return { kind: "elevenlabs", transport: "webrtc", conversationToken: t.token };
      } catch (e) {
        if (e instanceof ElevenLabsError) throw new VoiceMintFailed(`${e.message} Nothing was started.`, `elevenlabs_${e.kind}${e.status ? `_${e.status}` : ""}`);
        throw new VoiceMintFailed("The call couldn't start: ElevenLabs' answer couldn't be read. Nothing was started.", "elevenlabs_other");
      }
    },
  };
}

/**
 * The provider for a call now: ElevenLabs when a key is kept; else the stand-in where it is allowed (a test instance
 * with VOICE_STAND_IN=1, never production); else ElevenLabs' "not configured". In production VOICE_STAND_IN is ignored
 * and said so in the log: a call never silently goes to the stand-in there.
 */
export function pickProvider(env: VoiceEnv, settings: Pick<VoiceSettings, "keySet" | "agentId">, log: (line: string) => void = console.warn, el?: ElevenLabsDeps): VoiceProvider {
  if (settings.keySet) return elevenLabsProvider(settings, el);
  if (standInAllowed(env)) return standInProvider;
  if (env.VOICE_STAND_IN === "1") log("[voice] VOICE_STAND_IN=1 is ignored in production: no stand-in calls here.");
  return elevenLabsProvider(settings, el);
}
