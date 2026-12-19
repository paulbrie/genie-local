"use client";

import { ChevronDown, Mic, MicOff, Phone, PhoneCall, PhoneOff, RotateCcw, Send } from "lucide-react";
import { useCallback, useEffect, useReducer, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { BASE_PATH } from "@/lib/config";
import { speechEnv } from "@/lib/speech-input-core";
import { useIsMobile } from "@/lib/use-is-mobile";
import {
  agentReply,
  autoEnd,
  CALL_CHANNEL,
  callReducer,
  clockOf,
  consentKey,
  CONSENT_LINE,
  INITIAL_CALL,
  isLive,
  LANG_KEY,
  micProblem,
  pendingOf,
  shownState,
  STAND_IN_LINE,
  STATE_WORDS,
  type CallDriver,
  type CallEndReason,
  type CallLang,
  type CallSession,
  type ToolReplyIn,
  type ToolRequest,
} from "@/lib/voice/call-core";
import { STAND_IN_SCRIPTS } from "@/lib/voice/stand-in-core";

import { call } from "./chat-client";
import { driverFor } from "./voice-call-drivers";
import { loadElevenLabs } from "./voice-call-elevenlabs";
import "./voice-call.css";

// The voice call in the admin, the page's side (AGENTS.md "The voice call in the admin"): the Talk button in the Chief
// of Staff header (the Claude connector's owner only, voice calls on: GET /api/voice/call says so) and the call's
// panel, a dock at the bottom right on a computer and a sheet over the chat bar on a phone. A call runs through a
// driver (voice-call-drivers.ts: the stand-in on a test instance, else ElevenLabs', voice-call-elevenlabs.ts, its SDK
// loaded only now); for ElevenLabs the microphone is asked for before anything is started, so a refusal starts no call
// and mints nothing. Each tool its agent calls is run by this page with its own session (/api/voice/tool), a write
// read back first and posted only with the owner's yes (said, or Post on the panel). One call at a time (the
// server's, and the other tabs told); dictation waits while it is on; the page follows the thread the call reads or
// answers (voice-follow.tsx) as for the Claude connector. The rules are call-core.ts's (pure, tested).

// ─── A call on in this tab (the chat bar's dictation waits) ─────────────────

let callOnNow = false;
const listeners = new Set<() => void>();
function setCallOn(on: boolean) {
  if (on === callOnNow) return;
  callOnNow = on;
  for (const f of listeners) f();
}
/** Whether a voice call goes on in this tab: dictation and a call exclude each other. */
export function useCallOn(): boolean {
  return useSyncExternalStore(
    (f) => {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    () => callOnNow,
    () => false,
  );
}

type Status = {
  on: true;
  provider: { name: "stand-in" | "elevenlabs"; configured: boolean; why: string | null };
  active: { id: number; startedAt: string; expiresAt: string } | null;
  usage: { daySeconds: number; monthSeconds: number; dailyCapMinutes: number; monthlyCapMinutes: number };
};

type Live = { id: number; expiresAt: number; provider: "stand-in" | "elevenlabs" };

const errorWords = (r: { status: number; json: Record<string, unknown> }) => (typeof r.json.error === "string" && r.json.error !== "not_found" ? r.json.error : `The call couldn't start (${r.status}).`);

/**
 * The microphone, asked for before a call starts (within the press, so the browser's question comes at once): a
 * refusal is said in words and nothing is started, no call row, no token. The stream is kept until the call's own
 * starts (some browsers ask again otherwise), then stopped.
 */
async function askMic(): Promise<{ ok: true; stop(): void } | { ok: false; words: string }> {
  const env = speechEnv({ ua: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints, secure: window.isSecureContext, hasApi: true });
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) return { ok: false, words: micProblem("insecure", env).words };
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    return { ok: true, stop: () => stream.getTracks().forEach((t) => t.stop()) };
  } catch (e) {
    const name = e && typeof e === "object" && "name" in e ? String((e as { name: unknown }).name) : null;
    const state = navigator.permissions ? await navigator.permissions.query({ name: "microphone" as PermissionName }).then((p) => p.state, () => null) : null;
    return { ok: false, words: micProblem(name, env, state).words };
  }
}

export type VoiceCall = { talk: ReactNode; panel: ReactNode; on: boolean };

/** The Talk button and the call's panel, for the person `who` (null: not known yet). */
export function useVoiceCall(who: string | null): VoiceCall {
  const [status, setStatus] = useState<Status | null>(null);
  const [s, dispatch] = useReducer(callReducer, INITIAL_CALL);
  const [lang, setLangState] = useState<CallLang>(() => (typeof window !== "undefined" && localStorage.getItem(LANG_KEY) === "en" ? "en" : "fr"));
  const [otherTab, setOtherTab] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const live = useRef<Live | null>(null);
  const driver = useRef<CallDriver | null>(null);
  // (the same two for drawing: the provider of the call on, and its driver for the stand-in's controls)
  const [current, setCurrent] = useState<{ provider: Live["provider"]; driver: CallDriver } | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  const hiddenSince = useRef<number | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  // the panel put away while the call goes on (the header's clock brings it back; a write to confirm unfolds it, and an
  // end or an error shows it)
  const [folded, setFolded] = useState(false);
  const phone = useIsMobile("(max-width: 639px)");
  const on = isLive(s.phase);

  // whether this person may call: read once, after a call, and when the tab comes back (never polled)
  const [statusTick, setStatusTick] = useState(0);
  const readStatus = useCallback(() => setStatusTick((t) => t + 1), []);
  useEffect(() => {
    if (!who) return;
    let active = true;
    const run = async () => {
      const r = await call("/api/voice/call", "GET");
      if (active) setStatus(r.ok ? (r.json as unknown as Status) : null);
    };
    void run();
    const back = () => {
      hiddenSince.current = document.visibilityState === "hidden" ? Date.now() : null;
      if (document.visibilityState === "visible") void run();
    };
    document.addEventListener("visibilitychange", back);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", back);
    };
  }, [who, statusTick]);

  // the other tabs of this browser: one call at a time
  const onRef = useRef(false);
  useEffect(() => {
    onRef.current = on;
  }, [on]);
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const ch = new BroadcastChannel(CALL_CHANNEL);
    channel.current = ch;
    ch.onmessage = (e: MessageEvent<{ type?: string; on?: boolean }>) => {
      if (e.data?.type === "call") setOtherTab(!!e.data.on);
      if (e.data?.type === "ask" && onRef.current) ch.postMessage({ type: "call", on: true });
    };
    ch.postMessage({ type: "ask" });
    return () => {
      ch.close();
      channel.current = null;
    };
  }, []);

  /** The call ends here: the driver stopped, the server told (how, and why for its log), the other tabs too. */
  const finish = useCallback(
    async (how: "ended" | "expired" | "silence" | "hidden" | "error", why?: CallEndReason) => {
      const c = live.current;
      live.current = null;
      const d = driver.current;
      driver.current = null;
      setCurrent(null);
      await d?.end();
      setCallOn(false);
      channel.current?.postMessage({ type: "call", on: false });
      if (how !== "error") dispatch({ type: "ended", at: Date.now() });
      if (c) await call(`/api/voice/call/${c.id}/end`, "POST", { how, ...(why ? { why } : {}) });
      readStatus();
    },
    [readStatus],
  );

  /** One of the agent's client tools, run with this page's session: its answer as the agent gets it. */
  const runTool = useCallback(
    async (req: ToolRequest): Promise<string> => {
      const c = live.current;
      if (!c) return agentReply({ spoken: "L'appel est terminé.", isError: true });
      if (req.tool === "cancel_write") {
        const r = await call("/api/voice/tool", "POST", { callId: c.id, cancel: String(req.params.confirm ?? "") });
        dispatch({ type: "pending", pending: null });
        return agentReply(r.json as ToolReplyIn);
      }
      const { confirm, ...args } = req.params;
      const r = await call("/api/voice/tool", "POST", { callId: c.id, tool: req.tool, args, toolCallId: req.id, ...(typeof confirm === "string" ? { confirm } : {}) });
      const reply = r.json as ToolReplyIn;
      if (r.status === 409 && reply.outcome === "call_ended") void finish("ended");
      const pending = pendingOf(req.tool, args, reply);
      if (pending) {
        // a write to confirm shows the panel, and it stays shown
        setFolded(false);
        dispatch({ type: "pending", pending });
      } else if (typeof confirm === "string") dispatch(reply.outcome === "ok" ? { type: "posted" } : { type: "pending", pending: null });
      if (!reply.spoken) return agentReply({ spoken: "Je n'ai pas pu le faire. Réessaie dans un instant.", isError: true });
      return agentReply(reply);
    },
    [finish],
  );

  /** The call itself: its row and what was minted for it (the server's), then the driver over it. */
  const begin = useCallback(async () => {
    const r = await call("/api/voice/call", "POST", { lang });
    if (!r.ok) {
      const a = r.json.active as { id: number; startedAt: string } | null | undefined;
      dispatch({ type: "error", words: errorWords(r), busy: a ? { id: a.id, startedAt: a.startedAt } : null, at: Date.now() });
      readStatus();
      return;
    }
    const cv = r.json.call as { id: number; expiresAt: string; provider: "stand-in" | "elevenlabs" };
    const session = r.json.session as CallSession;
    live.current = { id: cv.id, expiresAt: Date.parse(cv.expiresAt), provider: cv.provider };
    dispatch({ type: "started", at: Date.now() });
    setCallOn(true);
    channel.current?.postMessage({ type: "call", on: true });
    const d = driverFor(session);
    driver.current = d;
    setCurrent({ provider: cv.provider, driver: d });
    await d.start(
      session,
      { lang },
      {
        status: (st) => dispatch({ type: "status", status: st, at: Date.now() }),
        transcript: (line) => dispatch({ type: "said", line, at: Date.now() }),
        tool: runTool,
        error: (words, why) => {
          dispatch({ type: "error", words, at: Date.now() });
          void finish("error", why);
        },
        ended: (how, why) => void finish(how ?? "ended", why),
      },
    );
  }, [lang, readStatus, runTool, finish]);

  const connect = useCallback(async () => {
    dispatch({ type: "starting" });
    // ElevenLabs: the SDK fetched meanwhile, and the microphone first (refused: nothing started)
    let mic: { stop(): void } | null = null;
    if (status?.provider.name === "elevenlabs") {
      void loadElevenLabs().catch(() => {});
      const m = await askMic();
      if (!m.ok) return dispatch({ type: "error", words: m.words, at: Date.now() });
      mic = m;
    }
    try {
      await begin();
    } finally {
      mic?.stop();
    }
  }, [status?.provider.name, begin]);

  const start = useCallback(() => {
    if (!who || isLive(s.phase) || s.phase === "starting") return;
    setFolded(false);
    if (localStorage.getItem(consentKey(who)) !== "1") dispatch({ type: "consent" });
    else void connect();
  }, [who, s.phase, connect]);

  const accept = useCallback(() => {
    if (who) localStorage.setItem(consentKey(who), "1");
    void connect();
  }, [who, connect]);

  // the clock, the call's end, silence, a phone hidden too long, a write's confirmation running out
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => {
      const n = Date.now();
      setNow(n);
      const why = autoEnd(s, { now: n, expiresAt: live.current?.expiresAt ?? null, hiddenSince: hiddenSince.current, phone });
      if (why) void finish(why);
      else if (s.pending && n >= Date.parse(s.pending.expiresAt)) dispatch({ type: "pending", pending: null });
    }, 1000);
    return () => clearInterval(t);
  }, [on, s, phone, finish]);

  // a phone's screen kept on while a call goes on
  useEffect(() => {
    if (!on || !phone || !("wakeLock" in navigator)) return;
    let lock: { release(): Promise<void> } | null = null;
    (navigator as unknown as { wakeLock: { request(t: "screen"): Promise<{ release(): Promise<void> }> } }).wakeLock
      .request("screen")
      .then((l) => (lock = l))
      .catch(() => {});
    return () => void lock?.release().catch(() => {});
  }, [on, phone]);

  // the page left during a call: the server is told (else the call ends at its own end)
  useEffect(() => {
    const leave = () => {
      const c = live.current;
      if (c) navigator.sendBeacon?.(`${BASE_PATH}/api/voice/call/${c.id}/end`, new Blob([JSON.stringify({ how: "ended" })], { type: "application/json" }));
    };
    window.addEventListener("pagehide", leave);
    return () => window.removeEventListener("pagehide", leave);
  }, []);

  const toggleMute = useCallback(() => {
    const m = !s.muted;
    driver.current?.setMuted(m);
    dispatch({ type: "muted", muted: m });
  }, [s.muted]);

  const setLang = useCallback((l: CallLang) => {
    setLangState(l);
    localStorage.setItem(LANG_KEY, l);
    driver.current?.setLanguage(l);
  }, []);

  /** The panel's Post and Cancel: the same as the owner's spoken yes or no; the agent then says what came of it. */
  const decide = useCallback(
    async (yes: boolean) => {
      const p = s.pending;
      if (!p) return;
      const reply = await runTool(yes ? { id: `panel-${Date.now().toString(36)}`, tool: p.tool, params: { ...p.args, confirm: p.confirm } } : { id: `panel-${Date.now().toString(36)}`, tool: "cancel_write", params: { confirm: p.confirm } });
      try {
        driver.current?.tell((JSON.parse(reply) as { spoken: string }).spoken);
      } catch {
        /* nothing to say */
      }
    },
    [s.pending, runTool],
  );

  const endOther = useCallback(async () => {
    if (!s.busy) return;
    await call(`/api/voice/call/${s.busy.id}/end`, "POST", { how: "other_tab" });
    dispatch({ type: "close" });
    readStatus();
  }, [s.busy, readStatus]);

  if (!status || !who) return { talk: null, panel: null, on };

  const elapsed = s.startedAt ? (s.endedAt ?? now) - s.startedAt : 0;
  const shown = shownState(s);
  const standIn = (current?.provider ?? status.provider.name) === "stand-in";
  const busyElsewhere = otherTab && !on;
  const hidden = folded && isLive(s.phase) && !s.pending;
  const stateWords = shown === "error" && !s.startedAt ? "Not started" : STATE_WORDS[shown];
  const toggleFold = () => {
    setFolded(!hidden);
    if (hidden) requestAnimationFrame(() => panelRef.current?.focus());
  };
  const talk = (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="sm"
            variant={on ? "default" : "outline"}
            className="chf-talk"
            data-on={on ? "" : undefined}
            aria-expanded={on ? !hidden : undefined}
            aria-label={on ? `In a voice call, ${clockOf(elapsed)}: ${hidden ? "show" : "hide"} the call's panel` : "Talk: start a voice call"}
            disabled={busyElsewhere || s.phase === "starting"}
            data-testid="voice-talk"
            onClick={() => (on ? toggleFold() : start())}
          />
        }
      >
        {on ? <PhoneCall aria-hidden /> : <Phone aria-hidden />}
        <span className="chf-hide-phone">{on ? clockOf(elapsed) : "Talk"}</span>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {busyElsewhere
          ? "A call is on in another tab of this browser: one call at a time."
          : on
            ? `A voice call is on: ${hidden ? "show" : "hide"} its panel (the call goes on either way).`
            : `Talk to the factory by voice: status, threads, replies and tasks, each write read back before it's posted. ${Math.floor(status.usage.daySeconds / 60)} of ${status.usage.dailyCapMinutes} min used in 24 h.`}
      </TooltipContent>
    </Tooltip>
  );

  const panel =
    s.phase === "idle" ? null : (
      <section ref={panelRef} tabIndex={-1} hidden={hidden} className="chf-vc" role="region" aria-label="Voice call" data-state={shown} data-voice-call="" data-testid="voice-panel">
        <header className="chf-vc-head">
          <span className="chf-vc-dot" data-state={shown} aria-hidden />
          <h2 className="chf-vc-title">Voice call</h2>
          <span className="chf-vc-state" role="status" aria-live="polite" data-testid="voice-state">
            {stateWords}
          </span>
          {s.startedAt && <span className="chf-vc-time" aria-label={`Call time ${clockOf(elapsed)}`}>{clockOf(elapsed)}</span>}
          <span className="chf-vc-lang" role="group" aria-label="The call's language">
            {(["fr", "en"] as const).map((l) => (
              <button key={l} type="button" aria-pressed={lang === l} onClick={() => setLang(l)}>
                {l.toUpperCase()}
              </button>
            ))}
          </span>
          {isLive(s.phase) && (
            <button type="button" className="chf-vc-fold" aria-label="Hide the panel: the call goes on" onClick={() => setFolded(true)} data-testid="voice-fold">
              <ChevronDown aria-hidden />
            </button>
          )}
        </header>

        {s.phase === "consent" ? (
          <div className="chf-vc-consent-ask">
            <p>{CONSENT_LINE}</p>
            {standIn && <p className="chf-vc-muted">{STAND_IN_LINE}</p>}
            <div className="chf-vc-actions">
              <Button size="sm" onClick={accept} data-testid="voice-accept">
                <Phone aria-hidden /> Start the call
              </Button>
              <Button size="sm" variant="ghost" onClick={() => dispatch({ type: "close" })}>
                Not now
              </Button>
            </div>
          </div>
        ) : (
          <>
            {(s.lines.length > 0 || !!s.tentative || isLive(s.phase)) && (
              <div className="chf-vc-log" role="log" aria-label="What was said" data-testid="voice-log" ref={(el) => void (el && (el.scrollTop = el.scrollHeight))}>
                {s.lines.map((l) => (
                  <p key={l.id} className="chf-vc-line" data-role={l.role}>
                    <span className="chf-vc-who">{l.role === "you" ? "You" : "Voice"}</span> {l.text}
                  </p>
                ))}
                {s.tentativeAgent && (
                  <p className="chf-vc-line chf-vc-tentative" data-role="agent" aria-hidden data-testid="voice-tentative-agent">
                    <span className="chf-vc-who">Voice</span> {s.tentativeAgent}…
                  </p>
                )}
                {s.tentative && (
                  <p className="chf-vc-line chf-vc-tentative" data-role="you" aria-hidden data-testid="voice-tentative">
                    <span className="chf-vc-who">You</span> {s.tentative}…
                  </p>
                )}
                {!s.lines.length && !s.tentative && !s.tentativeAgent && isLive(s.phase) && <p className="chf-vc-muted">Say what you need: the factory&apos;s state, a thread to read, a reply, a task.</p>}
              </div>
            )}

            {s.pending && (
              <div className="chf-vc-confirm" role="group" aria-label="A write waiting for your yes" data-testid="voice-confirm">
                <p className="chf-vc-confirm-head">
                  {s.pending.tool === "reply_thread" ? (
                    <>
                      Post in <b>{s.pending.where === "main" ? "the main chat" : s.pending.where}</b>
                      {s.pending.whereTitle ? <span className="chf-vc-muted"> · {s.pending.whereTitle}</span> : null}?
                    </>
                  ) : (
                    <>
                      Open a task for <b>{s.pending.where}</b>
                      {s.pending.whereTitle ? <span className="chf-vc-muted"> · {s.pending.whereTitle}</span> : null}?
                    </>
                  )}
                </p>
                <blockquote className="chf-vc-quote">{s.pending.text}</blockquote>
                <div className="chf-vc-actions">
                  <Button size="sm" onClick={() => void decide(true)} data-testid="voice-post">
                    <Send aria-hidden /> {s.pending.tool === "reply_thread" ? "Post" : "Open it"}
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => void decide(false)} data-testid="voice-cancel">
                    Cancel
                  </Button>
                  <span className="chf-vc-muted">or say yes or no</span>
                </div>
              </div>
            )}

            {(s.phase === "error" || s.phase === "ended") && (
              <div className="chf-vc-end" role={s.phase === "error" ? "alert" : undefined}>
                {s.phase === "error" ? (
                  <p>{s.error}</p>
                ) : (
                  <p>
                    Call ended · {clockOf(elapsed)}
                    {s.writes ? ` · ${s.writes} posted` : ""}
                  </p>
                )}
                <div className="chf-vc-actions">
                  {s.busy ? (
                    <Button size="sm" variant="outline" onClick={() => void endOther()} data-testid="voice-end-other">
                      End that call
                    </Button>
                  ) : (
                    <Button size="sm" variant="outline" onClick={start} disabled={busyElsewhere} data-testid="voice-again">
                      <RotateCcw aria-hidden /> Call again
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" onClick={() => dispatch({ type: "close" })}>
                    Close
                  </Button>
                </div>
              </div>
            )}

            {standIn && isLive(s.phase) && <StandInControls driver={current?.driver ?? null} muted={s.muted} />}

            {(isLive(s.phase) || s.phase === "starting") && (
              <footer className="chf-vc-foot">
                <Button size="sm" variant="outline" aria-pressed={s.muted} onClick={toggleMute} disabled={!isLive(s.phase)} data-testid="voice-mute">
                  {s.muted ? <MicOff aria-hidden /> : <Mic aria-hidden />} {s.muted ? "Unmute" : "Mute"}
                </Button>
                <Button size="sm" variant="destructive" onClick={() => void finish("ended")} disabled={!isLive(s.phase)} data-testid="voice-end">
                  <PhoneOff aria-hidden /> End call
                </Button>
              </footer>
            )}
          </>
        )}
        {s.phase !== "consent" && <p className="chf-vc-consent">{standIn ? STAND_IN_LINE : CONSENT_LINE}</p>}
      </section>
    );

  return { talk, panel, on };
}

/** The stand-in's controls (a test instance only): a sentence typed as if said, or a scripted conversation. */
function StandInControls({ driver, muted }: { driver: CallDriver | null; muted: boolean }) {
  const [text, setText] = useState("");
  const [script, setScript] = useState(Object.keys(STAND_IN_SCRIPTS)[0]);
  const say = (t: string) => {
    if (!t.trim()) return;
    driver?.simulate?.(t.trim());
    setText("");
  };
  return (
    <form
      className="chf-vc-sim"
      aria-label="Stand-in: what you say"
      onSubmit={(e) => {
        e.preventDefault();
        say(text);
      }}
    >
      <input
        className="chf-vc-sim-input"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={muted ? "Muted: not heard" : "What you'd say…"}
        aria-label="What you say (stand-in)"
        disabled={muted}
        data-testid="voice-say"
      />
      <Button type="submit" size="sm" variant="outline" disabled={muted || !text.trim()}>
        Say
      </Button>
      <select className="chf-vc-sim-script" value={script} onChange={(e) => setScript(e.target.value)} aria-label="Scripted conversation">
        {Object.keys(STAND_IN_SCRIPTS).map((k) => (
          <option key={k} value={k}>
            {k}
          </option>
        ))}
      </select>
      <Button type="button" size="sm" variant="ghost" disabled={muted} onClick={() => STAND_IN_SCRIPTS[script]?.forEach((t) => driver?.simulate?.(t))}>
        Run
      </Button>
    </form>
  );
}
