import "server-only";

import { db } from "@/db";
import { viewerOfRequest } from "@/lib/chief";
import { decrypt } from "@/lib/crypto";
import { connectorToolDeps } from "@/lib/mcp";
import { getOwner, userAccess } from "@/lib/mcp/store";
import { toolRunner } from "@/lib/mcp/tools";
import { RateLimiter } from "@/lib/portal/core";

import { voiceApi, type VoiceApi } from "./api";
import { VoiceConfirms, type VoiceEnv } from "./core";
import { elevenLabsBase, transportOf } from "./elevenlabs-core";
import { pickProvider, type ElevenLabsDeps } from "./provider";
import * as store from "./store";

// The voice call in the admin in the app: its handlers on the app's database, the session's viewer, the Claude
// connector's owner and tools (src/lib/mcp/index.ts connectorToolDeps: the same reads, chat, voice focus, closed
// projects and audit), one limiter and one set of held confirmations a process, and ElevenLabs' side: the key read and
// decrypted (APP_ENC_KEY, src/lib/crypto.ts) only when a call starts, never kept in memory. See AGENTS.md "The voice
// call in the admin".

const g = globalThis as unknown as { __voiceApi?: VoiceApi };

/** The handlers of /api/voice/call and /api/voice/tool, one per process. */
export function voiceRoutes(): VoiceApi {
  return (g.__voiceApi ??= makeRoutes());
}

function makeRoutes(): VoiceApi {
  const env: VoiceEnv = {
    VOICE_CALL: process.env.VOICE_CALL,
    VOICE_STAND_IN: process.env.VOICE_STAND_IN,
    NODE_ENV: process.env.NODE_ENV,
    VOICE_TRANSPORT: process.env.VOICE_TRANSPORT,
    ELEVENLABS_API_BASE: process.env.ELEVENLABS_API_BASE,
  };
  const el: ElevenLabsDeps = {
    // (read and decrypted for each call's start only)
    key: async () => {
      const enc = await store.getKeyEnc(db);
      return enc ? decrypt(enc) : null;
    },
    base: elevenLabsBase(env),
    transport: transportOf(env),
    log: (line) => console.warn(line),
  };
  return voiceApi({
    env,
    store: {
      settings: () => store.getSettings(db),
      activeCall: (owner) => store.activeCall(db, owner),
      getCall: (id) => store.getCall(db, id),
      start: (c) => store.startCall(db, c),
      end: (id, how) => store.endCall(db, id, how),
      usage: (owner) => store.usage(db, owner),
      bump: (id, d) => store.bumpCall(db, id, d),
      writesSince: (subject, ms) => store.writesSince(db, subject, ms),
    },
    owner: () => getOwner(db).catch(() => null),
    access: (email) => userAccess(db, email),
    who: viewerOfRequest,
    provider: (settings) => pickProvider(env, settings, console.warn, el),
    // (the Chief of Staff page as the tools' link: this admin's own, under its basePath)
    runner: (caller) => toolRunner(connectorToolDeps(`${process.env.APP_BASE_PATH ?? "/admin"}/chief`), caller),
    confirms: new VoiceConfirms(),
    limiter: new RateLimiter(),
  });
}
