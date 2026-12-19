// The voice call in the admin, its HTTP side (api.test.ts, a store in memory and the connector's real tool functions):
// the owner's page starts a call, runs each of the call's tools through its own session, and ends it. Every route asks
// the same: VOICE_CALL=on, migration 0053, the owner's switch on (else 404, no button), the session the Claude
// connector's owner's (an enabled admin, read now; never the shared login), and for a tool a call of theirs going on.
// The tools are the connector's (src/lib/mcp/tools.ts toolRunner: the same functions, schemas, closed projects, limits
// and audit), with a voice call's caller (`via` voice_call, the call as the audit's) and bounds; a write takes two
// steps, in code: the first answers the read-back and a confirmation id, nothing posted; only the same tool with the
// same arguments and that id, within 2 minutes, posts. See AGENTS.md "The voice call in the admin".

import { cappedText } from "../peers/api";
import { clientAddressOf } from "../peers/core";
import type { RateLimiter } from "../portal/core";
import { SCOPE, WRITE_SCOPE } from "../mcp/core";
import { VOICE_SPOKEN } from "../mcp/spoken-core";
import { TOOL_NAMES, WRITE_TOOLS, type Caller, type ToolRun, type ToolRunner } from "../mcp/tools";
import type { ToolName } from "../mcp/tools-core";
import {
  callEndingOf,
  callEndReasonOf,
  callExpiry,
  callLive,
  callView,
  capRefusal,
  TOOL_CALL_LIMIT,
  VOICE_LIMITS,
  voiceCallOn,
  voiceOwnerRefusal,
  type CallEnding,
  type CallEndReason,
  type CallRow,
  type ProviderName,
  type Usage,
  type VoiceConfirms,
  type VoiceEnv,
  type VoiceSettings,
} from "./core";
import { VoiceMintFailed, VoiceNotConfigured, type VoiceProvider, type VoiceSession } from "./provider";
import { VoiceNotReady } from "./store";

/** What the handlers need of the database (store.ts, bound to a db). */
export type VoiceApiStore = {
  settings(): Promise<VoiceSettings>;
  activeCall(owner: string): Promise<CallRow | null>;
  getCall(id: number): Promise<CallRow | null>;
  start(c: { owner: string; provider: ProviderName; expiresAt: Date }): Promise<{ ok: true; call: CallRow } | { ok: false; active: CallRow | null }>;
  end(id: number, how: CallEnding): Promise<CallRow | null>;
  usage(owner: string): Promise<Usage>;
  bump(id: number, d: { toolCalls?: number; writes?: number }): Promise<void>;
  /** messages posted by voice by this subject in the last `ms` */
  writesSince(subject: string, ms: number): Promise<number>;
};

export type VoiceApiDeps = {
  env: VoiceEnv;
  store: VoiceApiStore;
  /** the Claude connector's owner (mcp_owner), or null */
  owner(): Promise<string | null>;
  /** a user's standing now (Settings → Users) */
  access(email: string): Promise<{ enabled: boolean; admin: boolean } | null>;
  /** who a request's session is (the Chief of Staff page's viewer) */
  who(req: Request): Promise<{ subject: string } | null>;
  /** the provider for a call now (provider.ts pickProvider) */
  provider(settings: VoiceSettings): VoiceProvider;
  /** the connector's tools for this caller (src/lib/mcp/tools.ts toolRunner, bound to the app) */
  runner(caller: Caller): ToolRunner;
  confirms: VoiceConfirms;
  /** tool calls a minute, per call (in memory) */
  limiter: RateLimiter;
  now?: () => Date;
  log?: (line: string) => void;
};

/** What GET /api/voice/call answers the owner. */
export type VoiceStatus = {
  on: true;
  provider: { name: ProviderName; configured: boolean; why: string | null };
  active: ReturnType<typeof callView> | null;
  usage: { daySeconds: number; monthSeconds: number; dailyCapMinutes: number; monthlyCapMinutes: number };
  limits: { callMinutes: number; writes: number; writesWindowMinutes: number; textChars: number; confirmSeconds: number };
  now: string;
};

/** What POST /api/voice/tool answers (200 for any tool's outcome: the page hands `spoken` to the agent). */
export type ToolReply = {
  spoken: string;
  details?: Record<string, unknown>;
  needs_input?: { question: string; choices: string[] };
  isError: boolean;
  outcome: string;
  /** a write held for the owner's yes */
  confirm?: { id: string; expiresAt: string };
};

const NO_STORE = { "cache-control": "no-store" };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...NO_STORE } });
const fail = (status: number, error: string, code?: string, more: Record<string, unknown> = {}) => json(status, { error, ...(code ? { code } : {}), ...more });

const LIMITS = {
  callMinutes: VOICE_LIMITS.callMs / 60_000,
  writes: VOICE_LIMITS.writes,
  writesWindowMinutes: VOICE_LIMITS.writesWindowMs / 60_000,
  textChars: VOICE_LIMITS.textChars,
  confirmSeconds: VOICE_LIMITS.confirmMs / 1000,
};

/** A tool's result as the route answers it. */
const replyOf = (r: ToolRun): ToolReply => ({ ...r.out, isError: r.isError, outcome: r.outcome });

export function voiceApi(d: VoiceApiDeps) {
  const now = () => d.now?.() ?? new Date();
  const log = (line: string) => (d.log ?? console.warn)(line);

  type Gate = { ok: true; owner: string; settings: VoiceSettings } | { ok: false; res: Response };

  /** The switches, the migration, the owner's switch, then the owner rule; 404 while off (no button, nothing said). */
  async function gate(req: Request): Promise<Gate> {
    if (!voiceCallOn(d.env)) return { ok: false, res: fail(404, "not_found") };
    let settings: VoiceSettings;
    try {
      settings = await d.store.settings();
    } catch (e) {
      if (e instanceof VoiceNotReady) return { ok: false, res: fail(503, e.message, "not_ready") };
      throw e;
    }
    if (!settings.enabled) return { ok: false, res: fail(404, "not_found") };
    const viewer = await d.who(req);
    if (!viewer) return { ok: false, res: fail(401, "Sign in first.") };
    const owner = await d.owner();
    const email = viewer.subject.startsWith("user:") ? viewer.subject.slice(5).trim().toLowerCase() : null;
    const access = email ? await d.access(email) : null;
    const refusal = voiceOwnerRefusal(viewer, owner, access);
    if (refusal) return { ok: false, res: fail(403, refusal, "not_owner") };
    return { ok: true, owner: owner!.trim().toLowerCase(), settings };
  }

  /** McpNotReady-like failures as 503, the rest as a 500 that says nothing of why. */
  const guarded = async (fn: () => Promise<Response>): Promise<Response> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof VoiceNotReady) return fail(503, e.message, "not_ready");
      log(`[voice] ${e instanceof Error ? e.message : String(e)}`);
      return fail(500, "Something went wrong on this server. Try again in a moment.");
    }
  };

  const status = async (owner: string, settings: VoiceSettings): Promise<VoiceStatus> => {
    const p = d.provider(settings);
    const c = p.configured();
    const [active, u] = await Promise.all([d.store.activeCall(owner), d.store.usage(owner)]);
    return {
      on: true,
      provider: { name: p.name, configured: c.ok, why: c.ok ? null : c.why },
      active: active ? callView(active) : null,
      usage: { ...u, dailyCapMinutes: settings.dailyCapMinutes, monthlyCapMinutes: settings.monthlyCapMinutes },
      limits: LIMITS,
      now: now().toISOString(),
    };
  };

  /** A tool call's call: the owner's, going on. */
  const liveCallOf = async (owner: string, id: unknown): Promise<CallRow | null> => {
    const n = typeof id === "number" ? id : typeof id === "string" && /^\d{1,9}$/.test(id) ? Number(id) : NaN;
    const c = Number.isSafeInteger(n) ? await d.store.getCall(n) : null;
    return c && c.ownerEmail === owner && callLive(c, now()) ? c : null;
  };

  return {
    /** GET /api/voice/call: whether the owner can call now, the call going on, the minutes used. */
    status: (req: Request) =>
      guarded(async () => {
        const g = await gate(req);
        if (!g.ok) return g.res;
        return json(200, await status(g.owner, g.settings));
      }),

    /**
     * POST /api/voice/call: a new call (one at a time per owner: 409 with the one going on; the day's and month's caps:
     * 429, both before anything is minted), its row, then what the page starts it with (the provider's: nothing for the
     * stand-in; for ElevenLabs a conversation token or signed URL minted for this call, the key never leaving here).
     */
    start: (req: Request) =>
      guarded(async () => {
        const g = await gate(req);
        if (!g.ok) return g.res;
        const p = d.provider(g.settings);
        const c = p.configured();
        if (!c.ok) return fail(503, c.why, "not_configured");
        const u = await d.store.usage(g.owner);
        const cap = capRefusal(u, g.settings);
        if (cap) return fail(429, cap, "cap");
        const t = now();
        const r = await d.store.start({ owner: g.owner, provider: p.name, expiresAt: callExpiry(t, u, g.settings) });
        if (!r.ok) {
          const a = r.active;
          return fail(409, `A call is already on${a ? ` (started ${Math.max(0, Math.round((t.getTime() - a.startedAt.getTime()) / 60_000))} min ago)` : ""}, maybe in another tab: one call at a time. End it there, or end it from here.`, "busy", {
            active: a ? callView(a) : null,
          });
        }
        let session: VoiceSession;
        try {
          session = await p.mint(r.call);
        } catch (e) {
          // (the row ends at once, so it counts its few seconds and frees the owner's one call)
          await d.store.end(r.call.id, "error");
          if (e instanceof VoiceNotConfigured) return fail(503, e.message, "not_configured");
          const code = e instanceof VoiceMintFailed ? e.code : "error";
          log(`[voice] call ${r.call.id} couldn't start (${code})`);
          return fail(502, e instanceof VoiceMintFailed ? e.message : "The call couldn't start on this server. Nothing was started.", "mint_failed");
        }
        log(`[voice] call ${r.call.id} started (${p.name}) by ${g.owner}`);
        return json(201, { call: callView(r.call), session, limits: LIMITS, usage: { ...u, dailyCapMinutes: g.settings.dailyCapMinutes, monthlyCapMinutes: g.settings.monthlyCapMinutes } });
      }),

    /** POST /api/voice/call/<id>/end {how?}: ended (once; an ended call is answered as it is), its confirmations gone. */
    end: (req: Request, id: string) =>
      guarded(async () => {
        const g = await gate(req);
        if (!g.ok) return g.res;
        const n = /^\d{1,9}$/.test(id) ? Number(id) : NaN;
        const c = Number.isSafeInteger(n) ? await d.store.getCall(n) : null;
        if (!c || c.ownerEmail !== g.owner) return fail(404, "No such call of yours.");
        const text = await cappedText(req, 1024);
        let how: CallEnding = "ended";
        let why: CallEndReason | null = null;
        try {
          const b = JSON.parse(text || "{}") as { how?: unknown; why?: unknown };
          how = callEndingOf(b.how);
          why = callEndReasonOf(b.why);
        } catch {
          /* ended */
        }
        const ended = await d.store.end(c.id, how);
        d.confirms.dropCall(c.id);
        // (why: a fixed code the page sends, kept in the log only: connection_lost, mic, start_failed…)
        if (!c.endedAt) log(`[voice] call ${c.id} ended (${how}${why ? `: ${why}` : ""})`);
        return json(200, { call: ended ? callView(ended) : null });
      }),

    /**
     * POST /api/voice/tool {callId, tool, args, toolCallId?, confirm?} or {callId, cancel}: one of the connector's seven
     * tools for the owner's call going on. A write without `confirm` is held (the read-back and a confirmation id, nothing
     * posted); with it, the same tool and arguments within 2 minutes post once. `cancel` drops a held write.
     */
    tool: (req: Request) =>
      guarded(async () => {
        const g = await gate(req);
        if (!g.ok) return g.res;
        const text = await cappedText(req, VOICE_LIMITS.bodyBytes);
        if (text === null) return fail(413, "Too large.");
        let body: { callId?: unknown; tool?: unknown; args?: unknown; toolCallId?: unknown; confirm?: unknown; cancel?: unknown };
        try {
          body = JSON.parse(text) as typeof body;
        } catch {
          return fail(400, "Send JSON.");
        }
        if (!body || typeof body !== "object") return fail(400, "Send JSON.");
        const call = await liveCallOf(g.owner, body.callId);
        if (!call) return json(409, { spoken: VOICE_SPOKEN.callEnded, isError: true, outcome: "call_ended" } satisfies ToolReply);
        if (!d.limiter.take(`voice-call:${call.id}`, TOOL_CALL_LIMIT, now().getTime())) return json(429, { spoken: VOICE_SPOKEN.limited, isError: true, outcome: "limited" } satisfies ToolReply);
        const toolCallId = typeof body.toolCallId === "string" && /^[\w.:-]{1,100}$/.test(body.toolCallId) ? body.toolCallId : null;
        const caller = (rpcId: string | null): Caller => ({
          tokenId: null,
          clientId: null,
          email: g.owner,
          address: clientAddressOf(req.headers),
          family: `vc-${call.id}`,
          scopes: [SCOPE, WRITE_SCOPE],
          rpcId,
          via: "voice_call",
          callId: call.id,
        });

        // the owner's no (or Cancel on the panel): the held write goes, nothing posted
        if (typeof body.cancel === "string") {
          const dropped = d.confirms.drop(body.cancel, call.id);
          const spoken = dropped?.tool === "create_task" ? VOICE_SPOKEN.cancelledTask : VOICE_SPOKEN.cancelledReply;
          await d.runner(caller(toolCallId)).note(dropped?.tool ?? "cancel", {}, dropped ? "cancelled" : "not_found", spoken);
          return json(200, { spoken, details: { cancelled: !!dropped }, isError: false, outcome: dropped ? "cancelled" : "not_found" } satisfies ToolReply);
        }

        const tool = typeof body.tool === "string" && (TOOL_NAMES as readonly string[]).includes(body.tool) ? (body.tool as ToolName) : null;
        if (!tool) return json(400, { spoken: VOICE_SPOKEN.unknownTool, isError: true, outcome: "refused" } satisfies ToolReply);
        await d.store.bump(call.id, { toolCalls: 1 }).catch(() => {});
        const args = body.args ?? {};

        if (!WRITE_TOOLS.includes(tool)) return json(200, replyOf(await d.runner(caller(toolCallId)).call(tool, args)));

        // a write: a call's bounds (1,000 characters; 10 writes in 10 minutes), then two steps
        const subject = `user:${g.owner}`;
        const bounds = {
          maxText: VOICE_LIMITS.textChars,
          tooLong: VOICE_SPOKEN.tooLong,
          tooMany: VOICE_SPOKEN.tooMany,
          writesLeft: async () => (await d.store.writesSince(subject, VOICE_LIMITS.writesWindowMs)) < VOICE_LIMITS.writes,
        };
        if (typeof body.confirm !== "string") {
          const r = await d.runner(caller(toolCallId)).call(tool, args, { hold: true, bounds });
          if (r.outcome !== "needs_confirm") return json(200, replyOf(r));
          const held = d.confirms.hold({ callId: call.id, owner: g.owner, tool, args });
          return json(200, { ...replyOf(r), confirm: { id: held.id, expiresAt: held.expiresAt.toISOString() } } satisfies ToolReply);
        }
        const confirm = body.confirm;
        const taken = d.confirms.take(confirm, { callId: call.id, owner: g.owner, tool, args });
        if (taken.kind === "unknown" || taken.kind === "expired" || taken.kind === "mismatch") {
          const spoken = taken.kind === "mismatch" ? VOICE_SPOKEN.mismatch : VOICE_SPOKEN.expired;
          await d.runner(caller(toolCallId)).note(tool, args, "refused", spoken);
          return json(200, { spoken, isError: true, outcome: "refused", details: { confirm: taken.kind } } satisfies ToolReply);
        }
        // (the confirmation's id is the write's call key: presented again, the same message, never a second one)
        const r = await d.runner(caller(confirm)).call(tool, args, { bounds });
        if (r.outcome === "ok") {
          d.confirms.markUsed(confirm);
          if (taken.kind === "ok" && r.out.details?.repeated !== true) await d.store.bump(call.id, { writes: 1 }).catch(() => {});
        }
        return json(200, replyOf(r));
      }),
  };
}

export type VoiceApi = ReturnType<typeof voiceApi>;
