// The voice call panel's rules (call-core.test.ts), pure and safe in the browser: the call's states and what moves
// them, the transcript (final lines, one tentative line a side), the write waiting for the owner's yes, the clock,
// the consent line, the microphone's failures in words, and the interface every driver of a call implements: the
// stand-in (scripted, tests and a developer's hands) and ElevenLabs' (voice-call-elevenlabs.ts over their browser SDK,
// @elevenlabs/client: client tools, mode, messages, contextual updates; its mapping is elevenlabs-driver-core.ts).
// See AGENTS.md "The voice call in the admin".

import { allowHow, type SpeechEnv } from "../speech-input-core";

/** What carries a call's sound and its agent (src/components/chief/voice-call-drivers.ts). */
export type DriverStatus = "connecting" | "listening" | "thinking" | "speaking";

/** A line said: the owner's (tentative until final) or the agent's. */
export type SaidLine = { role: "you" | "agent"; text: string; final: boolean };

/** A client tool the agent calls: the page runs it with its session and answers the string the agent gets. */
export type ToolRequest = { id: string; tool: string; params: Record<string, unknown> };

export type DriverEvents = {
  status(s: DriverStatus): void;
  transcript(line: SaidLine): void;
  tool(req: ToolRequest): Promise<string>;
  /** the driver failed, in words (the microphone blocked, the connection dropped), and why as a code for the log */
  error(words: string, why?: CallEndReason): void;
  /** the other side ended it (the agent hung up, or its own time limit came: `expired`) */
  ended(how?: "ended" | "expired", why?: CallEndReason): void;
};

/** What the page starts a call with (src/lib/voice/provider.ts VoiceSession, as the start route answers it). */
export type CallSession =
  | { kind: "stand-in" }
  | { kind: "elevenlabs"; transport: "webrtc"; conversationToken: string }
  | { kind: "elevenlabs"; transport: "websocket"; signedUrl: string };

/**
 * Why a call ended beside `how`, sent with the end (POST /api/voice/call/<id>/end {how, why}) for the server's log only:
 * the connection dropped, the microphone failed, the start failed, the agent hung up, the agent's own time limit, the
 * SDK refused.
 */
export const CALL_END_REASONS = ["connection_lost", "mic", "start_failed", "agent_ended", "max_duration", "sdk_error"] as const;
export type CallEndReason = (typeof CALL_END_REASONS)[number];

export type CallLang = "fr" | "en";

/**
 * A call's driver: the stand-in's, or ElevenLabs' (startSession with the token or signed URL and the client tools,
 * setMicMuted, sendContextualUpdate, endSession). `simulate` is the stand-in's only: what "you say", typed.
 */
export interface CallDriver {
  readonly kind: CallSession["kind"];
  start(session: CallSession, opts: { lang: CallLang }, on: DriverEvents): Promise<void>;
  setMuted(muted: boolean): void;
  setLanguage(lang: CallLang): void;
  /** what the page did that the agent should know (a write posted or cancelled from the panel): said by it */
  tell(text: string): void;
  end(): Promise<void>;
  simulate?(text: string): void;
}

/**
 * The client tools a call's agent has: the Claude connector's seven (run by /api/voice/tool), and `cancel_write`, the
 * owner's no to a write read back (only drops what is held; nothing else).
 */
export const CALL_TOOLS = ["list_projects", "get_factory_status", "list_recent_tasks", "read_thread", "reply_thread", "create_task", "show_thread", "cancel_write"] as const;

// ─── The panel's state ──────────────────────────────────────────────────────

export type CallPhase = "idle" | "consent" | "starting" | "connecting" | "listening" | "thinking" | "speaking" | "ended" | "error";

/** A write read back, waiting for the owner's yes (the panel shows it whole, with Post and Cancel). */
export type PendingWrite = {
  tool: "reply_thread" | "create_task";
  args: Record<string, unknown>;
  confirm: string;
  expiresAt: string;
  /** where: "T-12" (and its title) or "main"; a task's project */
  where: string;
  whereTitle: string | null;
  text: string;
};

export type TranscriptLine = { id: number; role: "you" | "agent"; text: string };

export type CallState = {
  phase: CallPhase;
  muted: boolean;
  lines: TranscriptLine[];
  /** the owner's words not final yet */
  tentative: string | null;
  /** the agent's words not final yet (its reply as it streams in) */
  tentativeAgent: string | null;
  pending: PendingWrite | null;
  /** when the call started on this page (ms), and ended */
  startedAt: number | null;
  endedAt: number | null;
  /** the last time anyone said anything (for the 60 s of silence) */
  lastSoundAt: number | null;
  writes: number;
  error: string | null;
  /** the call going on elsewhere, when a start was refused for it */
  busy: { id: number; startedAt: string } | null;
};

export const INITIAL_CALL: CallState = { phase: "idle", muted: false, lines: [], tentative: null, tentativeAgent: null, pending: null, startedAt: null, endedAt: null, lastSoundAt: null, writes: 0, error: null, busy: null };

export type CallEvent =
  | { type: "consent" }
  | { type: "starting" }
  | { type: "started"; at: number }
  | { type: "status"; status: DriverStatus; at: number }
  | { type: "said"; line: SaidLine; at: number }
  | { type: "pending"; pending: PendingWrite | null }
  | { type: "posted" }
  | { type: "muted"; muted: boolean }
  | { type: "ended"; at: number }
  | { type: "error"; words: string; busy?: { id: number; startedAt: string } | null; at: number }
  | { type: "close" };

/** Lines kept in the transcript at most (the oldest go). */
export const TRANSCRIPT_MAX = 200;

let lineId = 0;

/** A call's state after an event. */
export function callReducer(s: CallState, e: CallEvent): CallState {
  switch (e.type) {
    case "consent":
      return { ...INITIAL_CALL, phase: "consent" };
    case "starting":
      return { ...INITIAL_CALL, phase: "starting" };
    case "started":
      return { ...s, phase: "connecting", startedAt: e.at, lastSoundAt: e.at };
    case "status":
      if (!isLive(s.phase)) return s;
      return { ...s, phase: e.status, lastSoundAt: e.status === "speaking" || e.status === "thinking" ? e.at : s.lastSoundAt };
    case "said": {
      if (!isLive(s.phase)) return s;
      const text = e.line.text.trim();
      const you = e.line.role === "you";
      if (!e.line.final) return you ? { ...s, tentative: text || null, lastSoundAt: e.at } : { ...s, tentativeAgent: text || null, lastSoundAt: e.at };
      if (!text) return you ? { ...s, tentative: null } : { ...s, tentativeAgent: null };
      const lines = [...s.lines, { id: ++lineId, role: e.line.role, text }].slice(-TRANSCRIPT_MAX);
      return { ...s, lines, tentative: you ? null : s.tentative, tentativeAgent: you ? s.tentativeAgent : null, lastSoundAt: e.at };
    }
    case "pending":
      return { ...s, pending: e.pending };
    case "posted":
      return { ...s, pending: null, writes: s.writes + 1 };
    case "muted":
      return { ...s, muted: e.muted };
    case "ended":
      if (s.phase === "ended" || s.phase === "idle") return s;
      return { ...s, phase: "ended", pending: null, tentative: null, tentativeAgent: null, endedAt: e.at };
    case "error":
      return { ...s, phase: "error", pending: null, tentative: null, tentativeAgent: null, error: e.words, busy: e.busy ?? null, endedAt: s.startedAt ? e.at : null };
    case "close":
      return INITIAL_CALL;
  }
}

/** A call going on (its tools may run, its clock goes). */
export const isLive = (p: CallPhase) => p === "connecting" || p === "listening" || p === "thinking" || p === "speaking";

/** What the panel says the call is doing: muted over listening and speaking; a write waiting over the rest. */
export type ShownState = "connecting" | "listening" | "thinking" | "speaking" | "muted" | "confirming" | "ended" | "error" | "consent" | "starting" | "idle";

export function shownState(s: Pick<CallState, "phase" | "muted" | "pending">): ShownState {
  if (!isLive(s.phase)) return s.phase;
  if (s.pending) return "confirming";
  if (s.muted && s.phase !== "connecting") return "muted";
  return s.phase;
}

export const STATE_WORDS: Record<ShownState, string> = {
  idle: "",
  consent: "Before the first call",
  starting: "Starting…",
  connecting: "Connecting…",
  listening: "Listening",
  thinking: "Thinking…",
  speaking: "Speaking",
  muted: "Muted: it doesn't hear you",
  confirming: "Waiting for your yes",
  ended: "Call ended",
  error: "Call stopped",
};

/** "02:13", "1:02:13". */
export function clockOf(ms: number): string {
  const t = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

// ─── Bounds the page keeps ──────────────────────────────────────────────────

export const CALL_PAGE = {
  /** nobody said anything for this long: the call ends (silence is billed too) */
  silenceMs: 60_000,
  /** a phone's page hidden this long: the call ends */
  hiddenPhoneMs: 30_000,
  /** what the agent gets of a tool's answer, in characters at most */
  toolReplyChars: 8000,
} as const;

/** Why the page ends a call by itself, or null: past its end, silent too long, hidden too long on a phone. */
export function autoEnd(s: Pick<CallState, "phase" | "lastSoundAt">, f: { now: number; expiresAt: number | null; hiddenSince: number | null; phone: boolean }): "expired" | "silence" | "hidden" | null {
  if (!isLive(s.phase)) return null;
  if (f.expiresAt !== null && f.now >= f.expiresAt) return "expired";
  if (s.lastSoundAt !== null && f.now - s.lastSoundAt >= CALL_PAGE.silenceMs) return "silence";
  if (f.phone && f.hiddenSince !== null && f.now - f.hiddenSince >= CALL_PAGE.hiddenPhoneMs) return "hidden";
  return null;
}

// ─── Tools' answers ─────────────────────────────────────────────────────────

/** What /api/voice/tool answers (src/lib/voice/api.ts ToolReply). */
export type ToolReplyIn = {
  spoken?: string;
  details?: Record<string, unknown>;
  needs_input?: { question: string; choices: string[] };
  isError?: boolean;
  outcome?: string;
  confirm?: { id: string; expiresAt: string };
};

/**
 * What the agent gets back from a tool: `spoken` to say as it is, a write held (`needs_confirm` and its confirmation id,
 * to pass back as `confirm` after a clear yes), a question with choices, or an error; `details` for its own reasoning,
 * capped.
 */
export function agentReply(r: ToolReplyIn): string {
  const out: Record<string, unknown> = { spoken: r.spoken ?? "" };
  if (r.confirm) Object.assign(out, { needs_confirm: true, confirm: r.confirm.id });
  if (r.needs_input) out.needs_input = r.needs_input;
  if (r.isError) out.error = true;
  if (r.details) out.details = r.details;
  let s = JSON.stringify(out);
  if (s.length > CALL_PAGE.toolReplyChars) {
    delete out.details;
    s = JSON.stringify(out);
  }
  return s;
}

/** The write a tool's answer holds for the owner's yes (its `details.pending` and its confirmation), or null. */
export function pendingOf(tool: string, args: Record<string, unknown>, r: ToolReplyIn): PendingWrite | null {
  if (!r.confirm || (tool !== "reply_thread" && tool !== "create_task")) return null;
  const p = (r.details?.pending ?? {}) as { thread?: string; threadTitle?: string | null; project?: { name?: string; slug?: string }; title?: string; text?: string };
  return {
    tool,
    args,
    confirm: r.confirm.id,
    expiresAt: r.confirm.expiresAt,
    where: tool === "reply_thread" ? (p.thread ?? "main") : (p.project?.name ?? p.project?.slug ?? String(args.project ?? "")),
    whereTitle: tool === "reply_thread" ? (p.threadTitle ?? null) : (p.title ?? null),
    text: p.text ?? String(args.text ?? args.description ?? ""),
  };
}

// ─── The microphone ─────────────────────────────────────────────────────────

/**
 * Why the microphone can't be had for a call, in words, from getUserMedia's failure (its DOMException's name) and the
 * permission's state where the browser tells it: blocked for the site (and where to allow it), the prompt declined,
 * none found, held by another app, a plain http page. Nothing was started when this is said.
 */
export function micProblem(name: string | null, env: SpeechEnv, permission: "granted" | "denied" | "prompt" | null = null): { words: string; code: "blocked" | "declined" | "none" | "busy" | "insecure" | "other" } {
  if (!env.secure || name === "insecure") return { code: "insecure", words: "A call needs the admin over https (or on localhost): browsers give no microphone to a plain http page. Nothing was started." };
  switch (name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
      return permission === "prompt"
        ? { code: "declined", words: "The browser's microphone question was closed or declined: press Call again and allow the microphone. Nothing was started." }
        : { code: "blocked", words: `The microphone is blocked for this site. Allow it: ${allowHow(env)}; then press Call again. Nothing was started.` };
    case "NotFoundError":
    case "DevicesNotFoundError":
    case "OverconstrainedError":
      return { code: "none", words: "No microphone was found: plug one in or check the sound input in the system's settings, then press Call again. Nothing was started." };
    case "NotReadableError":
    case "TrackStartError":
    case "AbortError":
      return { code: "busy", words: "The microphone couldn't be opened: another app or tab may hold it. Close that, then press Call again. Nothing was started." };
    case "SecurityError":
      return { code: "insecure", words: "The browser refuses the microphone to this page (a security setting or the site's policy). Nothing was started." };
    default:
      return { code: "other", words: `The microphone couldn't be opened${name ? ` (the browser said ${name.slice(0, 40)})` : ""}: press Call again. Nothing was started.` };
  }
}

// ─── Consent and words ──────────────────────────────────────────────────────

/**
 * Shown before the first call (and kept in the panel's foot). The agent's settings (voice/agent.ts): no recording kept
 * (record_voice off), the transcript kept 1 day (retention_days 1).
 */
export const CONSENT_LINE =
  "During a call your voice and what is read to you go to ElevenLabs and to Anthropic's Claude. ElevenLabs keeps no recording and keeps the transcript 1 day. The admin keeps the transcript's text only if you post it.";

/** The stand-in's line instead: nothing leaves the browser. */
export const STAND_IN_LINE = "Stand-in call (a test instance): no sound is used and nothing leaves this browser; a scripted agent runs the same tools on this server.";

/** Where the consent is kept, per person, in this browser. */
export const consentKey = (who: string) => `admin.voice.consent.${who}`;
export const LANG_KEY = "admin.voice.lang";

/** The other tabs of this browser hear of a call through this channel (one call at a time). */
export const CALL_CHANNEL = "admin.voice-call";
