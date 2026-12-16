/**
 * The box's Claude login, as the top bar shows it (claude-login.ts runs the CLI, claude-login-badge.tsx draws this).
 * Pure: `claude auth status` JSON and text in, a state out. Only what the bar needs is kept: whether it is signed in,
 * the method and the dates. The email, organisation and plan the command also prints are dropped here and never leave
 * the server.
 *
 * About the dates. `loginExpiresAt` is one instant. The CLI's own run-time warning and its `--text` output speak of a
 * range ("this sign-in ends between 2026-12-20 and 2026-12-23"; "Renewing it does not move those dates"): the JSON date
 * is the end of that range (the later date), and the earlier is shown only in the text form. The CLI doesn't say what
 * makes the range, so nothing here assumes a fixed gap: the countdown is to the date given, the warning starts a week
 * out, and when the text names an earlier day, "urgent" counts from that day.
 */

export const DAY_MS = 86_400_000;
/** From this far out (at most) the bar is amber, and asks for the login to be renewed. */
export const SOON_DAYS = 7;
/** From this far out (at most) it is red. */
export const URGENT_DAYS = 2;

export type LoginReason = "command-failed" | "no-date" | "api-key" | "bad-date";

/** What one check of the CLI found. */
export type LoginReading =
  | { kind: "dated"; expiresAt: string; earliestAt: string | null; method: string | null }
  | { kind: "signed-out" }
  | { kind: "unknown"; reason: LoginReason };

export type LoginState = "fine" | "soon" | "urgent" | "expired" | "signed-out" | "unknown";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The earlier day of "Sign-in ends: between 2026-12-20 and 2026-12-23 (...)" in the text form, as an instant (that day's start, UTC), or null. */
export function parseEarliest(text: string | null | undefined, expiresAt: string): string | null {
  if (!text) return null;
  const m = /ends:\s*between\s+(\d{4}-\d{2}-\d{2})\s+and\s+(\d{4}-\d{2}-\d{2})/i.exec(text);
  if (!m || !DATE.test(m[1])) return null;
  const t = Date.parse(`${m[1]}T00:00:00Z`);
  const end = Date.parse(expiresAt);
  // (an earlier day only counts when it really is earlier than the date given)
  return Number.isFinite(t) && Number.isFinite(end) && t < end ? new Date(t).toISOString() : null;
}

/** `claude auth status`'s JSON (and, when it was asked for, its text form) as a reading. `json` is the raw stdout. */
export function readStatus(json: string | null | undefined, text?: string | null): LoginReading {
  let d: unknown;
  try {
    d = JSON.parse(json ?? "");
  } catch {
    return { kind: "unknown", reason: "command-failed" };
  }
  if (!d || typeof d !== "object" || Array.isArray(d)) return { kind: "unknown", reason: "command-failed" };
  const o = d as Record<string, unknown>;
  if (o.loggedIn === false) return { kind: "signed-out" };
  if (o.loggedIn !== true) return { kind: "unknown", reason: "command-failed" };
  const method = typeof o.authMethod === "string" && /^[\w.-]{1,40}$/.test(o.authMethod) ? o.authMethod : null;
  const raw = o.loginExpiresAt;
  if (raw == null || raw === "") {
    // (an API key, or a token for unattended jobs: nothing to expire here that the CLI can name)
    return { kind: "unknown", reason: method && /key|token|console/i.test(method) ? "api-key" : "no-date" };
  }
  if (typeof raw !== "string" || !Number.isFinite(Date.parse(raw))) return { kind: "unknown", reason: "bad-date" };
  const expiresAt = new Date(raw).toISOString();
  return { kind: "dated", expiresAt, earliestAt: parseEarliest(text, expiresAt), method };
}

/** The state at `now` (ms). Time moves it, so the browser asks again between two checks of the CLI. */
export function loginState(r: LoginReading, now: number): LoginState {
  if (r.kind === "signed-out") return "signed-out";
  if (r.kind === "unknown") return "unknown";
  const end = Date.parse(r.expiresAt);
  if (end <= now) return "expired";
  const first = r.earliestAt ? Date.parse(r.earliestAt) : end;
  if (end - now <= URGENT_DAYS * DAY_MS || first - now <= URGENT_DAYS * DAY_MS) return "urgent";
  if (end - now <= SOON_DAYS * DAY_MS) return "soon";
  return "fine";
}

/** How long to trust a check, by what it found: a long way off is looked at rarely, near or past or unclear more often. */
export function recheckMs(r: LoginReading, now: number): number {
  const MIN = 60_000;
  const s = loginState(r, now);
  if (s === "fine") return 30 * MIN;
  if (s === "soon") return 10 * MIN;
  if (s === "unknown") return r.kind === "unknown" && r.reason === "command-failed" ? 2 * MIN : 30 * MIN;
  return 5 * MIN;
}

/** "7 d", "20 h", "40 min", "now": the time left, short. A day count from two days out, hours under it. */
export function compactLeft(ms: number): string {
  if (ms <= 0) return "now";
  if (ms >= 2 * DAY_MS) return `${Math.floor(ms / DAY_MS)} d`;
  if (ms >= 3_600_000) return `${Math.floor(ms / 3_600_000)} h`;
  return `${Math.max(1, Math.floor(ms / 60_000))} min`;
}

/** What the bar says: `text` is its compact form, `long` is the sentence for a screen reader and the tooltip. */
export function loginLabel(r: LoginReading, now: number): { state: LoginState; text: string; long: string } {
  const state = loginState(r, now);
  if (state === "signed-out") return { state, text: "signed out", long: "Claude is signed out on this box" };
  if (state === "unknown") return { state, text: "unknown", long: "Claude login: expiry unknown" };
  const end = r.kind === "dated" ? Date.parse(r.expiresAt) : 0;
  if (state === "expired") return { state, text: "expired", long: "Claude login has expired" };
  const left = compactLeft(end - now);
  return { state, text: left, long: `Claude login ends in ${left}` };
}
