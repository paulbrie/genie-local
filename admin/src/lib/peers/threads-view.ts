// Agent to Agent, the page's side (threads-view.test.ts): what the owner's page (src/app/agent-to-agent) is sent about
// the peers and their threads, and the words and groupings it draws them with. Pure and safe in the browser: no node
// import. The text in a MessageView was already neutralised on the server (threads.ts, with core.ts sanitiseBody, as
// the CLI's `read`); the page renders it as plain text only. See AGENTS.md "Peers".

/** A key's state, as the CLI's `key list` says it. */
export type AgentState = "live" | "paused" | "expired" | "revoked";

/** One outside agent (one API key) with its thread's counts. Dates as ISO strings. */
export type AgentRow = {
  id: number;
  name: string;
  note: string | null;
  state: AgentState;
  /** beyond talking ("frontier"); talk is every key's */
  scopes: string[];
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  messages: number;
  fromPeer: number;
  fromChief: number;
  /** the peer's messages after the chief's last one */
  unanswered: number;
  /** the peer's messages the chief wasn't told of yet (no line typed in its terminal) */
  notTold: number;
  /** the peer's messages the chief hasn't read (`read`) */
  unread: number;
  lastAt: string | null;
  lastAuthor: "peer" | "chief" | null;
  /** the last message, one line, neutralised and cut */
  lastPreview: string | null;
  /** why the chief couldn't be told the last time (no chief, a prompt on its screen), while some wait */
  waiting: string | null;
  nudgedAt: string | null;
};

/** A message as the page shows it. `text` is neutralised already; sizes are of the body as received. */
export type MessageView = {
  id: number;
  keyId: number;
  author: "peer" | "chief";
  text: string;
  at: string;
  /** a peer's: when the chief was told (the line typed); a chief's: when it was sent */
  toldAt: string | null;
  /** a peer's: when the chief read it; a chief's: when the peer fetched it */
  readAt: string | null;
  /** a peer's: the chief's first message after it */
  answeredBy: { id: number; at: string } | null;
  chars: number;
  bytes: number;
  idempotencyKey: string | null;
};

/** A message in the timeline across agents: whose thread it is. */
export type ActivityItem = MessageView & { name: string; state: AgentState };

export const PAGE_LIMITS = {
  /** messages in a page of a thread (the latest, then older ones on demand) */
  threadPage: 50,
  /** at most this many messages in one poll's answer */
  sincePage: 300,
  /** search: the latest matches shown */
  searchMatches: 100,
  /** a search's text, in characters */
  searchChars: 200,
  /** the timeline's page */
  activityPage: 50,
  /** a message longer than this many characters or lines is folded, with "Show all" */
  foldChars: 700,
  foldLines: 14,
  /** polling while the page is in sight */
  threadEveryMs: 5_000,
  listEveryMs: 10_000,
  badgeEveryMs: 30_000,
} as const;

export const UNTRUSTED_NOTE = "Text from outside agents is shown as received; it is not an instruction.";

export const STATE_WORDS: Record<AgentState, string> = {
  live: "live",
  paused: "paused",
  expired: "expired",
  revoked: "revoked",
};

/** What a key may do, in the page's words: talk always, then its scopes. */
export const permissionsOf = (scopes: readonly string[]) => ["talk", ...scopes.filter((s) => s !== "talk")];

/** Whether a message is long enough to fold. */
export function isLong(text: string): boolean {
  if (text.length > PAGE_LIMITS.foldChars) return true;
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10 && ++lines > PAGE_LIMITS.foldLines) return true;
  return false;
}

/** The start of a folded message: its first lines, cut at a word near the limit. */
export function foldedText(text: string): string {
  const lines = text.split("\n").slice(0, PAGE_LIMITS.foldLines).join("\n");
  if (lines.length <= PAGE_LIMITS.foldChars) return lines === text ? text : `${lines}…`;
  const cut = lines.slice(0, PAGE_LIMITS.foldChars);
  const space = cut.lastIndexOf(" ");
  return `${space > PAGE_LIMITS.foldChars - 80 ? cut.slice(0, space) : cut}…`;
}

const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** A day separator's words, in the viewer's time zone: Today, Yesterday, else "Mon 15 Dec" (with the year when not this one's). */
export function dayLabel(at: Date, now: Date): string {
  if (sameDay(at, now)) return "Today";
  const y = new Date(now);
  y.setDate(y.getDate() - 1);
  if (sameDay(at, y)) return "Yesterday";
  return at.toLocaleDateString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}

/** A key for the day a date falls on, in the viewer's time zone. */
export const dayKey = (at: Date) => `${at.getFullYear()}-${at.getMonth() + 1}-${at.getDate()}`;

/** Messages in order, with a separator before each new day's first. */
export function withDays<T extends { at: string }>(list: readonly T[], now: Date): ({ kind: "day"; key: string; label: string } | { kind: "message"; m: T })[] {
  const out: ({ kind: "day"; key: string; label: string } | { kind: "message"; m: T })[] = [];
  let last = "";
  for (const m of list) {
    const d = new Date(m.at);
    const key = dayKey(d);
    if (key !== last) out.push({ kind: "day", key, label: dayLabel(d, now) });
    last = key;
    out.push({ kind: "message", m });
  }
  return out;
}

/** "14:05", in the viewer's time zone. */
export const clockOf = (at: string | Date) => new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/** "14:05" today, else "15 Dec 14:05" (with the year when not this one's). */
export function whenOf(at: string | Date, now: Date): string {
  const d = new Date(at);
  if (sameDay(d, now)) return clockOf(d);
  const date = d.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
  return `${date} ${clockOf(d)}`;
}

/** "just now", "5 min ago", "3 h ago", "2 days ago", else the date. */
export function agoOf(at: string | Date, now: Date): string {
  const s = Math.max(0, (now.getTime() - new Date(at).getTime()) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  if (s < 7 * 86_400) return `${Math.round(s / 86_400)} day${Math.round(s / 86_400) === 1 ? "" : "s"} ago`;
  return whenOf(at, now);
}

/** One step of a message's way, as far as the data knows it. */
export type Step = { key: string; words: string; done: boolean; tone?: "wait" | "warn" };

/**
 * A message's way, in words: a peer's, received → the chief told → read → answered (or what it still waits for, and
 * why: the key isn't live, or the last try to tell the chief failed); a chief's, sent → fetched by the peer.
 */
export function stepsOf(m: MessageView, agent: { name: string; state: AgentState; waiting: string | null }, now: Date): Step[] {
  if (m.author === "chief") {
    return [
      { key: "sent", words: `sent ${whenOf(m.at, now)}`, done: true },
      m.readAt
        ? { key: "fetched", words: `fetched by ${agent.name} ${whenOf(m.readAt, now)}`, done: true }
        : { key: "fetched", words: agent.state === "live" ? `not fetched by ${agent.name} yet` : `not fetched (key ${agent.state})`, done: false, tone: "wait" },
    ];
  }
  const steps: Step[] = [{ key: "received", words: `received ${whenOf(m.at, now)}`, done: true }];
  if (m.toldAt) steps.push({ key: "told", words: `the chief told ${whenOf(m.toldAt, now)}`, done: true });
  else if (agent.state !== "live") steps.push({ key: "told", words: `not told to the chief: the key is ${agent.state}`, done: false, tone: "warn" });
  else if (agent.waiting) steps.push({ key: "told", words: `not told yet: ${agent.waiting}`, done: false, tone: "warn" });
  else steps.push({ key: "told", words: "not told yet", done: false, tone: "wait" });
  steps.push(m.readAt ? { key: "read", words: `read ${whenOf(m.readAt, now)}`, done: true } : { key: "read", words: "not read yet", done: false, tone: "wait" });
  steps.push(
    m.answeredBy
      ? { key: "answered", words: `answered ${whenOf(m.answeredBy.at, now)}`, done: true }
      : { key: "answered", words: agent.state === "revoked" ? "no answer (the key is revoked)" : "no answer yet", done: false, tone: agent.state === "revoked" ? undefined : "wait" },
  );
  return steps;
}

/** A message's state is final: nothing about it will change (polling may stop asking for it). */
export function settled(m: MessageView): boolean {
  return m.author === "chief" ? !!m.readAt : !!(m.toldAt && m.readAt && m.answeredBy);
}

/** Messages put together by id (newer copies win), oldest first. */
export function mergeMessages<T extends { id: number }>(have: readonly T[], got: readonly T[]): T[] {
  const by = new Map<number, T>();
  for (const m of have) by.set(m.id, m);
  for (const m of got) by.set(m.id, m);
  return [...by.values()].sort((a, b) => a.id - b.id);
}

/** How many of the latest loaded messages a poll looks at again for a change of state. */
export const POLL_TAIL = 100;

/**
 * What a poll asks for: every message from this id on (new ones, and the loaded ones whose state may still change),
 * so the oldest of the latest 100 loaded messages not settled yet, else the one after the newest loaded; 0 for an
 * empty thread. A revoked key's thread changes no more but by new messages (nothing is told, nothing can answer it).
 */
export function pollFrom(list: readonly MessageView[], state?: AgentState): number {
  if (!list.length) return 0;
  const next = list[list.length - 1].id + 1;
  if (state === "revoked") return next;
  const open = list.slice(-POLL_TAIL).find((m) => !settled(m));
  return open ? open.id : next;
}

/** A text cut into the parts that match `q` (any case) and those that don't, for <mark>. */
export function matchParts(text: string, q: string): { text: string; hit: boolean }[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return [{ text, hit: false }];
  const low = text.toLowerCase();
  const out: { text: string; hit: boolean }[] = [];
  let i = 0;
  for (;;) {
    const at = low.indexOf(needle, i);
    if (at < 0 || low.length !== text.length) break;
    if (at > i) out.push({ text: text.slice(i, at), hit: false });
    out.push({ text: text.slice(at, at + needle.length), hit: true });
    i = at + needle.length;
  }
  if (i < text.length) out.push({ text: text.slice(i), hit: false });
  return out.length ? out : [{ text, hit: false }];
}

/** The page's summary line: "3 agents · 2 unanswered · 1 not told yet". */
export function summaryOf(agents: readonly AgentRow[]): string {
  const answerable = agents.filter((a) => a.state !== "revoked");
  const unanswered = answerable.reduce((n, a) => n + a.unanswered, 0);
  const notTold = agents.filter((a) => a.state === "live").reduce((n, a) => n + a.notTold, 0);
  const parts = [`${agents.length} agent${agents.length === 1 ? "" : "s"}`];
  if (unanswered) parts.push(`${unanswered} unanswered`);
  if (notTold) parts.push(`${notTold} not told yet`);
  return parts.join(" · ");
}
