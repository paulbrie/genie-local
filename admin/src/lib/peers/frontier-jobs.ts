// The frontier bridge's async battles (frontier.test.ts): in the memory of the one admin process that made them, kept
// on globalThis by ./index.ts (each route is a bundle of its own). A job is running until the worker's answer, or our
// failure, is in; its outcome is the final object's JSON text, kept 30 minutes. A restart loses them all: the ids say
// which process made them (frontier-core.ts), so a job of an earlier one reads "lost", never a 404 the client could
// take for its own mistake. Memory: at most 64 jobs a key not collected yet (running, or finished and never read),
// 4 MiB each at most; outcomes already read stay for a repeated GET, the oldest dropped past 64 MiB in all (the job
// itself stays known, its outcome "expired", so its idempotency key holds for the whole 30 minutes).
// An idempotency key (the Idempotency-Key header) names a job per peer key and server: the same one again finds that
// job for as long as it is known, never a second battle; with another body (its SHA-256 differs) it's a mismatch.

import { randomBytes } from "node:crypto";

import { FRONTIER_WAIT, jobOrigin, newJobId } from "./frontier-core";

type Job = {
  id: string;
  keyId: number;
  server: string;
  since: number;
  finishedAt: number | null;
  /** the final object's JSON text; null while running, or once dropped for room (`dropped`) */
  outcome: string | null;
  state: "running" | "done" | "failed";
  dropped: boolean;
  readAt: number | null;
  idem: string | null;
  bodyHash: string | null;
};

/** A key's job as its list shows it: never its outcome. */
export type JobSummary = {
  id: string;
  /** done or failed as the final object says; expired: finished, its outcome dropped for room before its 30 minutes */
  state: "running" | "done" | "failed" | "expired";
  since: Date;
  finishedAt: Date | null;
  /** seconds since it started, while it runs */
  elapsed: number | null;
  idempotencyKey: string | null;
  read: boolean;
};

/** What a POST with an idempotency key finds: nothing yet, the same job, or the key used for another body. */
export type IdemMatch = { kind: "none" } | { kind: "same"; job: JobSummary } | { kind: "mismatch"; job: JobSummary };

export type JobView =
  | { kind: "unknown" }
  | { kind: "running"; since: Date; elapsed: number }
  | { kind: "finished"; outcome: string }
  | { kind: "lost" }
  | { kind: "expired" };

export type JobsOptions = {
  /** the HMAC's secret: the same across restarts, so an earlier process's job reads "lost" */
  secret: Buffer;
  now?: () => number;
  /** this process's mark in its ids (tests: two "processes" on one secret) */
  boot?: Buffer;
  perKey?: number;
  keepMs?: number;
  readKeptBytes?: number;
};

export class FrontierJobs {
  readonly boot: Buffer;
  private readonly secret: Buffer;
  private readonly now: () => number;
  private readonly perKey: number;
  private readonly keepMs: number;
  private readonly readKeptBytes: number;
  private readonly jobs = new Map<string, Job>();

  constructor(o: JobsOptions) {
    this.secret = o.secret;
    this.boot = o.boot ?? randomBytes(8);
    this.now = o.now ?? Date.now;
    this.perKey = o.perKey ?? FRONTIER_WAIT.jobsPerKey;
    this.keepMs = o.keepMs ?? FRONTIER_WAIT.keepMs;
    this.readKeptBytes = o.readKeptBytes ?? FRONTIER_WAIT.readKeptBytes;
  }

  /** A key's jobs not collected yet: running, or finished and never read. */
  held(keyId: number): number {
    let n = 0;
    for (const j of this.jobs.values()) if (j.keyId === keyId && j.readAt === null) n++;
    return n;
  }

  /**
   * The job a key's idempotency key names under `server`, if still known: the same body (`bodyHash`, a SHA-256) is the
   * same job, another body a mismatch. Ask it and `create` in the same tick (nothing awaited between), so two requests
   * with one key can't both start a battle.
   */
  byIdempotencyKey(keyId: number, server: string, idem: string, bodyHash: string): IdemMatch {
    this.prune();
    for (const j of this.jobs.values()) {
      if (j.keyId !== keyId || j.server !== server || j.idem !== idem) continue;
      return { kind: j.bodyHash === bodyHash ? "same" : "mismatch", job: this.summary(j) };
    }
    return { kind: "none" };
  }

  /** A new running job, or null when the key holds its 64 already. */
  create(keyId: number, server: string, idem: { key: string; bodyHash: string } | null = null): { id: string; since: Date } | null {
    this.prune();
    if (this.held(keyId) >= this.perKey) return null;
    const id = newJobId(this.secret, this.boot, keyId, server);
    const since = this.now();
    this.jobs.set(id, {
      id,
      keyId,
      server,
      since,
      finishedAt: null,
      outcome: null,
      state: "running",
      dropped: false,
      readAt: null,
      idem: idem?.key ?? null,
      bodyHash: idem?.bodyHash ?? null,
    });
    return { id, since: new Date(since) };
  }

  /** Its outcome is in (the final object's JSON text, as doneText / failedText write it). */
  finish(id: string, outcome: string): void {
    const j = this.jobs.get(id);
    if (!j || j.state !== "running") return;
    j.outcome = outcome;
    j.state = outcome.startsWith('{"state":"failed"') ? "failed" : "done";
    j.finishedAt = this.now();
    this.prune();
  }

  /** A key's jobs under `server`, the newest first: what's kept in this process's memory (a restart forgets them). */
  list(keyId: number, server: string): JobSummary[] {
    this.prune();
    const mine = [...this.jobs.values()].filter((j) => j.keyId === keyId && j.server === server);
    return mine.sort((a, b) => b.since - a.since).map((j) => this.summary(j));
  }

  private summary(j: Job): JobSummary {
    return {
      id: j.id,
      state: j.dropped ? "expired" : j.state,
      since: new Date(j.since),
      finishedAt: j.finishedAt === null ? null : new Date(j.finishedAt),
      elapsed: j.state === "running" ? Math.max(0, Math.round((this.now() - j.since) / 1000)) : null,
      idempotencyKey: j.idem,
      read: j.readAt !== null,
    };
  }

  /** What a key asking for `id` under `server` is told; reading a finished one marks it read (out of the 64). */
  view(id: string, keyId: number, server: string): JobView {
    this.prune();
    const origin = jobOrigin(id, this.secret, keyId, server);
    if (!origin) return { kind: "unknown" };
    if (!origin.boot.equals(this.boot)) return { kind: "lost" };
    const j = this.jobs.get(id);
    if (!j || j.dropped) return { kind: "expired" };
    if (j.outcome === null) return { kind: "running", since: new Date(j.since), elapsed: Math.max(0, Math.round((this.now() - j.since) / 1000)) };
    j.readAt ??= this.now();
    return { kind: "finished", outcome: j.outcome };
  }

  /**
   * Jobs past their 30 minutes go; then, past the budget, the outcomes of the oldest already read (the job stays,
   * "expired", until its 30 minutes: its idempotency key still finds it).
   */
  prune(): void {
    const now = this.now();
    let readBytes = 0;
    const read: Job[] = [];
    for (const j of this.jobs.values()) {
      if (j.finishedAt !== null && now - j.finishedAt >= this.keepMs) {
        this.jobs.delete(j.id);
        continue;
      }
      if (j.readAt !== null && j.outcome !== null) {
        readBytes += j.outcome.length;
        read.push(j);
      }
    }
    if (readBytes <= this.readKeptBytes) return;
    read.sort((a, b) => a.readAt! - b.readAt!);
    for (const j of read) {
      if (readBytes <= this.readKeptBytes) break;
      readBytes -= j.outcome!.length;
      j.outcome = null;
      j.dropped = true;
    }
  }

  /** (tests) how many are in memory */
  get size(): number {
    return this.jobs.size;
  }
}
