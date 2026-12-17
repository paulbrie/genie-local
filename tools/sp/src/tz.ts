// Wall-clock times in the zone of the person looking, not the server's (which is UTC here): the header's clock and the
// times at the head of log lines. Durations ("up 3d", "lease 2h left") and what's stored stay as they are. Pure: Intl
// with an IANA zone, so daylight saving falls where it should.
//
// Where the zone comes from, the first that names a valid zone: --tz, then SP_TZ; the browser, in an admin terminal
// (its tmux session's @spiridus-tz, set by the admin's pty bridge); what an SSH client sent (TZ, else LC_TZ); else the
// server's own, which isn't known to be the viewer's, so the clock says which it is.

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

export type ZoneSource = "--tz" | "SP_TZ" | "browser" | "TZ" | "LC_TZ" | "server";
/** The zone times are shown in, where it came from, and whether it's known to be the viewer's. */
export type Zone = { name: string; source: ZoneSource; viewer: boolean };

/** The first valid zone of what sp was told, in order; else the server's (`server`, itself checked, else UTC). */
export function pickZone(c: { flag?: string | null; spTz?: string | null; browser?: string | null; tz?: string | null; lcTz?: string | null; server?: string | null }): Zone {
  const order: [ZoneSource, string | null | undefined][] = [
    ["--tz", c.flag],
    ["SP_TZ", c.spTz],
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
function formatter(zone: string, kind: "parts" | "short"): Intl.DateTimeFormat {
  const key = `${kind}|${zone}`;
  let f = formats.get(key);
  if (!f) {
    f =
      kind === "parts"
        ? new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
        : new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" });
    formats.set(key, f);
  }
  return f;
}

/** The wall clock at `ms` in `zone`, field by field. */
export function wall(ms: number, zone: string): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const p: Record<string, number> = {};
  for (const part of formatter(zone, "parts").formatToParts(ms)) if (part.type !== "literal") p[part.type] = Number(part.value);
  return { y: p.year, mo: p.month, d: p.day, h: p.hour, mi: p.minute, s: p.second };
}

/** How far `zone` is ahead of UTC at `ms`, in minutes. */
export function offsetMinutes(ms: number, zone: string): number {
  const w = wall(ms, zone);
  const asUtc = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60_000);
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** "19:20:05" (or "19:20") at `ms` in `zone`, 24-hour. */
export function clock(ms: number, zone: string, seconds = true): string {
  const w = wall(ms, zone);
  return `${pad(w.h)}:${pad(w.mi)}${seconds ? `:${pad(w.s)}` : ""}`;
}

/** The zone's short name at `ms`: "UTC", "EST", "GMT+2", "GMT+5:30". */
export function shortZone(ms: number, zone: string): string {
  return formatter(zone, "short").formatToParts(ms).find((p) => p.type === "timeZoneName")?.value ?? zone;
}

/** "+02:00", "-05:00", "+05:30". */
const offsetText = (min: number) => `${min < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(min) / 60))}:${pad(Math.abs(min) % 60)}`;

// An ISO 8601 time with its offset (journalctl -o short-iso, docker --timestamps, the deploy log): an instant anywhere
// in a line. A time as nginx writes it ("2026/12/17 18:43:33"), at the start of a line: the server's wall clock.
const ISO = /\b(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})(?!\d)/g;
const NGINX = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})(?!\d)/;

/** The instant of a wall-clock time in `zone` (the hour that daylight saving skips is read as the one after). */
export function instant(y: number, mo: number, d: number, h: number, mi: number, s: number, zone: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const first = guess - offsetMinutes(guess, zone) * 60_000;
  return guess - offsetMinutes(first, zone) * 60_000;
}

/**
 * A log line with its times in `zone`: ISO times with an offset anywhere in it (same shape, the new offset), and an
 * nginx-style time at its start, read in `server`'s zone (same shape). Anything else is left as it is.
 */
export function localizeLine(line: string, zone: string, server: string): string {
  if (zone === server) return line;
  return line.replace(ISO, (all, y, mo, d, h, mi, s, frac: string | undefined, off: string) => {
    const sign = off === "Z" ? 0 : off[0] === "-" ? -1 : 1;
    const digits = off.replace(/[^\d]/g, "");
    const offMin = off === "Z" ? 0 : sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4)));
    const ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)) - offMin * 60_000;
    if (!Number.isFinite(ms)) return all;
    const w = wall(ms, zone);
    return `${w.y}-${pad(w.mo)}-${pad(w.d)}T${pad(w.h)}:${pad(w.mi)}:${pad(w.s)}${frac ?? ""}${offsetText(offsetMinutes(ms, zone))}`;
  }).replace(NGINX, (all, y, mo, d, h, mi, s) => {
    const ms = instant(Number(y), Number(mo), Number(d), Number(h), Number(mi), Number(s), server);
    if (!Number.isFinite(ms)) return all;
    const w = wall(ms, zone);
    return `${w.y}/${pad(w.mo)}/${pad(w.d)} ${pad(w.h)}:${pad(w.mi)}:${pad(w.s)}`;
  });
}
