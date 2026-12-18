// A tab whose main thread stops (Chrome's "Page Unresponsive"; 2026-12-17, the admin tab with its terminals) leaves
// no trace: its polls just stop. The page beats to a worker of its own once a second, with what it's doing (the page,
// its terminals' sizes, renderer and the bytes each received lately); the worker, on its own thread, still runs when
// the page doesn't, and says so to the admin's log (POST /api/client-hang): when the beats stop for STALL_MS, and
// again when they come back, with how long it was. A frame that ran long and ended (long-animation-frame) says which
// scripts ran in it. Never what's on a terminal, typed or shown. Pure, so hang-watch-core.test.ts runs it directly;
// hang-watch.ts and hang-worker.ts wire it to the page.
import { z } from "zod";

/** The page silent this long is called stalled ("frozen": over 5 s). */
export const STALL_MS = 5000;
/** A finished frame this long is noted, with the scripts that ran in it. */
export const LONG_FRAME_MS = 1000;
/** At most one long-frame note a tab in this long. */
export const LONG_FRAME_EVERY_MS = 30_000;
/** The seconds of byte counts a beat carries. */
export const RECENT_S = 5;

/** One terminal of the tab, as the bridge counts it: never its content. */
export type TermStat = {
  name: string;
  /** "126x34" */
  size: string;
  /** its box laid out on screen (not minimized) */
  shown: boolean;
  /** its socket open */
  open: boolean;
  /** xterm's DOM renderer, the only one since the canvas addon went (2026-12-18) */
  renderer: "dom";
  /** base64 characters of output received in the last RECENT_S seconds, in how many messages, the largest */
  rx: number;
  msgs: number;
  maxMsg: number;
};

/** What the page was doing, beat by beat. */
export type HangContext = { page: string; uptimeS: number; dpr: number; terms: TermStat[] };

export type WatchState = {
  lastBeat: number;
  lastTick: number;
  hidden: boolean;
  /** when the beats stopped, while they still are */
  stalledSince: number | null;
  ctx: HangContext | null;
};

export type WatchEvent =
  | { kind: "beat"; at: number; hidden: boolean; ctx?: HangContext }
  | { kind: "tick"; at: number };

export type HangReport = { kind: "stalled" | "recovered"; ms: number; ctx: HangContext | null };

export function initialWatch(at: number): WatchState {
  return { lastBeat: at, lastTick: at, hidden: false, stalledSince: null, ctx: null };
}

/**
 * The worker's whole judgement, one event at a time. A beat ends a stall (recovered, with its length). A tick (the
 * worker's own second) finds one: the page visible and no beat for STALL_MS. A hidden tab's timers are throttled by
 * the browser, so it is never judged; and a tick itself late by STALL_MS means the computer slept (or the worker was
 * held too), so the clock starts again rather than calling the page stalled.
 */
export function watchStep(s: WatchState, e: WatchEvent): { state: WatchState; report: HangReport | null } {
  if (e.kind === "beat") {
    const report: HangReport | null =
      s.stalledSince !== null ? { kind: "recovered", ms: Math.max(0, e.at - s.stalledSince), ctx: s.ctx } : null;
    return { state: { ...s, lastBeat: e.at, hidden: e.hidden, stalledSince: null, ctx: e.ctx ?? s.ctx }, report };
  }
  if (e.at - s.lastTick >= STALL_MS) return { state: { ...s, lastTick: e.at, lastBeat: e.at, stalledSince: null }, report: null };
  const state = { ...s, lastTick: e.at };
  if (s.hidden || s.stalledSince !== null || e.at - s.lastBeat < STALL_MS) return { state, report: null };
  return { state: { ...state, stalledSince: s.lastBeat }, report: { kind: "stalled", ms: e.at - s.lastBeat, ctx: s.ctx } };
}

/** One script of a long animation frame, as the note keeps it. */
export type FrameScript = { invoker: string; type: string; source: string; fn: string; ms: number };

type LoafScript = {
  invoker?: string;
  invokerType?: string;
  sourceURL?: string;
  sourceFunctionName?: string;
  sourceCharPosition?: number;
  duration?: number;
};

/** The longest scripts of a long-animation-frame entry, at most `n`: where they are, never what they did. */
export function frameScripts(scripts: readonly LoafScript[] | undefined, n = 3): FrameScript[] {
  return [...(scripts ?? [])]
    .sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0))
    .slice(0, n)
    .map((s) => ({
      invoker: String(s.invoker ?? "").slice(0, 120),
      type: String(s.invokerType ?? "").slice(0, 40),
      source: `${scriptPath(s.sourceURL)}${s.sourceCharPosition !== undefined && s.sourceCharPosition >= 0 ? `:${s.sourceCharPosition}` : ""}`,
      fn: String(s.sourceFunctionName ?? "").slice(0, 80),
      ms: Math.round(s.duration ?? 0),
    }));
}

/** A script's URL as its path alone (no origin, query or fragment). */
export function scriptPath(url: string | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).pathname.slice(0, 160);
  } catch {
    return url.split(/[?#]/)[0].slice(0, 160);
  }
}

/** The page's path within the admin (its base path off), for the route it is. */
export function pagePath(pathname: string, basePath: string): string {
  return basePath && (pathname === basePath || pathname.startsWith(`${basePath}/`)) ? pathname.slice(basePath.length) || "/" : pathname;
}

/** A terminal's per-second samples summed (the page keeps the last RECENT_S). */
export function sumRecent(samples: readonly { rx: number; msgs: number; maxMsg: number }[]): { rx: number; msgs: number; maxMsg: number } {
  return samples.reduce((a, s) => ({ rx: a.rx + s.rx, msgs: a.msgs + s.msgs, maxMsg: Math.max(a.maxMsg, s.maxMsg) }), { rx: 0, msgs: 0, maxMsg: 0 });
}

const count = z.number().int().min(0).max(1e12);
const termSchema = z.object({
  name: z.string().max(120),
  size: z.string().max(16),
  shown: z.boolean(),
  open: z.boolean(),
  // ("canvas" from a tab still on a build from before the canvas addon went)
  renderer: z.enum(["canvas", "dom"]),
  rx: count,
  msgs: count,
  maxMsg: count,
});
const ctxSchema = z.object({
  page: z.string().max(200),
  uptimeS: count,
  dpr: z.number().min(0).max(16),
  terms: z.array(termSchema).max(40),
});
const scriptSchema = z.object({
  invoker: z.string().max(120),
  type: z.string().max(40),
  source: z.string().max(180),
  fn: z.string().max(80),
  ms: count,
});

/** What POST /api/client-hang takes: from the worker (stalled, recovered) or the page (a long frame). */
export const hangNoteSchema = z.object({
  kind: z.enum(["stalled", "recovered", "long-frame"]),
  ms: count,
  ctx: ctxSchema.nullable(),
  scripts: z.array(scriptSchema).max(5).optional(),
});
export type HangNote = z.infer<typeof hangNoteSchema>;

/** "Chrome 159 · macOS" from the request's User-Agent and Sec-CH-UA-Platform: the browser's name and major only. */
export function browserOf(ua: string | null, platform: string | null): string {
  const s = ua ?? "";
  const m =
    /\b(Edg|OPR|Firefox)\/(\d+)/.exec(s) ?? /\b(?:Headless)?(Chrome)\/(\d+)/.exec(s) ?? (/Safari\//.test(s) ? /\b(Version)\/(\d+)/.exec(s) : null);
  const name = m ? ({ Edg: "Edge", OPR: "Opera", Version: "Safari" } as Record<string, string>)[m[1]] ?? m[1] : "unknown";
  const os = (platform ?? "").replace(/"/g, "").trim().slice(0, 20) ||
    (/Mac OS X/.test(s) ? "macOS" : /Windows/.test(s) ? "Windows" : /Android/.test(s) ? "Android" : /Linux/.test(s) ? "Linux" : "");
  return [m ? `${name} ${m[2]}` : name, os].filter(Boolean).join(" · ");
}

/** The note as one line of the admin's log. Control characters out, so a name can't start a line of its own. */
export function noteLine(n: HangNote, browser: string): string {
  const head =
    n.kind === "stalled" ? `page stalled ${(n.ms / 1000).toFixed(1)} s so far`
    : n.kind === "recovered" ? `page answered again after ${(n.ms / 1000).toFixed(1)} s`
    : `long frame ${n.ms} ms`;
  const c = n.ctx;
  const where = c ? ` on ${c.page}, ${c.uptimeS} s after load, dpr ${c.dpr}` : "";
  const terms = c?.terms.length
    ? `; terminals: ${c.terms
      .map((t) => `${t.name} ${t.size} ${t.renderer}${t.shown ? "" : " hidden"}${t.open ? "" : " closed"} rx ${t.rx}/${t.msgs} max ${t.maxMsg}`)
      .join(", ")}`
    : "";
  const scripts = n.scripts?.length ? `; scripts: ${n.scripts.map((s) => `${s.ms} ms ${s.type} ${s.invoker} ${s.fn} ${s.source}`.replace(/\s+/g, " ").trim()).join(" | ")}` : "";
  return `[client-hang] ${head} (${browser})${where}${terms}${scripts}`.replace(/[\u0000-\u001f\u007f]/g, " ");
}
