// GET /api/chief/staff-terminal?thread=<n>[&staff=<key>][&since=<cursor>]: the project panel's staff terminal
// (staff-terminal.tsx): a thread's staff (the team's members joined to it: staff-term-core.ts threadStaff) and, for the
// one asked for (else the first), the steps its agent took lately, read from its transcript's tail (agent-term.ts),
// masked (agent-term-core.ts), only those new or changed since the page's cursor. Only an agent joined to one of this
// thread's staff lines is ever read: the one asked for is looked up among them, never taken from the address. Anyone
// signed in reads it, as the page and the Agents overlay; it changes nothing. Injected deps, tested in
// staff-term-api.test.ts; wired in index.ts.

import { NextResponse } from "next/server";

import type { TermDelta } from "../agent-term-core";

import type { Viewer } from "./api";
import { threadStaff, type StaffTerm, type StaffTermData } from "./staff-term-core";
import { ChiefNotReady } from "./store";
import type { TeamSource, ThreadWorkerIn } from "./team-core";

export type StaffTermDeps = {
  who(req: Request): Promise<Viewer | null>;
  /** whether the thread is there (asked only when it has no staff) */
  threadExists(id: number): Promise<boolean>;
  /** the threads' staff live or ended lately (chat-store teamWorkers) */
  workers(): Promise<ThreadWorkerIn[]>;
  /** the chief's agents (index.ts chiefTeam, kept 10 s) */
  team(): Promise<TeamSource>;
  /** an agent's steps since a cursor; null when its transcript isn't there */
  term(session: string, agent: string, cursor: string | null): Promise<{ partial: boolean; delta: TermDelta } | null>;
  now?: () => Date;
};

const NO_STORE = { "cache-control": "no-store" };
const json = (status: number, body: unknown) => NextResponse.json(body, { status, headers: NO_STORE });
const fail = (status: number, message: string) => json(status, { error: message });

const CURSOR_RE = /^[0-9a-z]{1,40}\.\d{1,12}$/;

export function staffTermApi(d: StaffTermDeps) {
  const now = () => d.now?.() ?? new Date();
  return {
    async get(req: Request): Promise<NextResponse> {
      const me = await d.who(req);
      if (!me) return fail(401, "Sign in first.");
      const q = new URL(req.url).searchParams;
      const raw = q.get("thread") ?? "";
      if (!/^\d{1,9}$/.test(raw) || Number(raw) < 1) return fail(400, "?thread=<a thread's number>");
      const id = Number(raw);
      const asked = (q.get("staff") ?? "").slice(0, 300) || null;
      const since = q.get("since");
      const cursor = since && CURSOR_RE.test(since) ? since : null;
      const t = now();
      try {
        const [source, workers] = await Promise.all([
          d.team().catch((): TeamSource => ({ known: false, why: "The chief's agents couldn't be read." })),
          d.workers().catch((e) => {
            if (e instanceof ChiefNotReady) return [];
            throw e;
          }),
        ]);
        const staff = threadStaff(source, workers, id, t);
        if (!staff.length && !(await d.threadExists(id))) return fail(404, `There's no thread T-${id}.`);
        const pick = staff.find((e) => e.key === asked) ?? staff[0] ?? null;
        let term: StaffTerm | null = null;
        if (pick?.agentId && source.known && source.session) {
          const r = await d.term(source.session, pick.agentId, cursor);
          term = r ? { key: pick.key, agent: pick.agentId, state: "ok", ...r } : { key: pick.key, agent: pick.agentId, state: "missing" };
        }
        const body: StaffTermData = { now: t.toISOString(), thread: id, known: source.known, why: source.known ? null : source.why, staff, picked: pick?.key ?? null, term };
        return json(200, body);
      } catch (e) {
        if (e instanceof ChiefNotReady) return fail(503, e.message);
        throw e;
      }
    },
  };
}

export type StaffTermApi = ReturnType<typeof staffTermApi>;
