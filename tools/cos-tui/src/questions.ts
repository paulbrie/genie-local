// What waits for the owner: the questions the chief of staff asked and nobody answered yet. Read from its words, as
// its skill has it ask: a list under a line like "Waiting for you" (kept until it lists them again without one, the
// owner answers it here, or dismisses it), and otherwise the questions in what it said since the owner last spoke
// (settled by whatever the owner says next). Pure, so questions.test.ts runs it directly.

import type { Turn } from "./model.ts";

export type Question = {
  /** stable across refreshes: a hash of its text */
  id: string;
  text: string;
  /** the turn it was asked in */
  turn: string;
  at: number;
  /** from a "Waiting for you" list, or a question in its last words */
  listed: boolean;
};

const HEADER =
  /waiting (?:for|on) (?:you|your)|for you to (?:decide|answer|choose|confirm)|needs? your|your (?:call|decision|answer|go-ahead|ok|okay|word)|questions? for you|decisions? for you|^\W*(?:to decide|open questions?|questions?|decisions?)\W*$/i;
const ITEM = /^\s{0,6}(?:[-*+•]|\d{1,2}[.)])\s+(.*)$/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*)$/;
/** a line that is only bold: "**Waiting for you**" (with an optional colon and words after it) */
const BOLD_LINE = /^\s{0,3}\*\*([^*]+)\*\*\s*:?\s*(.*)$/;
/** questions older than this are no longer shown, listed or not */
export const QUESTION_TTL_MS = 24 * 3600_000;

/** Text without markdown's marks: emphasis, code, links as their label. One line. */
export function plain(md: string): string {
  return md
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?]|$)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

/** A short stable id for a question's text: FNV-1a of it lower-cased, without spaces. */
export function questionId(text: string): string {
  const key = text.toLowerCase().replace(/[^a-z0-9]+/g, "");
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** The lines of a text that aren't in a fenced code block, with their index. */
function proseLines(text: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s{0,3}(```|~~~)/.test(line)) {
      fenced = !fenced;
      out.push("");
      continue;
    }
    out.push(fenced ? "" : line);
  }
  return out;
}

/** The items of a "Waiting for you" section in `text`, or null when it has none. */
export function listedQuestions(text: string): string[] | null {
  const lines = proseLines(text);
  let found: string[] | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const heading = HEADING.exec(line)?.[1] ?? null;
    const bold = BOLD_LINE.exec(line);
    const label = heading ?? (bold ? bold[1] : /:\s*$/.test(line) && !ITEM.test(line) ? line : null);
    if (label === null || !HEADER.test(plain(label))) continue;
    const items: string[] = [];
    // "**Waiting for you**: shall I…?" holds one on the same line
    const rest = bold?.[2]?.trim();
    if (rest) items.push(rest);
    let j = i + 1;
    let blank = 0;
    let intro = 0;
    for (; j < lines.length; j++) {
      const l = lines[j];
      if (!l.trim()) {
        if (items.length && ++blank > 1) break;
        continue;
      }
      const item = ITEM.exec(l);
      if (item) {
        items.push(item[1]);
        blank = 0;
        continue;
      }
      if (items.length && blank === 0 && /^\s{2,}\S/.test(l)) {
        items[items.length - 1] += ` ${l.trim()}`;
        continue;
      }
      if (items.length || HEADING.test(l) || BOLD_LINE.test(l)) break;
      if (plain(l).endsWith("?")) {
        // a question on a line of its own under the label
        items.push(l);
        blank = 0;
        continue;
      }
      // an introduction ("Two things:"), at most two lines of it
      if (++intro > 2) break;
    }
    const shown = items.map(plain).filter(Boolean);
    if (shown.length) found = shown;
    i = j - 1;
  }
  return found;
}

/** The sentences of `text` that ask something, outside code and quotes. */
export function askedQuestions(text: string): string[] {
  const out: string[] = [];
  const paragraphs = proseLines(text)
    .filter((l) => !/^\s{0,3}>/.test(l) && !/^\s*\|/.test(l))
    .join("\n")
    .split(/\n\s*\n/);
  for (const para of paragraphs) {
    const flat = para
      .split("\n")
      .map((l) => l.replace(ITEM, "$1").replace(HEADING, "$1"))
      .join(" ");
    for (const sentence of plain(flat).split(/(?<=[.!?:])\s+(?=[A-Z0-9"“(])/)) {
      const s = sentence.trim();
      if (s.endsWith("?") && s.length >= 8) out.push(s);
    }
  }
  return out;
}

/**
 * The open questions in a conversation, oldest first: the latest "Waiting for you" list (its items), and the questions
 * asked since the owner's last message, without those answered or dismissed here, nor any older than a day.
 */
export function openQuestions(turns: readonly Turn[], settled: ReadonlySet<string>, now: number): Question[] {
  const out = new Map<string, Question>();
  let lastOwner = -1;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === "owner" && turns[i].delivery !== "failed") {
      lastOwner = i;
      break;
    }
  }
  // the latest list
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (t.role !== "cos") continue;
    const text = t.parts.flatMap((p) => (p.kind === "text" ? [p.text] : [])).join("\n\n");
    const listed = listedQuestions(text);
    if (!listed) continue;
    for (const q of listed) {
      const id = questionId(q);
      out.set(id, { id, text: q, turn: t.id, at: t.at, listed: true });
    }
    break;
  }
  // asked since the owner last spoke
  for (let i = lastOwner + 1; i < turns.length; i++) {
    const t = turns[i];
    if (t.role !== "cos" || t.streaming) continue;
    const text = t.parts.flatMap((p) => (p.kind === "text" ? [p.text] : [])).join("\n\n");
    for (const q of askedQuestions(text).slice(-3)) {
      const id = questionId(q);
      if (![...out.values()].some((o) => o.id === id || o.text.includes(q) || q.includes(o.text))) {
        out.set(id, { id, text: q, turn: t.id, at: t.at, listed: false });
      }
    }
  }
  return [...out.values()].filter((q) => !settled.has(q.id) && now - q.at < QUESTION_TTL_MS).sort((a, b) => a.at - b.at);
}

/** How an answer to it starts, so the chief of staff knows which question it answers. */
export function answerPrefix(q: Question): string {
  const short = q.text.length > 90 ? `${q.text.slice(0, 89).trimEnd()}…` : q.text;
  return `About “${short}”: `;
}

/** The questions a message sent here answers: those whose prefix it starts with. */
export function answeredBy(message: string, questions: readonly Question[]): string[] {
  return questions.filter((q) => message.startsWith(answerPrefix(q).trimEnd())).map((q) => q.id);
}
