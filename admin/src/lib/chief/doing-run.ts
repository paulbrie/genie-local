// The working threads' lines, kept current in the background and read for the page (doing-core.ts says what and
// when, doing-muse.ts asks Muse, doing-store.ts keeps the rows). Injected deps, so doing-run.test.ts runs it on a store
// in memory with a stand-in Muse and a fake clock. Wired in index.ts: the refresher's tick every 30 s (`startChiefDoing`:
// the live admin, or CHIEF_DOING_ON_DEV=1) and the chat's read (`views`, read only: never a call, never a process).

import { checkAnswer, doingHash, doingMaterial, doingPrompt, DOING, museMaySee, pickDoing, planCalls, staffFor, type Candidate, type DoingMaterial, type DoingOutcome, type DoingView, type May, type MuseAccess, type Plan } from "./doing-core";
import { doingJob, type MuseAnswer } from "./doing-muse";
import type { StoredDoing } from "./doing-store";
import type { TeamSource, ThreadWorkerIn } from "./team-core";

/** A thread in the rail's Working group (working, not closed, no decision waiting), as the material needs it. */
export type DoingThread = { id: number; title: string; summary: string | null; project: string | null };

export type DoingRunStore = {
  working(): Promise<DoingThread[]>;
  rows(threadIds: readonly number[]): Promise<Map<number, StoredDoing>>;
  noteSeen(threadId: number, hash: string): Promise<void>;
  /** the threads' staff reports, live or changed in the last hour (the team's) */
  staff(): Promise<ThreadWorkerIn[]>;
  chiefLatest(threadId: number): Promise<string[]>;
  claim(threadId: number, hash: string): Promise<boolean>;
  reserve(daily: number): Promise<number | null>;
  today(): Promise<number>;
  record(threadId: number, r: { outcome: Exclude<DoingOutcome, "asking">; why?: string | null; line?: string | null; tokensIn?: number | null; tokensOut?: number | null }): Promise<void>;
};

export type DoingRunDeps = {
  store: DoingRunStore;
  /** the chief's agents (index.ts chiefTeam, kept 10 s), for their own current lines */
  team(): Promise<TeamSource>;
  /** `muse config projects --json` (doing-muse.ts readMuseAccess) */
  access(): Promise<MuseAccess>;
  ask(prompt: string, job: string): Promise<MuseAnswer>;
  /** text the admin's own secrets rule stops (SECRET_PATTERNS): never sent, never kept as a line */
  secret(text: string): boolean;
  /** CHIEF_DOING (doing-muse.ts doingOn): off, nothing is ever asked */
  on: boolean;
  /** CHIEF_DOING_DAILY */
  daily: number;
  now?: () => number;
  log?: (line: string) => void;
};

export type TickResult = { asked: number[]; plan: Plan | null; why: string | null };

/** How often the allowed projects are read again (a process, in the tick, never in a request). */
const ACCESS_MS = 5 * 60_000;

export class DoingRefresher {
  private viewedAt: number | null = null;
  private recent: number[] = [];
  private running: Promise<TickResult> | null = null;
  private accessAt = 0;
  private accessValue: MuseAccess | undefined = undefined;

  constructor(private readonly d: DoingRunDeps) {}

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  /** An admin read the page: Muse may be asked for the next 10 minutes. True when that starts a spell (ask soon). */
  viewed(): boolean {
    const t = this.now();
    const fresh = !this.viewedAt || t - this.viewedAt > DOING.viewedMs;
    this.viewedAt = t;
    return fresh;
  }

  private async access(): Promise<MuseAccess> {
    const t = this.now();
    if (this.accessValue !== undefined && t - this.accessAt < ACCESS_MS) return this.accessValue;
    this.accessValue = await this.d.access().catch(() => null);
    this.accessAt = t;
    return this.accessValue;
  }

  /** One pass: what is due is asked, one call after another. Never two at once in a process. */
  tick(): Promise<TickResult> {
    this.running ??= this.tickNow().finally(() => (this.running = null));
    return this.running;
  }

  private async tickNow(): Promise<TickResult> {
    const { store } = this.d;
    const now = this.now();
    if (!this.d.on) return { asked: [], plan: null, why: "off" };
    if (!this.viewedAt || now - this.viewedAt > DOING.viewedMs) return { asked: [], plan: null, why: "no admin has the page open" };
    const threads = await store.working();
    if (!threads.length) return { asked: [], plan: null, why: "no thread is working" };
    const access = await this.access();
    const [rows, workers, source, today] = await Promise.all([store.rows(threads.map((t) => t.id)), store.staff(), this.d.team().catch(() => null), store.today()]);
    const materials = new Map<number, { m: DoingMaterial; hash: string }>();
    const candidates: Candidate[] = [];
    for (const t of threads) {
      const may = museMaySee(t.project, access);
      // (a thread Muse may not see: its material isn't even built)
      if (!may.ok) {
        candidates.push({ threadId: t.id, hash: "", may });
        continue;
      }
      const m = doingMaterial({ title: t.title, summary: t.summary, staff: staffFor(t.id, workers, source, now), chief: await store.chiefLatest(t.id) });
      const hash = doingHash(m);
      materials.set(t.id, { m, hash });
      candidates.push({ threadId: t.id, hash, may });
      if (rows.has(t.id)) await store.noteSeen(t.id, hash);
    }
    const plan = planCalls({ candidates, rows, now, viewedAt: this.viewedAt, recent: this.recent, today, daily: this.d.daily });
    const asked: number[] = [];
    for (const id of plan.ask) {
      const { m, hash } = materials.get(id)!;
      if (!(await store.claim(id, hash))) continue;
      const prompt = doingPrompt(m);
      if (this.d.secret(prompt)) {
        await store.record(id, { outcome: "refused", why: "the thread's text holds what looks like a secret: nothing was sent" });
        continue;
      }
      if ((await store.reserve(this.d.daily)) === null) {
        await store.record(id, { outcome: "budget", why: "today's cap of calls is reached" });
        break;
      }
      const at = this.now();
      this.recent = [...this.recent.filter((x) => at - x < 60_000), at];
      const a = await this.d.ask(prompt, doingJob(at));
      asked.push(id);
      const tokens = { tokensIn: a.tokensIn, tokensOut: a.tokensOut };
      if (!a.ok) {
        this.d.log?.(`[chief] T-${id}'s line: ${a.outcome}, ${a.why}`);
        await store.record(id, { outcome: a.outcome, why: a.why, ...tokens });
        continue;
      }
      const c = checkAnswer(a.text, m.lang);
      if (!c.ok || this.d.secret(c.line)) {
        const why = c.ok ? "a secret's shape" : c.why;
        this.d.log?.(`[chief] T-${id}'s line: Muse's answer thrown away (${why})`);
        await store.record(id, { outcome: "invalid", why, ...tokens });
        continue;
      }
      await store.record(id, { outcome: "ok", line: c.line, ...tokens });
    }
    return { asked, plan, why: null };
  }

  /**
   * The page's lines for its working threads: read only (the rows, the staff reports, the team as kept; the allowed
   * projects as the last tick read them), never a call. Before migration 0056, or the rows unreadable: the fallback.
   */
  async views(threads: readonly { id: number; view: string; project: string | null }[]): Promise<Map<number, DoingView>> {
    const working = threads.filter((t) => t.view === "working");
    const out = new Map<number, DoingView>();
    if (!working.length) return out;
    const now = this.now();
    const [rows, workers, source] = await Promise.all([
      this.d.store.rows(working.map((t) => t.id)).catch(() => new Map<number, StoredDoing>()),
      this.d.store.staff().catch(() => [] as ThreadWorkerIn[]),
      this.d.team().catch(() => null),
    ]);
    const access = this.d.on ? this.accessValue : null;
    for (const t of working) {
      const row = rows.get(t.id) ?? null;
      // (the allowed projects not read yet in this process: the row says why, or "not written yet")
      const may: May = access === undefined ? { ok: true } : museMaySee(t.project, access);
      const v = pickDoing({ row, hash: row ? (row.seenHash ?? row.hash) : null, staff: staffFor(t.id, workers, source, now), may, now });
      if (v) out.set(t.id, v);
    }
    return out;
  }
}
