// Durations and sizes, as people read them.

/** "8s", "4m", "1h 36m", "3d": the two largest units at most, the smallest dropped past an hour. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

/** "0:42", "12:05", "1:02:09": a running clock, for what is happening now. */
export function stopwatch(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** "just now", "4m ago", "2h ago". */
export function ago(ms: number): string {
  return ms < 45_000 ? "just now" : `${duration(ms)} ago`;
}

// (wall-clock times and days are tz.ts's: in the viewer's zone, not this process's)

/** "17.4 GB", one decimal under 100. */
export function gb(bytes: number): string {
  const g = bytes / 1024 ** 3;
  return `${g < 100 ? g.toFixed(1) : Math.round(g)} GB`;
}

/** "118k", "1.2M": a token count. */
export function tokens(n: number): string {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}
