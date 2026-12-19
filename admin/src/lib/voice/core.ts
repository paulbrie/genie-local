// The voice call in the admin, pure (core.test.ts): its switches, its bounds, who may call (the Claude connector's
// owner), the day's and month's caps, and the two steps of a spoken write (a confirmation held in memory, 2 minutes,
// bound to the call, the tool and the exact arguments). Server side (node:crypto); the page's own rules are
// call-core.ts. See AGENTS.md "The voice call in the admin", docs/voice-call.md.

import { createHash, randomBytes } from "node:crypto";

import { CALL_END_REASONS, type CallEndReason } from "./call-core";

export const VOICE_LIMITS = {
  /** a call's length at most */
  callMs: 15 * 60_000,
  /** a write's confirmation: how long the owner's yes may take */
  confirmMs: 2 * 60_000,
  /** writes posted by voice (replies and tasks), per owner, in a window */
  writes: 10,
  writesWindowMs: 10 * 60_000,
  /** a text written by voice, in characters (the page's is 4,000) */
  textChars: 1000,
  /** tool calls a minute, per call */
  toolCallsPerMinute: 60,
  /** a request to /api/voice/tool, in bytes */
  bodyBytes: 64 * 1024,
  /** the caps' windows: the last 24 hours, the last 30 days */
  dayMs: 24 * 3600_000,
  monthMs: 30 * 24 * 3600_000,
  /** confirmations kept in memory at most (the oldest go first) */
  confirmsKept: 200,
} as const;

/** [how many, within how many ms], as the portal's RateLimiter takes them. */
export const TOOL_CALL_LIMIT: [number, number] = [VOICE_LIMITS.toolCallsPerMinute, 60_000];

/**
 * What the environment says: `VOICE_CALL=on` lets voice calls be (the owner turns them on: `npm run voice -- on`);
 * `VOICE_TRANSPORT=websocket` carries them over ElevenLabs' WebSocket instead of WebRTC; `ELEVENLABS_API_BASE` a fake
 * of their API on the loopback, outside production only (elevenlabs-core.ts).
 */
export type VoiceEnv = { VOICE_CALL?: string; VOICE_STAND_IN?: string; NODE_ENV?: string; VOICE_TRANSPORT?: string; ELEVENLABS_API_BASE?: string };

export const voiceCallOn = (env: VoiceEnv) => env.VOICE_CALL === "on";

/**
 * The stand-in provider (no voice, no outside service: a scripted agent on the page, for tests and a dev's hands) only
 * with `VOICE_STAND_IN=1` and never in production, whatever is set: there a call without a real provider is refused.
 */
export const standInAllowed = (env: VoiceEnv) => env.VOICE_STAND_IN === "1" && env.NODE_ENV !== "production";

/** The settings (voice_settings, migration 0053). */
export type VoiceSettings = {
  enabled: boolean;
  closedProjects: string[];
  dailyCapMinutes: number;
  monthlyCapMinutes: number;
  /**
   * The ElevenLabs key (kept encrypted with APP_ENC_KEY; never read here) and the agent: whether a key is set, and
   * `keyHint`, when and by whom it was set (no character of the key: `api_key_hint` holds that note).
   */
  keySet: boolean;
  keyHint: string | null;
  agentId: string | null;
};

export const CALL_ENDINGS = ["ended", "expired", "silence", "hidden", "error", "cap", "other_tab"] as const;
export type CallEnding = (typeof CALL_ENDINGS)[number];
export const callEndingOf = (v: unknown): CallEnding => ((CALL_ENDINGS as readonly unknown[]).includes(v) ? (v as CallEnding) : "ended");

/** Why a call ended beside `how`, as the page says it (call-core.ts): the log only, voice_calls keeps `how`. */
export const callEndReasonOf = (v: unknown): CallEndReason | null => ((CALL_END_REASONS as readonly unknown[]).includes(v) ? (v as CallEndReason) : null);
export type { CallEndReason };

export type ProviderName = "stand-in" | "elevenlabs";

/** A call as kept (voice_calls): no word of it. */
export type CallRow = {
  id: number;
  ownerEmail: string;
  provider: ProviderName;
  startedAt: Date;
  expiresAt: Date;
  endedAt: Date | null;
  endedHow: CallEnding | null;
  seconds: number | null;
  toolCalls: number;
  writes: number;
};

/** Whether a call goes on now: not ended, not past its end. */
export const callLive = (c: Pick<CallRow, "endedAt" | "expiresAt">, now: Date) => !c.endedAt && c.expiresAt.getTime() > now.getTime();

/** A call as the page gets it. */
export const callView = (c: CallRow) => ({
  id: c.id,
  provider: c.provider,
  startedAt: c.startedAt.toISOString(),
  expiresAt: c.expiresAt.toISOString(),
  endedAt: c.endedAt ? c.endedAt.toISOString() : null,
  endedHow: c.endedHow,
  seconds: c.seconds,
  toolCalls: c.toolCalls,
  writes: c.writes,
});
export type CallView = ReturnType<typeof callView>;

// ─── Who may call ───────────────────────────────────────────────────────────

/**
 * Why this session may not hold a voice call, in words, or null: only the Claude connector's owner (`npm run mcp --
 * owner set`), signed in with Genie (a `user:<email>` session), an enabled admin now; never the shared password login.
 */
export function voiceOwnerRefusal(viewer: { subject: string } | null, owner: string | null, access: { enabled: boolean; admin: boolean } | null): string | null {
  if (!viewer) return "Sign in first.";
  if (!owner) return "Voice calls are for this server's owner, and no owner is set yet (npm run mcp -- owner set <email>).";
  if (!viewer.subject.startsWith("user:")) return "The shared password login can't hold a voice call: sign in with Google (through Genie) as the server's owner.";
  const email = viewer.subject.slice(5).trim().toLowerCase();
  if (email !== owner.trim().toLowerCase()) return "Voice calls are for this server's owner only.";
  if (!access || !access.enabled || !access.admin) return "Your account isn't an enabled admin of this server any more, so it can't hold a voice call.";
  return null;
}

// ─── The caps ───────────────────────────────────────────────────────────────

/** The seconds of calls in the last 24 hours and the last 30 days (a call going on counts to now). */
export type Usage = { daySeconds: number; monthSeconds: number };

/** Why a new call can't start for the caps, in words, or null. */
export function capRefusal(u: Usage, s: Pick<VoiceSettings, "dailyCapMinutes" | "monthlyCapMinutes">): string | null {
  if (u.daySeconds >= s.dailyCapMinutes * 60) return `The day's voice time is used up (${s.dailyCapMinutes} minutes in 24 hours): calls start again as the oldest minutes leave that window.`;
  if (u.monthSeconds >= s.monthlyCapMinutes * 60) return `The month's voice time is used up (${s.monthlyCapMinutes} minutes in 30 days).`;
  return null;
}

/** When a call starting now must end: 15 minutes, or sooner when less is left of the day's or the month's cap. */
export function callExpiry(now: Date, u: Usage, s: Pick<VoiceSettings, "dailyCapMinutes" | "monthlyCapMinutes">): Date {
  const left = Math.min(VOICE_LIMITS.callMs, (s.dailyCapMinutes * 60 - u.daySeconds) * 1000, (s.monthlyCapMinutes * 60 - u.monthSeconds) * 1000);
  return new Date(now.getTime() + Math.max(60_000, left));
}

// ─── A spoken write's two steps ─────────────────────────────────────────────

/** Arguments compared as JSON with their keys in order: the same request, however the keys came. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v as Record<string, unknown>)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v ?? null);
}

export const argsKey = (tool: string, args: unknown) => createHash("sha256").update(`${tool}\u0000${canonicalJson(args)}`).digest("hex");

export const CONFIRM_RE = /^vcc_[A-Za-z0-9_-]{22}$/;

type Held = { callId: number; owner: string; tool: string; key: string; expiresAt: number; usedAt: number | null };

export type TakeResult = { kind: "ok" | "used" } | { kind: "expired" | "mismatch" | "unknown" };

/**
 * The writes waiting for the owner's yes, in this process's memory (a restart forgets them: the owner is asked again).
 * A confirmation is bound to its call, its owner, its tool and its exact arguments; 2 minutes; it posts once (`used`:
 * presented again, the write's own call key finds the message posted, nothing is posted twice).
 */
export class VoiceConfirms {
  private held = new Map<string, Held>();
  constructor(
    private readonly clock: () => number = Date.now,
    private readonly random: (n: number) => Buffer = randomBytes,
  ) {}

  hold(h: { callId: number; owner: string; tool: string; args: unknown }): { id: string; expiresAt: Date } {
    const id = `vcc_${this.random(16).toString("base64url")}`;
    const expiresAt = this.clock() + VOICE_LIMITS.confirmMs;
    this.held.set(id, { callId: h.callId, owner: h.owner.toLowerCase(), tool: h.tool, key: argsKey(h.tool, h.args), expiresAt, usedAt: null });
    while (this.held.size > VOICE_LIMITS.confirmsKept) this.held.delete(this.held.keys().next().value!);
    return { id, expiresAt: new Date(expiresAt) };
  }

  /** The owner's yes: the confirmation, for this call, owner, tool and the very same arguments, within its 2 minutes. */
  take(id: string, t: { callId: number; owner: string; tool: string; args: unknown }): TakeResult {
    const h = CONFIRM_RE.test(id) ? this.held.get(id) : undefined;
    if (!h || h.callId !== t.callId || h.owner !== t.owner.toLowerCase()) return { kind: "unknown" };
    if (this.clock() >= h.expiresAt) {
      this.held.delete(id);
      return { kind: "expired" };
    }
    if (h.tool !== t.tool || h.key !== argsKey(t.tool, t.args)) return { kind: "mismatch" };
    return { kind: h.usedAt === null ? "ok" : "used" };
  }

  /** Posted: it won't post again (presented again within its time, the write finds what it posted). */
  markUsed(id: string): void {
    const h = this.held.get(id);
    if (h) h.usedAt = this.clock();
  }

  /** The owner's no (or Cancel on the panel): gone; the tool it was for, or null. */
  drop(id: string, callId: number): { tool: string } | null {
    const h = CONFIRM_RE.test(id) ? this.held.get(id) : undefined;
    if (!h || h.callId !== callId) return null;
    this.held.delete(id);
    return { tool: h.tool };
  }

  /** A call ended: its confirmations go. */
  dropCall(callId: number): void {
    for (const [id, h] of this.held) if (h.callId === callId) this.held.delete(id);
  }
}
