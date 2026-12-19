// The ElevenLabs driver's rules (elevenlabs-driver-core.test.ts), pure and safe in the browser: what the page hands
// their browser SDK (@elevenlabs/client 1.44.0's Conversation.startSession) and how its callbacks become the panel's
// states, lines and ends. The driver itself (src/components/chief/voice-call-elevenlabs.ts) only wires these to the SDK,
// loaded when a call starts. Callback names and shapes as the SDK's types and code give them (dist/types.d.ts,
// BaseConversation.js, WebSocketConnection.js), read 2026-12-19. See AGENTS.md "The voice call in the admin".

import { CALL_TOOLS, type CallEndReason, type CallLang, type CallSession, type DriverStatus, type ToolRequest } from "./call-core";

type ElevenLabsSession = Extract<CallSession, { kind: "elevenlabs" }>;

/**
 * What startSession gets besides the callbacks and the tools: the token (WebRTC, their default for voice) or the signed
 * URL (WebSocket); the call's language (the agent lets only that be overridden, voice/agent.ts); no wake lock of the
 * SDK's (the page holds one on a phone only, voice-call.tsx).
 */
export function sessionOptions(session: ElevenLabsSession, lang: CallLang) {
  const base = { overrides: { agent: { language: lang } }, useWakeLock: false } as const;
  return session.transport === "websocket"
    ? { ...base, signedUrl: session.signedUrl, connectionType: "websocket" as const }
    : { ...base, conversationToken: session.conversationToken, connectionType: "webrtc" as const };
}

/** The SDK's connection status as the panel's (null: nothing to show; "disconnected" is onDisconnect's). */
export function statusOf(status: string): DriverStatus | null {
  if (status === "connecting") return "connecting";
  if (status === "connected") return "listening";
  return null;
}

/** The SDK's mode: the agent speaking, or listening. */
export const modeOf = (mode: string): DriverStatus => (mode === "speaking" ? "speaking" : "listening");

/** Said when the connection dropped (the call ends; nothing posted is lost). */
export const DROPPED_WORDS = "The call's connection dropped. Whatever was posted stays posted, and nothing waiting for your yes was sent. Press Call again to start a new call.";

/** The SDK's onDisconnect details (dist/types.d.ts DisconnectionDetails), as far as the page reads them. */
export type Disconnection = { reason: "user" } | { reason: "agent"; context?: { type?: string; reason?: string } } | { reason: "error"; message?: string; context?: { type?: string; reason?: string; code?: number } };

/**
 * What a disconnection means for the page: ours (`user`: End call, the page's own stops: nothing more to do), the
 * agent ending it (it said goodbye, or its silence timeout: ended), the agent's time limit (`max_duration_exceeded`:
 * expired), or a drop (an error: said, and ended as an error).
 */
export function endOf(d: Disconnection): { kind: "ours" } | { kind: "ended"; how: "ended" | "expired"; why: CallEndReason } | { kind: "error"; words: string; why: CallEndReason } {
  if (d.reason === "user") return { kind: "ours" };
  const type = d.context?.type ?? "";
  if (type === "max_duration_exceeded" || /max(imum)?[ _]duration/i.test(d.context?.reason ?? "")) return { kind: "ended", how: "expired", why: "max_duration" };
  if (d.reason === "agent") return { kind: "ended", how: "ended", why: "agent_ended" };
  return { kind: "error", words: DROPPED_WORDS, why: "connection_lost" };
}

/** A start that failed (the SDK's throw), in words: the microphone's own failures are voice-call.tsx's micProblem. */
export function startFailureWords(e: unknown): string {
  const msg = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  const said = msg.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, " ").replace(/\s+/g, " ").trim().slice(0, 140);
  return `The call couldn't connect to ElevenLabs${said ? ` (${said})` : ""}. Nothing was posted. Press Call again to try once more.`;
}

/** Whether a start's failure is the microphone's (a DOMException's name the SDK let through). */
export const micErrorName = (e: unknown): string | null => {
  const n = e && typeof e === "object" && "name" in e ? String((e as { name: unknown }).name) : "";
  return /^(NotAllowedError|PermissionDeniedError|NotFoundError|DevicesNotFoundError|NotReadableError|TrackStartError|OverconstrainedError|SecurityError)$/.test(n) ? n : null;
};

/**
 * What the SDK's raw incoming events tell the page beyond its callbacks (`onIncomingEvent` runs before each event is
 * handled): each client tool call's id, kept per tool in order so the tool's handler (which gets only the parameters)
 * passes it to /api/voice/tool; the owner's words not final yet (`tentative_user_transcript`, when the agent sends it).
 */
export class IncomingEvents {
  private ids = new Map<string, string[]>();

  /** An event: the tentative words it carries, or null. */
  take(e: unknown): { tentative: string } | null {
    if (!e || typeof e !== "object") return null;
    const ev = e as { type?: unknown; client_tool_call?: { tool_name?: unknown; tool_call_id?: unknown }; tentative_user_transcription_event?: { user_transcript?: unknown } };
    if (ev.type === "client_tool_call") {
      const name = ev.client_tool_call?.tool_name;
      const id = ev.client_tool_call?.tool_call_id;
      if (typeof name === "string" && typeof id === "string") {
        const q = this.ids.get(name) ?? [];
        q.push(id);
        // (a handful at most: one per call of the tool not handled yet)
        this.ids.set(name, q.slice(-20));
      }
      return null;
    }
    if (ev.type === "tentative_user_transcript") {
      const t = ev.tentative_user_transcription_event?.user_transcript;
      return typeof t === "string" ? { tentative: t } : null;
    }
    return null;
  }

  /** The id of this tool's oldest call not handled yet (a word of ours when the SDK didn't show it). */
  idFor(tool: string, seq: number): string {
    const q = this.ids.get(tool);
    const id = q?.shift();
    const ok = typeof id === "string" && /^[\w.:-]{1,100}$/.test(id);
    return ok ? id : `el-${tool}-${seq}`;
  }
}

/** The agent's reply as it streams (agent_chat_response_part: start, delta, stop), for the panel's tentative line. */
export class StreamedReply {
  private text = "";
  /** A part: the text so far (null once it stopped: the final message follows as onMessage). */
  take(part: { type?: string; text?: string } | null | undefined): string | null {
    if (!part) return null;
    if (part.type === "start") this.text = "";
    if (typeof part.text === "string") this.text += part.text;
    if (part.type === "stop") {
      this.text = "";
      return null;
    }
    return this.text.slice(-600);
  }
}

/**
 * The client tools the SDK runs for the agent: every name of CALL_TOOLS (the same list voice/agent.ts uploads), each
 * handing its parameters to the page's runner (/api/voice/tool with this page's session) and answering its string.
 */
export function clientToolsFor(run: (req: ToolRequest) => Promise<string>, ids: IncomingEvents): Record<(typeof CALL_TOOLS)[number], (params: unknown) => Promise<string>> {
  let seq = 0;
  return Object.fromEntries(
    CALL_TOOLS.map((tool) => [
      tool,
      async (params: unknown) => run({ id: ids.idFor(tool, ++seq), tool, params: params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {} }),
    ]),
  ) as Record<(typeof CALL_TOOLS)[number], (params: unknown) => Promise<string>>;
}

/** What the agent is told (a contextual update: it doesn't answer it at once) when the owner switches the language. */
export const languageNote = (lang: CallLang) =>
  lang === "en"
    ? "The owner switched this call to English on the page: from now on speak English (use the language detection tool to switch)."
    : "Le propriétaire a passé l'appel en français sur la page : parle français désormais (utilise l'outil de détection de langue pour changer).";

/**
 * What the agent is told when the owner acted on the panel (Post or Cancel on a write read back): what came of it, as
 * the server said it. A contextual update, never a message in the owner's name.
 */
export const pageNote = (spoken: string) => `From the owner's page, not spoken: they pressed a button on the write read back. The server answered: ${spoken.slice(0, 600)} Don't ask for that yes again.`;
