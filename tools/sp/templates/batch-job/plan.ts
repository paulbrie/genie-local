// Pure (tested): how many workers, at what priority, and how far along the job is.

/** What the job runs with. */
export type Plan = { workers: number; nice: number; tui: boolean };

/**
 * Half the cores unless told otherwise (`--workers N`, or WORKERS), never more than there is work: the box is
 * shared with other agents and the people using it. Nice 10 unless told (`--nice N`), so it gives way to them. The
 * progress screen only on a terminal and without `--no-tui` (an agent's shell isn't one: it gets log lines).
 */
export function plan(argv: readonly string[], env: Record<string, string | undefined>, cores: number, items: number, tty: boolean): Plan {
  const flag = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const asked = Number(flag("--workers") ?? env.WORKERS);
  const workers = Math.max(1, Math.min(items || 1, Number.isInteger(asked) && asked > 0 ? asked : Math.floor(cores / 2)));
  const niceAsked = Number(flag("--nice") ?? env.NICE);
  const nice = Number.isInteger(niceAsked) ? Math.max(0, Math.min(19, niceAsked)) : 10;
  return { workers, nice, tui: tty && !argv.includes("--no-tui") };
}

/** Where the job is. */
export type Progress = {
  total: number;
  done: number;
  failed: number;
  startedAt: number;
  /** Items finished in each of the last seconds, oldest first. */
  perSecond: number[];
  /** What each worker is on, and since when; null when idle. */
  running: ({ id: string; since: number } | null)[];
  stopping: boolean;
  /** When it ended: the screen then says how it went, and stays. */
  endedAt: number | null;
};

/** Items a second over the last ten seconds (or since the start). */
export function rate(p: Progress, now: number): number {
  const recent = p.perSecond.slice(-10);
  const secs = Math.min(recent.length, Math.max(1, (now - p.startedAt) / 1000));
  return recent.reduce((a, b) => a + b, 0) / Math.max(1, secs);
}

/** Seconds to go at the current rate, or null when it can't be told yet. */
export function eta(p: Progress, now: number): number | null {
  const r = rate(p, now);
  const left = p.total - p.done - p.failed;
  return r > 0 ? left / r : left === 0 ? 0 : null;
}

/** The progress as one line, for logs: "412/1000 (41%) · 23.4/s · ETA 25s · 2 failed". */
export function line(p: Progress, now: number): string {
  const finished = p.done + p.failed;
  const pct = p.total ? Math.floor((100 * finished) / p.total) : 100;
  const e = eta(p, now);
  return [`${finished}/${p.total} (${pct}%)`, `${rate(p, now).toFixed(1)}/s`, e === null ? "ETA –" : `ETA ${span(e)}`, p.failed ? `${p.failed} failed` : ""].filter(Boolean).join(" · ");
}

export function span(secs: number): string {
  const s = Math.round(secs);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}
