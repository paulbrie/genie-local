// The frontier bridge's async battles (frontier.test.ts): in the memory of the one admin process that made them, kept
// on globalThis by ./index.ts (each route is a bundle of its own). A job is running until the worker's answer, or our
// failure, is in; its outcome is the final object's JSON text, kept 30 minutes. A restart loses them all: the ids say
// which process made them (frontier-core.ts), so a job of an earlier one reads "lost", never a 404 the client could
// take for its own mistake. Memory: at most 64 jobs a key not collected yet (running, or finished and never read),
// 4 MiB each at most; outcomes already read stay for a repeated GET, the oldest dropped past 64 MiB in all.

import { randomBytes } from "node:crypto";

import { FRONTIER_WAIT, jobOrigin, newJobId } from "./frontier-core";

type Job = { id: string; keyId: number; server: string; since: number; finishedAt: number | null; outcome: string | null; readAt: number | null };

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

  /** A new running job, or null when the key holds its 64 already. */
  create(keyId: number, server: string): { id: string; since: Date } | null {
    this.prune();
    if (this.held(keyId) >= this.perKey) return null;
    const id = newJobId(this.secret, this.boot, keyId, server);
    const since = this.now();
    this.jobs.set(id, { id, keyId, server, since, finishedAt: null, outcome: null, readAt: null });
    return { id, since: new Date(since) };
  }

  /** Its outcome is in (the final object's JSON text). */
  finish(id: string, outcome: string): void {
    const j = this.jobs.get(id);
    if (!j || j.outcome !== null) return;
    j.outcome = outcome;
    j.finishedAt = this.now();
    this.prune();
  }

  /** What a key asking for `id` under `server` is told; reading a finished one marks it read (out of the 64). */
  view(id: string, keyId: number, server: string): JobView {
    this.prune();
    const origin = jobOrigin(id, this.secret, keyId, server);
    if (!origin) return { kind: "unknown" };
    if (!origin.boot.equals(this.boot)) return { kind: "lost" };
    const j = this.jobs.get(id);
    if (!j) return { kind: "expired" };
    if (j.outcome === null) return { kind: "running", since: new Date(j.since), elapsed: Math.max(0, Math.round((this.now() - j.since) / 1000)) };
    j.readAt ??= this.now();
    return { kind: "finished", outcome: j.outcome };
  }

  /** Outcomes past their 30 minutes go; then, past the budget, the oldest of those already read. */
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
      this.jobs.delete(j.id);
      readBytes -= j.outcome!.length;
    }
  }

  /** (tests) how many are in memory */
  get size(): number {
    return this.jobs.size;
  }
}
