// The Claude connector's thread tools, pure (threads-core.test.ts): which thread a reference names, whether a thread
// waits for the owner (one rule, said in words in every answer), short titles, a task's title from what was dictated,
// the project a dictated name means, a message as plain text for a screen, and the key that makes a call Claude makes
// again post once. See AGENTS.md "The Claude connector".

import { cleanChatText } from "../chief/light-text";
import { CHAT_LIMITS, keptText, parseRef, threadTitleRefusal, type ThreadState, type ThreadView } from "../chief/chat-core";
import { SECRET_PATTERNS } from "../repo-file-guard";
import { sha256Hex } from "./core";
import { sentencesOf } from "./spoken-core";

// ─── Which thread ───────────────────────────────────────────────────────────

export type ThreadArg = { kind: "main" } | { kind: "thread"; id: number };

const MAIN_WORDS = new Set(["main", "main chat", "principal", "chat principal", "le chat principal", "general", "général"]);

/**
 * A thread as Claude names it: `T-12`, `t12`, `T 12`, `#12`, `12` (or the number 12), "fil 12", "thread 12"; `main`
 * (or "chat principal") for the main chat. Null: not a thread's name.
 */
export function parseThreadArg(v: unknown): ThreadArg | null {
  if (typeof v === "number") return Number.isSafeInteger(v) && v > 0 ? { kind: "thread", id: v } : null;
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase().replace(/\s+/g, " ");
  if (MAIN_WORDS.has(s)) return { kind: "main" };
  const bare = s.replace(/^(?:le |the )?(?:fil|thread) /, "").replace(/^t\s*-?\s*(?=\d)/, "T-");
  const id = parseRef(bare, "T");
  return id ? { kind: "thread", id } : null;
}

// ─── Whether it waits for the owner ─────────────────────────────────────────

/** What the rule looks at, for a thread or the main chat. */
export type AwaitingFacts = {
  /** closed (a thread): never waiting */
  closed: boolean;
  /** its decisions waiting for an answer (open, not put off); 0 for the main chat */
  waitingDecisions: number;
  /** the state the chief set and since when (null: the main chat) */
  state: ThreadState | null;
  stateAt: Date | null;
  /** the owner's latest message in it, or null */
  ownerLast: { id: number; at: Date } | null;
  /** the chief's latest message (text) in it, or null */
  chiefLast: { id: number; body: string } | null;
};

/** The rule, as every answer says it (`details.awaitingRule`). */
export const AWAITING_RULE =
  "awaitingOwner is true when, the thread not being closed: one of its decisions waits for an answer (answered on the Chief of Staff page only); or the chief marked it 'needs you' and the owner hasn't written in it since; or the chief's latest message is newer than the owner's latest message there and holds a question mark. The main chat: the last case only.";

/** A question asked: a "?" ending a phrase (before a space, a closing quote or bracket, or the end), not a URL's query. */
export function asksSomething(text: string): boolean {
  return /\?(?=$|[\s"'»)\]*_`])/.test(text);
}

/** Whether a thread (or the main chat) waits for the owner, by AWAITING_RULE. */
export function awaitingOwner(f: AwaitingFacts): boolean {
  if (f.closed) return false;
  if (f.waitingDecisions > 0) return true;
  if (f.state === "needs_you" && !(f.ownerLast && f.stateAt && f.ownerLast.at.getTime() > f.stateAt.getTime())) return true;
  return !!f.chiefLast && (!f.ownerLast || f.chiefLast.id > f.ownerLast.id) && asksSomething(f.chiefLast.body);
}

// ─── Titles ─────────────────────────────────────────────────────────────────

/** One line: hidden and control characters gone, whitespace folded. */
const oneLine = (s: string) => cleanChatText(s).replace(/\s+/g, " ").trim();

/** At most `max` characters, cut at a word with "…" (a single word too long is cut where it must). */
export function cutAtWord(s: string, max: number): string {
  const t = oneLine(s);
  if (t.length <= max) return t;
  const head = t.slice(0, max - 1);
  const space = head.lastIndexOf(" ");
  return `${(space >= Math.floor(max / 3) ? head.slice(0, space) : head).replace(/[\s,;:.–—-]+$/, "")}…`;
}

/** A thread's short title for get_factory_status and the lists: one line, 40 characters at most, cut at a word. */
export const SHORT_TITLE = 40;
export const shortTitle = (title: string) => cutAtWord(title, SHORT_TITLE);

/**
 * A task's thread title (chat-core's threadTitleRefusal: one line, 3 to 120 characters): the title given when it will
 * do (cut at a word when longer), else the description's first sentence (its first line), else its first 120
 * characters.
 */
export function taskTitle(given: string | null | undefined, description: string): string {
  const max = CHAT_LIMITS.titleMax;
  const fit = (s: string) => {
    const t = cutAtWord(s, max);
    return threadTitleRefusal(t) ? null : t;
  };
  const g = given ? fit(given) : null;
  if (g) return g;
  const firstLine = keptText(description).split("\n").find((l) => l.trim()) ?? "";
  const first = (sentencesOf(oneLine(firstLine))[0] ?? "").replace(/[.…]+$/, "");
  return fit(first) ?? fit(description) ?? "Tâche dictée";
}

// ─── Which project ──────────────────────────────────────────────────────────

export type ProjectRow = { slug: string; name: string | null };
export type ProjectMatch<P extends ProjectRow = ProjectRow> = { kind: "one"; project: P } | { kind: "many"; candidates: P[] } | { kind: "none"; candidates: P[] };

/** A name as compared: no case, no accents, letters and digits only ("Evo Playground" = "evoplayground"). */
export const projectKey = (s: string | null | undefined) =>
  (s ?? "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * The project a dictated name means, among the server's (not archived): its folder name or display name, the same
 * but for case, accents and separators; else the one whose folder or display name starts with it (3 characters at
 * least). Several: `many` with them; none: `none` with every project. Nothing closer than that is guessed.
 */
export function resolveProject<P extends ProjectRow>(asked: string, projects: readonly P[]): ProjectMatch<P> {
  const k = projectKey(asked);
  const byName = [...projects].sort((a, b) => (a.name || a.slug).localeCompare(b.name || b.slug));
  if (!k) return { kind: "none", candidates: byName };
  const exact = byName.filter((p) => projectKey(p.slug) === k || projectKey(p.name) === k);
  if (exact.length === 1) return { kind: "one", project: exact[0] };
  if (exact.length > 1) return { kind: "many", candidates: exact };
  if (k.length >= 3) {
    const prefix = byName.filter((p) => projectKey(p.slug).startsWith(k) || (!!p.name && projectKey(p.name).startsWith(k)));
    if (prefix.length === 1) return { kind: "one", project: prefix[0] };
    if (prefix.length > 1) return { kind: "many", candidates: prefix };
  }
  return { kind: "none", candidates: byName };
}

// ─── Projects closed to voice ───────────────────────────────────────────────

/**
 * The projects whose threads never leave the server through a voice call or the Claude connector (their words would go
 * to ElevenLabs and Anthropic): by default the payroll project, `evoplayground`, and its folder's name before it was
 * renamed (`omv-prototype`: threads tagged then keep it). `voice_settings.closed_projects` (migration 0053) holds the
 * list; `npm run mcp -- closed add|remove` changes it.
 */
export const DEFAULT_CLOSED_PROJECTS: readonly string[] = ["evoplayground", "omv-prototype"];

/** A set of closed projects: a thread's project tag (a folder name), or a project by folder or display name. */
export type ClosedProjects = { has(slug: string | null | undefined, name?: string | null): boolean; readonly list: readonly string[] };

/**
 * The closed set of a list of folder names, compared as projectKey compares names (case, accents and separators aside:
 * "OMV-Prototype" is "omv-prototype"); a project is closed when its folder name or its display name is in it.
 */
export function closedProjects(list: readonly string[]): ClosedProjects {
  const keys = new Set(list.map(projectKey).filter(Boolean));
  return {
    has: (slug, name) => (!!slug && keys.has(projectKey(slug))) || (!!name && keys.has(projectKey(name))),
    list: [...list],
  };
}

// ─── A message for a screen ─────────────────────────────────────────────────

/** A message's text in `details`, in characters at most. */
export const DETAILS_TEXT = 2000;

/** A picture's path as messages carried it before attachments (chat-parts.tsx's PICTURE_RE): never sent out. */
const LEGACY_PICTURE = /\[screenshot: [^\]\n]*\]|\/tmp\/admin-terminal-pastes\/[A-Za-z0-9._-]+/g;

/**
 * A message as plain text for a screen (`details`), as the page shows it but without its marks: code fences and
 * backticks dropped, **bold** as its words, hidden and control characters gone, an old pasted picture's path as
 * "[picture]", anything shaped like a key or a token masked, 2,000 characters at most.
 */
export function messageText(body: string): string {
  let t = cleanChatText(body)
    .replace(LEGACY_PICTURE, "[picture]")
    .replace(/^```[\w+#.-]*[ \t]*$/gm, "")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  for (const [rx] of SECRET_PATTERNS) t = t.replace(new RegExp(rx.source, rx.flags.includes("g") ? rx.flags : `${rx.flags}g`), "[masked]");
  return cutAtSentence(t, DETAILS_TEXT);
}

/**
 * A long text cut at the last sentence's end (or line's) within `max` characters, else at a word, then "…" and how
 * many characters are left: "… (1,234 more characters on the page)".
 */
export function cutAtSentence(t: string, max: number): string {
  if (t.length <= max) return t;
  const room = max - 1;
  const head = t.slice(0, room + 1);
  let end = -1;
  for (const m of head.matchAll(/[.!?…](?=\s)|\n/g)) if (m.index! < room) end = m.index! + (m[0] === "\n" ? 0 : 1);
  if (end < room / 2) {
    const sp = head.lastIndexOf(" ", room);
    end = sp > room / 2 ? sp : room;
  }
  const kept = t.slice(0, end).trimEnd();
  return `${kept}… (${(t.length - kept.length).toLocaleString("en-US")} more characters on the page)`;
}

/** A thread's state for the tools: what the page shows (`closed` once closed). */
export type TaskState = ThreadView;

// ─── A call made again ──────────────────────────────────────────────────────

/** How long a call made again is the first one (its key and the one of the window before are both looked for). */
export const CALL_WINDOW_MS = 10 * 60_000;

/**
 * The client keys of a write call (chief_messages.client_key: `[\w-]{8,64}`): a hash of the token's family, the
 * JSON-RPC id, the tool and what it writes, and a 10-minute window. Claude making the same call again (the same id) is
 * the first message, never a second one; the same words with the same id in another conversation an hour later are a
 * new one. `keys` are the ones to look for (this window and the one before), `key` the one to write. Null without an
 * id (nothing to know a retry by).
 */
export function callKeys(seed: { family: string; rpcId: string | null; tool: string; parts: readonly (string | number | null)[] }, now: number): { key: string; keys: string[] } | null {
  if (seed.rpcId === null) return null;
  const h = sha256Hex([seed.family, seed.rpcId, seed.tool, ...seed.parts.map((p) => (p === null ? "" : String(p)))].join("\u0000")).slice(0, 32);
  const w = Math.floor(now / CALL_WINDOW_MS);
  const k = (n: number) => `mcp-${h}-${n.toString(36)}`;
  return { key: k(w), keys: [k(w), k(w - 1)] };
}

/** What the audit keeps of a text written: its SHA-256 and length, never the words. */
export const fingerprint = (text: string) => ({ sha256: sha256Hex(text), length: text.length });
