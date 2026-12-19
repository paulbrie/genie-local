// The ElevenLabs driver of a voice call (src/lib/voice/call-core.ts CallDriver): their browser SDK, @elevenlabs/client
// (MIT), loaded only when a call starts (a dynamic import: not in the page's first bundle, nothing fetched from
// ElevenLabs before Talk). The session the server minted for this call (a WebRTC conversation token, or a signed
// WebSocket URL) starts the conversation with the private agent; its client tools are CALL_TOOLS, each run by the page
// with its own session (/api/voice/tool), so the agent reaches this server through the owner's page only. The rules
// (options, states, ends, tool call ids, words) are src/lib/voice/elevenlabs-driver-core.ts, pure and tested.
// See AGENTS.md "The voice call in the admin".

import type { VoiceConversation } from "@elevenlabs/client";

import type { CallDriver, CallLang, CallSession, DriverEvents } from "@/lib/voice/call-core";
import {
  clientToolsFor,
  endOf,
  IncomingEvents,
  languageNote,
  micErrorName,
  modeOf,
  pageNote,
  sessionOptions,
  startFailureWords,
  statusOf,
  StreamedReply,
  type Disconnection,
} from "@/lib/voice/elevenlabs-driver-core";

/** The SDK, fetched once (the voice call's own chunk); a Talk press starts it early, while the microphone is asked. */
let sdk: Promise<typeof import("@elevenlabs/client")> | null = null;
export const loadElevenLabs = () => (sdk ??= import("@elevenlabs/client").catch((e) => ((sdk = null), Promise.reject(e))));

export const SDK_LOAD_FAILED = "The voice call's software couldn't be loaded (the page's connection?): reload the page and press Talk again. Nothing was started.";

export class ElevenLabsDriver implements CallDriver {
  readonly kind = "elevenlabs" as const;
  private conv: VoiceConversation | null = null;
  private on: DriverEvents | null = null;
  private ending = false;
  private muted = false;

  async start(session: CallSession, opts: { lang: CallLang }, on: DriverEvents): Promise<void> {
    if (session.kind !== "elevenlabs") return on.error("This call wasn't minted for ElevenLabs.", "start_failed");
    this.on = on;
    on.status("connecting");
    let mod: typeof import("@elevenlabs/client");
    try {
      mod = await loadElevenLabs();
    } catch {
      return on.error(SDK_LOAD_FAILED, "sdk_error");
    }
    if (this.ending) return;
    const events = new IncomingEvents();
    const reply = new StreamedReply();
    const live = () => this.on === on && !this.ending;
    // The SDK's own mode, kept: it says a mode only when it changes, so after "thinking" (the owner's words final, a
    // tool running) the agent's next line puts back the mode it is in (still speaking, its audio not done, gives none).
    let mode = modeOf("listening");
    try {
      const conv = (await mod.Conversation.startSession({
        ...sessionOptions(session, opts.lang),
        textOnly: false,
        clientTools: clientToolsFor(async (req) => {
          if (live()) on.status("thinking");
          return on.tool(req);
        }, events),
        onStatusChange: ({ status }) => {
          const s = statusOf(status);
          if (s && live()) on.status(s);
        },
        onModeChange: ({ mode: m }) => {
          mode = modeOf(m);
          if (live()) on.status(mode);
        },
        onMessage: ({ message, role }) => {
          if (!live()) return;
          on.transcript({ role: role === "user" ? "you" : "agent", text: message, final: true });
          // (the owner's words final: the agent's turn until its line comes)
          on.status(role === "user" ? "thinking" : mode);
        },
        onIncomingEvent: (e: unknown) => {
          const t = events.take(e);
          if (t && live()) on.transcript({ role: "you", text: t.tentative, final: false });
        },
        onAgentChatResponsePart: (part) => {
          const t = reply.take(part as { type?: string; text?: string });
          if (t !== null && live()) on.transcript({ role: "agent", text: t, final: false });
        },
        onError: (message) => console.warn("[voice] ElevenLabs:", String(message).slice(0, 200)),
        onDisconnect: (d) => {
          const end = endOf(d as Disconnection);
          this.conv = null;
          if (!live() || end.kind === "ours") return;
          this.on = null;
          if (end.kind === "ended") on.ended(end.how, end.why);
          else on.error(end.words, end.why);
        },
      })) as VoiceConversation;
      if (!live()) {
        await conv.endSession().catch(() => {});
        return;
      }
      this.conv = conv;
      if (this.muted) conv.setMicMuted(true);
    } catch (e) {
      if (!live()) return;
      this.on = null;
      const mic = micErrorName(e);
      on.error(mic ? `The microphone couldn't be opened (${mic}): allow it for this site, then press Call again. Nothing was started.` : startFailureWords(e), mic ? "mic" : "start_failed");
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.conv?.setMicMuted(muted);
  }

  setLanguage(lang: CallLang): void {
    this.conv?.sendContextualUpdate(languageNote(lang));
  }

  tell(text: string): void {
    if (text) this.conv?.sendContextualUpdate(pageNote(text));
  }

  async end(): Promise<void> {
    this.ending = true;
    this.on = null;
    const c = this.conv;
    this.conv = null;
    await c?.endSession().catch(() => {});
  }
}
