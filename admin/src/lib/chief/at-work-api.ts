// GET /api/chief/at-work?stream=main|<n>[&since=<cursor>][&open=<id,…>]: the "at work" blocks under a stream's people's
// messages (at-work.tsx; at-work-core.ts says what a block is and its scope): for the stream's latest messages told to
// the chief, each one's block from the chief's own transcript (its Claude session's, read from its tail by the staff
// terminal's reader, parsed by at-work-parse.ts, masked there), with its steps: for a block at work those new or
// changed since the page's cursor (all of them on `reset`), for one folded only when the page opens it (`open`, all
// of them, `full`). Only the chief's own session is ever read, never a sub-agent's transcript, and only that stream's
// messages are asked of the database. Anyone signed in reads it, as the page and the staff terminal; it changes
// nothing. A block whose reply posted is kept here as it was (the latest 300), so it stays once the transcript's tail
// moves on or the chief's session changes; until the admin restarts. Injected deps, tested in at-work-api.test.ts;
// wired in index.ts.

import { NextResponse } from "next/server";

import type { Viewer } from "./api";
import { atWork, cursorRev, linesOf, stepsIn, workBlocks, type ChiefState, type WorkBlock, type WorkData, type WorkMessage, type WorkStep } from "./at-work-core";
import type { WorkParse } from "./at-work-parse";
import { ChiefNotReady } from "./store";

export type AtWorkDeps = {
  who(req: Request): Promise<Viewer | null>;
  /** whether the thread is there (asked only when it has no message told) */
  threadExists(id: number): Promise<boolean>;
  /** the stream's latest people's messages told to the chief (chat-store toldMessages) */
  messages(threadId: number | null): Promise<WorkMessage[]>;
  /** the chief's Claude session and its terminal's state, or why its steps can't be read */
  chief(): Promise<{ session: string | null; state: ChiefState; why: string | null }>;
  /** the chief's own transcript as parsed now; null when it isn't there */
  read(session: string): Promise<{ partial: boolean; parse: WorkParse } | null>;
  /** the blocks whose reply posted, kept as they were (keptBlocks) */
  kept?: KeptBlocks;
  now?: () => Date;
};

/** A block whose reply posted, as it was then: its summary and its steps. */
export type KeptBlock = { block: WorkBlock; lines: WorkStep[] };

/** The latest `max` blocks whose reply posted, by message (in memory: an admin's restart forgets them). */
export function keptBlocks(max = 300) {
  const m = new Map<number, KeptBlock>();
  return {
    get: (id: number) => m.get(id),
    set(id: number, v: KeptBlock) {
      m.delete(id);
      m.set(id, v);
      while (m.size > max) m.delete(m.keys().next().value as number);
    },
    size: () => m.size,
  };
}
export type KeptBlocks = ReturnType<typeof keptBlocks>;

const NO_STORE = { "cache-control": "no-store" };
const json = (status: number, body: unknown) => NextResponse.json(body, { status, headers: NO_STORE });
const fail = (status: number, message: string) => json(status, { error: message });

/** a done block is kept once none of its calls is still waiting for its answer (the reply's own, a second after), or
 *  a minute after */
const KEEP_AFTER_MS = 60_000;

export function atWorkApi(d: AtWorkDeps) {
  const now = () => d.now?.() ?? new Date();
  return {
    async get(req: Request): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      const q = new URL(req.url).searchParams;
      const raw = q.get("stream") ?? "";
      if (raw !== "main" && (!/^\d{1,9}$/.test(raw) || Number(raw) < 1)) return fail(400, "?stream=main or a thread's number");
      const threadId = raw === "main" ? null : Number(raw);
      const open = new Set(
        (q.get("open") ?? "")
          .split(",")
          .filter((x) => /^\d{1,12}$/.test(x))
          .slice(0, 10)
          .map(Number),
      );
      const t = now();
      try {
        const [messages, chief] = await Promise.all([
          d.messages(threadId),
          d.chief().catch(() => ({ session: null, state: null, why: "The chief's terminal couldn't be read." })),
        ]);
        if (threadId !== null && !messages.length && !(await d.threadExists(threadId))) return fail(404, `There's no thread T-${threadId}.`);
        const base = { now: t.toISOString(), stream: threadId ?? ("main" as const) };
        const unknown = (why: string | null): WorkData => ({ ...base, known: false, why, cursor: null, reset: true, blocks: kept(messages, open) });
        if (!chief.session) return json(200, unknown(chief.why ?? "The chief's Claude session wasn't found."));
        // (nothing told in the stream lately: nothing to read)
        if (!messages.length) return json(200, { ...base, known: true, why: null, cursor: null, reset: true, blocks: [] } satisfies WorkData);
        const r = await d.read(chief.session).catch(() => null);
        if (!r) return json(200, unknown("The chief's transcript isn't where Claude Code keeps it."));
        const p = r.parse;
        const since = cursorRev(q.get("since"), p.epoch, p.rev);
        const blocks: WorkData["blocks"] = [];
        for (const b of workBlocks(p, messages, t, chief.state)) {
          const had = d.kept?.get(b.id);
          if (had) {
            blocks.push(open.has(b.id) ? { ...had.block, lines: had.lines, full: true } : had.block);
            continue;
          }
          // (nothing read of its work: no block, its pill as before)
          if (b.state === "done" && !b.steps) continue;
          const steps = stepsIn(p, b.from, b.to);
          if (b.state === "done" && (!steps.some((s) => s.state === "run") || t.getTime() - Date.parse(b.endedAt ?? "") > KEEP_AFTER_MS))
            d.kept?.set(b.id, { block: b, lines: linesOf(steps, null) });
          if (atWork(b)) blocks.push({ ...b, lines: linesOf(steps, since) });
          else if (open.has(b.id)) blocks.push({ ...b, lines: linesOf(steps, null), full: true });
          else blocks.push(b);
        }
        const body: WorkData = { ...base, known: true, why: null, cursor: `${p.epoch}.${p.rev}`, reset: since === null, blocks };
        return json(200, body);
      } catch (e) {
        if (e instanceof ChiefNotReady) return fail(503, e.message);
        throw e;
      }
    },
  };

  /** Without the chief's transcript: the blocks kept of these messages (their replies posted), and nothing else. */
  function kept(messages: readonly WorkMessage[], open: ReadonlySet<number>): WorkData["blocks"] {
    const out: WorkData["blocks"] = [];
    for (const m of [...messages].sort((a, b) => a.id - b.id)) {
      const had = d.kept?.get(m.id);
      if (had) out.push(open.has(m.id) ? { ...had.block, lines: had.lines, full: true } : had.block);
    }
    return out;
  }
}

export type AtWorkApi = ReturnType<typeof atWorkApi>;
