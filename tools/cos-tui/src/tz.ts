// Wall-clock times in the zone of the person looking, not the server's (UTC here): the clock at the top, each message's
// time, the day's name between days. Durations ("4m ago", "working 0:42") don't depend on it. Pure but for
// `createZoneKeeper`, which asks tmux. The rules and their order are sp's (tools/sp/src/tz.ts, copied in part so this
// app runs on its own; keep them in step):
//
// the first that names a zone Intl knows: --tz, then COS_TUI_TZ; the browser's, in an admin terminal (its tmux
// session's @spiridus-tz, set by the admin's pty bridge from the browser and read again every 15 s, so the last browser
// to attach wins); what an SSH client sent (TZ, else LC_TZ); else the server's own, which isn't known to be the
// viewer's, so the clock says which it is ("21:06 UTC").

import { execFile } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";

/** The tmux user option on a session that holds the zone of the browser last attached to it (admin's server/pty.mjs). */
export const TZ_OPTION = "@spiridus-tz";

/** The IANA name, as given, if Intl knows it; null for anything else (an offset, a POSIX rule, a path, unknown). */
export function validZone(name: string | null | undefined): string | null {
  let z = (name ?? "").trim();
  // TZ=":Europe/Paris" is POSIX for the file of that name
  if (z.startsWith(":")) z = z.slice(1);
  if (!z || z.length > 64 || !/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(z)) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: z });
    return z;
  } catch {
    return null;
  }
}

export type ZoneSource = "--tz" | "COS_TUI_TZ" | "browser" | "TZ" | "LC_TZ" | "server";
/** The zone times are shown in, where it came from, and whether it's known to be the viewer's. */
export type Zone = { name: string; source: ZoneSource; viewer: boolean };

/** The first valid zone of what this was told, in order; else the server's (`server`, itself checked, else UTC). */
export function pickZone(c: { flag?: string | null; env?: string | null; browser?: string | null; tz?: string | null; lcTz?: string | null; server?: string | null }): Zone {
  const order: [ZoneSource, string | null | undefined][] = [
    ["--tz", c.flag],
    ["COS_TUI_TZ", c.env],
    ["browser", c.browser],
    ["TZ", c.tz],
    ["LC_TZ", c.lcTz],
  ];
  for (const [source, value] of order) {
    const name = validZone(value);
    if (name) return { name, source, viewer: true };
  }
  return { name: validZone(c.server) ?? "UTC", source: "server", viewer: false };
}

const formats = new Map<string, Intl.DateTimeFormat>();
/** A formatter kept per zone and kind: making one costs far more than using it. */
function formatter(zone: string, kind: "parts" | "short" | "long"): Intl.DateTimeFormat {
  const key = `${kind}|${zone}`;
  let f = formats.get(key);
  if (!f) {
    f =
      kind === "parts"
        ? new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
        : kind === "long"
          ? new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "long", day: "numeric", month: "long" })
          : new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" });
    formats.set(key, f);
  }
  return f;
}

/** The wall clock at `ms` in `zone`, field by field. */
export function wall(ms: number, zone: string): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const p: Record<string, number> = {};
  for (const part of formatter(zone, "parts").formatToParts(ms)) if (part.type !== "literal") p[part.type] = Number(part.value);
  return { y: p.year, mo: p.month, d: p.day, h: p.hour === 24 ? 0 : p.hour, mi: p.minute, s: p.second };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "19:20" at `ms` in `zone`, 24-hour. */
export function clock(ms: number, zone: string): string {
  const local = ms + offsetMs(ms, zone);
  const m = Math.floor(local / 60_000);
  return `${pad(Math.floor((((m % 1440) + 1440) % 1440) / 60))}:${pad(((m % 60) + 60) % 60)}`;
}

/** The zone's short name at `ms`: "UTC", "EST", "GMT+2", "GMT+5:30". */
export function shortZone(ms: number, zone: string): string {
  return formatter(zone, "short").formatToParts(ms).find((p) => p.type === "timeZoneName")?.value ?? zone;
}

const offsets = new Map<string, number>();
/**
 * The zone's offset from UTC at `ms`, in ms. Kept per quarter hour (every zone's changes fall on one), so a screen of
 * times costs a lookup each, not a formatting.
 */
export function offsetMs(ms: number, zone: string): number {
  const key = `${zone}|${Math.floor(ms / 900_000)}`;
  let o = offsets.get(key);
  if (o === undefined) {
    const w = wall(ms, zone);
    o = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - Math.floor(ms / 1000) * 1000;
    if (offsets.size > 4096) offsets.clear();
    offsets.set(key, o);
  }
  return o;
}

/** The calendar day of `ms` in `zone`, as a number that grows by one a day. */
export function dayNumber(ms: number, zone: string): number {
  return Math.floor((ms + offsetMs(ms, zone)) / 86_400_000);
}

export const sameDay = (a: number, b: number, zone: string) => dayNumber(a, zone) === dayNumber(b, zone);

/** "Today", "Yesterday", or "Tuesday 16 December": the day of `ms` as seen at `now`, in `zone`. */
export function dayLabel(ms: number, now: number, zone: string): string {
  const d = dayNumber(now, zone) - dayNumber(ms, zone);
  if (d === 0) return "Today";
  if (d === 1) return "Yesterday";
  return formatter(zone, "long").format(ms).replace(",", "");
}

/** The server's own zone: /etc/timezone, else the zone /etc/localtime links to, else what Node was started in. */
export function serverZone(): string {
  try {
    const named = readFileSync("/etc/timezone", "utf8").trim();
    if (validZone(named)) return named;
  } catch {
    // none
  }
  try {
    const linked = /zoneinfo\/(.+)$/.exec(readlinkSync("/etc/localtime"))?.[1];
    if (validZone(linked)) return linked!;
  } catch {
    // not a link
  }
  // (with TZ set, Node's own zone is that one, not the server's)
  return process.env.TZ ? "UTC" : Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** The browser's zone, from this pane's tmux session (set by the admin), or null outside tmux or when it's unset. */
export function browserZone(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  if (!env.TMUX || !env.TMUX_PANE) return Promise.resolve(null);
  return new Promise((resolve) => {
    // (tmux finds its server from $TMUX: the one this pane is in)
    execFile("tmux", ["display-message", "-p", "-t", env.TMUX_PANE!, `#{${TZ_OPTION}}`], { timeout: 2000, env }, (err, out) => resolve(err ? null : String(out).trim() || null));
  });
}

/**
 * Keeps the zone times are shown in: told (--tz, COS_TUI_TZ) or sent (TZ, LC_TZ) once, the browser's read again at
 * most every `everyMs`, so another browser attaching, or the zone set after this started, is followed.
 */
export function createZoneKeeper(flag: string | null, env: NodeJS.ProcessEnv = process.env, everyMs = 15_000, read = browserZone) {
  const server = serverZone();
  const told = { flag, env: env.COS_TUI_TZ, tz: env.TZ, lcTz: env.LC_TZ, server };
  let zone = pickZone(told);
  let at = Number.NEGATIVE_INFINITY;
  let reading = false;
  return {
    get: () => zone,
    server,
    /** Reads the browser's zone again if it's time; true when the zone changed. */
    async refresh(now = Date.now()): Promise<boolean> {
      if (reading || now - at < everyMs) return false;
      at = now;
      reading = true;
      try {
        const next = pickZone({ ...told, browser: await read(env) });
        const changed = next.name !== zone.name || next.viewer !== zone.viewer;
        zone = next;
        return changed;
      } finally {
        reading = false;
      }
    },
  };
}
