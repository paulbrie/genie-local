// What waits for the owner: the questions the chief of staff asked and nobody answered yet. Read from its words, as
// its skill has it ask: the items of a list under a line like "Waiting for you" or "What I need from you", a question
// that ends its message, and a question on a line, in a paragraph or in an item of its own. Those are kept (Kept):
// listed until the owner answers one here (a message starting `About “…”:`, sent from here or seen in the
// transcript) or dismisses it, through any number of later messages, also once the message that asked falls out of
// the transcript's window. A question asked in passing (inside a paragraph, not at its end) is shown only until the
// owner next writes, as it may not be one for them. Pure, so text.test.ts runs it directly.
//
// The same question asked again is listed once: the same words (case, marks and spaces aside), the same words but for
// a lead-in ("Still open on that ticket: where…?"), or a rewording that only adds to it or changes small words
// ("Shall I commit the fix and push it to armata's main?" then "…main, so production deploys it?"). Its latest wording
// is shown (unless it only shortens the one shown), in the place of its first asking. Two questions that differ in a word that matters (a name, a number) stay
// two. Asked again after an answer, in a message begun after that answer, it is open again; after a dismissal, never.

import type { Turn } from "./model.ts";

export type Question = {
  /** stable across refreshes and rewordings: its first wording's id */
  id: string;
  /** its latest wording */
  text: string;
  /** the turn it was last asked in */
  turn: string;
  /** when it was first asked */
  at: number;
  /** from a "Waiting for you" list */
  listed: boolean;
  /** kept until answered or dismissed; false: a question in passing, settled by whatever the owner says next */
  kept: boolean;
};

/** A question remembered: kept between refreshes (and runs, store.ts) until it is answered or dismissed. */
export type Kept = {
  id: string;
  /** its latest wording */
  text: string;
  /** the wordings it was asked in, the first and the latest few, the latest last */
  wordings: string[];
  /** the turn it was last asked in */
  turn: string;
  /** when its first and its latest asking's messages began */
  at: number;
  last: number;
  listed: boolean;
  /** when the owner last answered it (`About “…”:`), or null */
  answered: number | null;
};

const HEADER =
  /waiting (?:for|on) (?:you|your)|for you to (?:decide|answer|choose|confirm)|needs? your|(?:need|want)s? from you|your (?:call|decision|answer|go-ahead|ok|okay|word)|questions? for you|decisions? for you|^\W*(?:to decide|open questions?|questions?|decisions?|still open)\W*$/i;
const ITEM = /^\s{0,6}(?:[-*+•]|\d{1,2}[.)])\s+(.*)$/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*)$/;
/** a line that is only bold: "**Waiting for you**" (with an optional colon and words after it) */
const BOLD_LINE = /^\s{0,3}\*\*([^*]+)\*\*\s*:?\s*(.*)$/;
/** questions asked in passing older than this are no longer shown; kept ones are, until answered or dismissed */
export const QUESTION_TTL_MS = 24 * 3600_000;
/** at most this many kept from one message, and asked in passing */
const KEPT_PER_TURN = 8;
const PASSING_PER_TURN = 3;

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

/** A function of a string, remembered for the strings it was last asked about. */
function memo<T>(fn: (s: string) => T): (s: string) => T {
  const seen = new Map<string, T>();
  return (s) => {
    let v = seen.get(s);
    if (v === undefined) {
      if (seen.size > 5000) seen.clear();
      v = fn(s);
      seen.set(s, v);
    }
    return v;
  };
}

/** A question's words without case, marks or spaces: what "the same words" means. */
const keyOf = memo((text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, ""));

/** A short stable id for a question's text: FNV-1a of it lower-cased, without spaces. */
export const questionId = memo((text: string): string => {
  const key = keyOf(text);
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
});

/** The lines of a text that aren't in a fenced code block (those blank). */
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

/** The items of the "Waiting for you" sections in `text`, or null when it has none. */
export function listedQuestions(text: string): string[] | null {
  const lines = proseLines(text);
  const found: string[] = [];
  let any = false;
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
    if (shown.length) {
      found.push(...shown);
      any = true;
    }
    i = j - 1;
  }
  return any ? found : null;
}

/** A part of a paragraph: a heading, a list item (with the lines that carry it on), or a run of plain lines. */
type Unit = { kind: "heading" | "item" | "prose"; text: string; block: number };

/** The text's paragraphs, each as its units; quotes and tables leave a gap, code is left out. */
function unitsOf(text: string): { units: Unit[]; lastBlock: number } {
  const units: Unit[] = [];
  let block = 0;
  let inBlock = false;
  let lastBlock = -1;
  for (const line of proseLines(text)) {
    if (!line.trim() || /^\s{0,3}>/.test(line) || /^\s*\|/.test(line)) {
      if (inBlock) block++;
      inBlock = false;
      continue;
    }
    inBlock = true;
    lastBlock = block;
    const prev = units[units.length - 1];
    const heading = HEADING.exec(line);
    const item = ITEM.exec(line);
    if (heading) units.push({ kind: "heading", text: heading[1], block });
    else if (item) units.push({ kind: "item", text: item[1], block });
    else if (prev && prev.block === block && prev.kind !== "heading" && (prev.kind === "prose" || /^\s{2,}\S/.test(line))) prev.text += ` ${line.trim()}`;
    else units.push({ kind: "prose", text: line, block });
  }
  return { units, lastBlock };
}

const SENTENCE = /(?<=[.!?:])\s+(?=[A-Z0-9"“(])/;
/** "Still open on that ticket: where does…?": a lead-in that only says it is asked again (what follows a colon in a
 *  sentence starts lower-case: a capital would have made it a sentence of its own) */
const LEAD_IN = /^([^?]{2,70}?):\s+(\S.{6,}\?)$/;
const FILLER = /\b(?:still|open|question|questions|for you|reminder|waiting|pending|again|also|one more|last|finally)\b/i;

/** A question as it is listed: without a lead-in that only says it is asked again. */
function bare(q: string): string {
  const m = LEAD_IN.exec(q);
  if (!m || !FILLER.test(m[1])) return q;
  return m[2][0].toUpperCase() + m[2].slice(1);
}

export type Asked = { text: string; listed: boolean; kept: boolean };

/**
 * What one of its messages asks, in order, each once: its list's items and the questions that end the message or stand
 * on their own (kept), and the questions asked in passing (not kept).
 */
export function askedIn(text: string): Asked[] {
  const out: Asked[] = [];
  const at = new Map<string, Asked>();
  const add = (q: string, listed: boolean, kept: boolean) => {
    const key = keyOf(q);
    if (!key) return;
    const was = at.get(key);
    if (was) {
      was.listed ||= listed;
      was.kept ||= kept;
      return;
    }
    const a = { text: q, listed, kept };
    at.set(key, a);
    out.push(a);
  };
  for (const q of listedQuestions(text) ?? []) add(bare(q), true, true);
  const { units, lastBlock } = unitsOf(text);
  for (const u of units) {
    const sentences = plain(u.text)
      .split(SENTENCE)
      .map((s) => s.trim())
      .filter(Boolean);
    const asks = sentences.filter((s) => s.endsWith("?") && s.length >= 8);
    if (!asks.length) continue;
    // a heading's question is a title; a question ends the message, or stands on its own
    const kept = u.kind !== "heading" && (u.block === lastBlock || asks.length === sentences.length);
    for (const q of asks) add(bare(q), false, kept);
  }
  const kept = out.filter((a) => a.kept).slice(0, KEPT_PER_TURN);
  const passing = out.filter((a) => !a.kept).slice(-PASSING_PER_TURN);
  return out.filter((a) => kept.includes(a) || passing.includes(a));
}

/** The sentences of `text` that ask something, outside code, quotes and tables. */
export function askedQuestions(text: string): string[] {
  return askedIn(text)
    .filter((a) => !a.listed)
    .map((a) => a.text);
}

const STOP = new Set(
  "a an the i we you me my your our it its this that these those to of for on in at by with from and or but so now then also still too just shall should may can could would will do does did want like please be is are was were been s there here ok okay yet if as about into up out".split(" "),
);
const wordsOf = memo((text: string) => new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !STOP.has(w))));

/**
 * Whether two wordings ask the same: the same words (case and marks aside), one holding the other with little around
 * it, the same words but small ones, or one only adding to the other. A word that differs on both sides (a name, a
 * number) makes them two questions.
 */
export function sameQuestion(a: string, b: string): boolean {
  const ka = keyOf(a);
  const kb = keyOf(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  const [short, long] = ka.length <= kb.length ? [ka, kb] : [kb, ka];
  if (short.length >= 20 && short.length / long.length >= 0.6 && long.includes(short)) return true;
  const wa = wordsOf(a);
  const wb = wordsOf(b);
  const [small, large] = wa.size <= wb.size ? [wa, wb] : [wb, wa];
  if (small.size < 2 || ![...small].every((w) => large.has(w))) return false;
  return small.size === large.size || (small.size >= 4 && small.size / large.size >= 0.4);
}

/** Whether `a` says only part of what `b` says: its words (small ones aside) are some of b's. */
function shortens(a: string, b: string): boolean {
  const wa = wordsOf(a);
  const wb = wordsOf(b);
  return wa.size < wb.size && [...wa].every((w) => wb.has(w));
}

const textOf = (t: Turn) => t.parts.flatMap((p) => (p.kind === "text" ? [p.text] : [])).join("\n\n");

/** What a turn asks, read once for each of its versions. */
const readCache = new Map<string, Asked[]>();
function askedInTurn(t: Turn): Asked[] {
  const text = textOf(t);
  const key = `${t.id}|${t.rev}|${text.length}`;
  let v = readCache.get(key);
  if (!v) {
    if (readCache.size > 2000) readCache.clear();
    v = askedIn(text);
    readCache.set(key, v);
  }
  return v;
}

/** The question an answer sent from here names: the words in `About “…”:`, and whether they were cut short. */
export function quotedIn(message: string): { text: string; cut: boolean } | null {
  const m = /^About “([\s\S]*?)”:(?:\s|$)/.exec(message);
  if (!m) return null;
  const cut = m[1].endsWith("…");
  const text = cut ? m[1].slice(0, -1) : m[1];
  return keyOf(text).length >= 4 ? { text, cut } : null;
}

/** Lower case, quotes and spaces made plain, no length limit (keyOf cuts at 72, which would cut a quote's lead-in short of the question). */
const plainKey = (s: string) =>
  s
    .toLowerCase()
    .replace(/[“”«»„]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/…$/, "")
    .replace(/\s+/g, " ")
    .trim();
/** A quote with the lead-in that only says "asked again" taken off, as `bare` does for a whole question (a cut quote has no "?"). */
const QUOTE_LEAD = /^([^?]{2,70}?):\s+(\S[\s\S]*)$/;
function unlead(q: string): string {
  const m = QUOTE_LEAD.exec(q);
  return m && FILLER.test(m[1]) ? m[2] : q;
}
/** A cut quote shorter than this (as keys) is too little to name a question by its start; longer than SPECIFIC it may close several. */
const MIN_PREFIX = 25;
const SPECIFIC = 40;

/**
 * Whether a kept question is the one a quoted answer names, and whether exactly as sent. A cut quote names a question
 * whose words begin with it (or with it once its lead-in is off: the answers of an earlier version quoted the whole
 * sentence), if it has at least MIN_PREFIX characters; one that is only the start of a longer question than the quote
 * itself (the question's start inside a longer quote) counts too. An uncut quote names the question's words, with or
 * without a lead-in; `loose` adds a rewording.
 */
function names(k: Kept, quoted: { text: string; cut: boolean }, loose: boolean): { hit: boolean; exact: boolean } {
  const whole = plainKey(quoted.text);
  const bareQ = plainKey(unlead(quoted.text));
  let hit = false;
  let exact = false;
  for (const w of k.wordings) {
    const wk = plainKey(w);
    const eq = wk === whole || wk === bareQ;
    let m = eq;
    if (!m && quoted.cut) m = [whole, bareQ].some((c) => c.length >= MIN_PREFIX && (wk.startsWith(c) || (wk.length >= MIN_PREFIX && c.startsWith(wk))));
    else if (!m && loose) m = sameQuestion(w, quoted.text) || sameQuestion(w, unlead(quoted.text));
    if (m) hit = true;
    if (eq) exact = true;
  }
  return { hit, exact };
}

/**
 * The kept questions an answer closes. Several match only when the quote is specific (SPECIFIC characters or more) or
 * is none's exact words; a short quote that fits several closes the oldest whose words are exactly it, else none.
 */
function answeredKept(list: readonly Kept[], quoted: { text: string; cut: boolean }, loose: boolean): number[] {
  const found = list.map((k, j) => ({ j, ...names(k, quoted, loose) })).filter((f) => f.hit);
  if (found.length < 2 || plainKey(unlead(quoted.text)).length >= SPECIFIC) return found.map((f) => f.j);
  const exact = found.filter((f) => f.exact);
  if (!exact.length) return [];
  return [exact.reduce((a, b) => (list[b.j].at < list[a.j].at ? b : a)).j];
}

/** A kept question's place among others that may be the same: by its words exactly, else a rewording of it. */
function findKept(list: readonly Kept[], text: string, notTurn?: string): number {
  const key = keyOf(text);
  const exact = list.findIndex((k) => k.wordings.some((w) => keyOf(w) === key));
  if (exact >= 0 || notTurn === undefined) return exact >= 0 ? exact : list.findIndex((k) => k.wordings.some((w) => sameQuestion(w, text)));
  // not two questions of the same message: those are two
  return list.findIndex((k) => k.turn !== notTurn && k.wordings.some((w) => sameQuestion(w, text)));
}

const MAX_WORDINGS = 6;
/** At most this many remembered: every open one first, then the latest answered. */
export const KEPT_MAX = 120;

/** Whether the chief of staff's turn at `i` is finished: something came after it, or it isn't at work. */
const finishedAt = (turns: readonly Turn[], i: number, done: boolean) => !turns[i].streaming && (i < turns.length - 1 || done);

/**
 * The questions remembered, brought up to date with a conversation: what its finished messages ask (kept: list
 * items, questions that end a message or stand on their own) and what the owner answered (`About “…”:`). Returns
 * `kept` itself when nothing changed. `done`: the chief of staff isn't at work, so its last message is finished.
 */
export function trackQuestions(turns: readonly Turn[], kept: readonly Kept[], o: { done?: boolean } = {}): readonly Kept[] {
  const done = o.done ?? true;
  const list = [...kept];
  let changed = false;
  const put = (i: number, k: Kept) => {
    list[i] = k;
    changed = true;
  };
  turns.forEach((t, i) => {
    if (t.role === "cos") {
      if (!finishedAt(turns, i, done)) return;
      for (const a of askedInTurn(t)) {
        if (!a.kept) continue;
        const at = findKept(list, a.text, t.id);
        if (at < 0) {
          list.push({ id: questionId(a.text), text: a.text, wordings: [a.text], turn: t.id, at: t.at, last: t.at, listed: a.listed, answered: null });
          changed = true;
          continue;
        }
        const k = list[at];
        const latest = t.at >= k.last;
        const known = k.wordings.some((w) => keyOf(w) === keyOf(a.text));
        // the first wording, and the latest few
        const wordings = known ? k.wordings : [k.wordings[0], ...[...k.wordings.slice(1), a.text].slice(-(MAX_WORDINGS - 1))];
        const next: Kept = {
          ...k,
          wordings,
          // its latest words, unless they only shorten the ones shown
          text: latest && !shortens(a.text, k.text) ? a.text : k.text,
          turn: latest ? t.id : k.turn,
          last: Math.max(k.last, t.at),
          at: Math.min(k.at, t.at),
          listed: k.listed || a.listed,
        };
        if (next.text !== k.text || next.turn !== k.turn || next.last !== k.last || next.at !== k.at || next.listed !== k.listed || wordings !== k.wordings) put(at, next);
      }
    } else if (t.role === "owner" && t.delivery !== "failed") {
      const quoted = quotedIn(textOf(t));
      if (!quoted) return;
      let hits = answeredKept(list, quoted, false);
      if (!hits.length) hits = answeredKept(list, quoted, true);
      for (const j of hits) if ((list[j].answered ?? -Infinity) < t.at) put(j, { ...list[j], answered: t.at });
    }
  });
  if (list.length > KEPT_MAX) {
    const open = list.filter(isOpen);
    const rest = list.filter((k) => !isOpen(k)).sort((a, b) => (b.answered ?? 0) - (a.answered ?? 0));
    const keep = new Set([...open.slice(-KEPT_MAX), ...rest].slice(0, KEPT_MAX));
    return list.filter((k) => keep.has(k));
  }
  return changed ? list : kept;
}

/** Not answered, or asked again in a message begun after its answer. */
const isOpen = (k: Kept) => k.answered === null || k.last > k.answered;

/** Dismissed here: any of its wordings (an id in `settled`, which also holds what was answered before this was kept). */
export const dismissed = (k: Kept, settled: ReadonlySet<string>) => settled.has(k.id) || k.wordings.some((w) => settled.has(questionId(w)));

/**
 * The open questions, oldest first: the kept ones not answered nor dismissed, then the questions asked in passing
 * since the owner last wrote (not older than a day, none of them a kept one again). `kept`: the questions remembered
 * (trackQuestions); without it, what this conversation alone asks.
 */
export function openQuestions(turns: readonly Turn[], settled: ReadonlySet<string>, now: number, kept?: readonly Kept[], o: { done?: boolean } = {}): Question[] {
  const done = o.done ?? true;
  const memory = kept ?? trackQuestions(turns, [], { done });
  const out: Question[] = memory
    .filter((k) => isOpen(k) && !dismissed(k, settled))
    .map((k) => ({ id: k.id, text: k.text, turn: k.turn, at: k.at, listed: k.listed, kept: true }));
  let lastOwner = -1;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === "owner" && turns[i].delivery !== "failed") {
      lastOwner = i;
      break;
    }
  }
  const seen = new Set<string>();
  for (let i = lastOwner + 1; i < turns.length; i++) {
    const t = turns[i];
    if (t.role !== "cos" || t.streaming || now - t.at >= QUESTION_TTL_MS) continue;
    // a message still being written: what it asks shows, and is kept once it's finished
    const finished = finishedAt(turns, i, done);
    for (const a of askedInTurn(t)) {
      if (a.kept && finished) continue;
      const id = questionId(a.text);
      if (seen.has(keyOf(a.text)) || settled.has(id) || findKept(memory, a.text) >= 0) continue;
      seen.add(keyOf(a.text));
      out.push({ id, text: a.text, turn: t.id, at: t.at, listed: a.listed, kept: false });
    }
  }
  return out.sort((a, b) => a.at - b.at);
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

/**
 * The questions remembered once a message sent here answers some (`answered`, their ids, at `at`): each marked
 * answered, and one asked in passing remembered as answered, so asked again later it is open again.
 */
export function markAnswered(kept: readonly Kept[], answered: readonly Question[], at: number): Kept[] {
  const list = [...kept];
  for (const q of answered) {
    const i = list.findIndex((k) => k.id === q.id);
    if (i >= 0) list[i] = { ...list[i], answered: Math.max(list[i].answered ?? -Infinity, at) };
    else list.push({ id: q.id, text: q.text, wordings: [q.text], turn: q.turn, at: q.at, last: q.at, listed: q.listed, answered: at });
  }
  return list;
}
