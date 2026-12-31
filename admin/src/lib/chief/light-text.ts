// Markdown-light for the Chief of Staff page's chat, pure (light-text.test.ts) and safe in the browser: paragraphs (a
// newline inside one is a line break, as in a chat), `-` / `*` and `1.` lists, **bold**, `inline code` and fenced code
// blocks. Parsed into a tree of plain strings that React draws as elements (components/chief/light-text.tsx); nothing
// is ever HTML, so `<script>` is the eight characters it looks like. Control, hidden and bidi characters are dropped
// first. No links, no images, no headings, no tables: what isn't above stays as typed. One more mark: an `@path` a
// person typed to mention a file (lib/mentions/parse.mjs) comes out as its own piece, `mention`, so the page can draw it
// as a chip when the file is there; it is only ever text (the same characters as typed) until the page says otherwise.

import { parseMentions } from "../mentions/parse.mjs";

/** C0 and C1 controls (newline aside; a tab becomes spaces), soft hyphen, zero-width, bidi marks and isolates, BOM, tag characters. */
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb]|[\u{e0000}-\u{e007f}]/gu;

/** Text as the page draws it: CRLF as LF, tabs as 4 spaces, hidden and control characters gone, at most `max` characters. */
export function cleanChatText(s: string, max = 20_000): string {
  const t = s.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").replace(HIDDEN, "");
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** `mention`: v is `@path` as typed (quotes and all), path the file's path inside it */
export type Inline = { t: "text"; v: string } | { t: "b"; v: string } | { t: "code"; v: string } | { t: "mention"; v: string; path: string };
/** A paragraph's lines (drawn with line breaks), a list's items, a code block's text. */
export type Block =
  | { t: "p"; lines: Inline[][] }
  | { t: "ul"; items: Inline[][] }
  | { t: "ol"; start: number; items: Inline[][] }
  | { t: "pre"; text: string; lang: string | null };

const FENCE_OPEN = /^\s{0,3}```\s*([\w+#.-]{0,20})\s*$/;
const FENCE_CLOSE = /^\s{0,3}```\s*$/;
const UL_ITEM = /^\s{0,3}[-*•]\s+(.*)$/;
const OL_ITEM = /^\s{0,3}(\d{1,6})[.)]\s+(.*)$/;
const CONTINUED = /^\s{2,}\S/;
const BOLD = /\*\*(?=\S)([\s\S]*?\S)\*\*/g;

/** One line's inline marks: `code` first (nothing inside it is read), then **bold** in what's left. */
export function inlines(s: string): Inline[] {
  const out: Inline[] = [];
  const push = (x: Inline) => {
    if (!x.v) return;
    const last = out[out.length - 1];
    if (x.t === "text" && last?.t === "text") last.v += x.v;
    else out.push(x);
  };
  // (text with its mentions picked out: `@path`, `@"a path"`; an e-mail address is not one)
  const words = (text: string) => {
    let from = 0;
    for (const m of parseMentions(text)) {
      push({ t: "text", v: text.slice(from, m.start) });
      push({ t: "mention", v: m.raw, path: m.path });
      from = m.end;
    }
    push({ t: "text", v: text.slice(from) });
  };
  const plain = (text: string) => {
    let at = 0;
    for (const m of text.matchAll(BOLD)) {
      words(text.slice(at, m.index));
      push({ t: "b", v: m[1] });
      at = m.index! + m[0].length;
    }
    words(text.slice(at));
  };
  let at = 0;
  for (const m of s.matchAll(/`([^`\n]+)`/g)) {
    plain(s.slice(at, m.index));
    push({ t: "code", v: m[1] });
    at = m.index! + m[0].length;
  }
  plain(s.slice(at));
  return out;
}

/** The blocks of a message. */
export function parseLight(text: string): Block[] {
  const lines = cleanChatText(text).split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  let list: { t: "ul" | "ol"; start: number; items: string[] } | null = null;
  const endPara = () => {
    if (para.length) blocks.push({ t: "p", lines: para.map(inlines) });
    para = [];
  };
  const endList = () => {
    if (list) blocks.push(list.t === "ul" ? { t: "ul", items: list.items.map(inlines) } : { t: "ol", start: list.start, items: list.items.map(inlines) });
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      endPara();
      endList();
      const body: string[] = [];
      let j = i + 1;
      while (j < lines.length && !FENCE_CLOSE.test(lines[j])) body.push(lines[j++]);
      blocks.push({ t: "pre", text: body.join("\n"), lang: fence[1] || null });
      i = j; // the closing fence (or the end: an unclosed block runs to the end)
      continue;
    }
    if (!line.trim()) {
      endPara();
      endList();
      continue;
    }
    const ul = UL_ITEM.exec(line);
    const ol = ul ? null : OL_ITEM.exec(line);
    if (ul || ol) {
      endPara();
      const t = ul ? "ul" : "ol";
      if (list && list.t !== t) endList();
      if (!list) list = { t, start: ol ? Number(ol[1]) : 1, items: [] };
      list.items.push((ul ? ul[1] : ol![2]).trim());
      continue;
    }
    if (list && CONTINUED.test(line)) {
      list.items[list.items.length - 1] += ` ${line.trim()}`;
      continue;
    }
    endList();
    para.push(line.trimEnd());
  }
  endPara();
  endList();
  return blocks;
}

/**
 * The command a line of inline marks proposes, or null. Only a line that is nothing but one code span (the spaces around
 * it aside), or text ending in a colon followed by one code span at its end ("typed by you: `cmd`"); and only a span that
 * reads as a command, more than one word ("sudo systemctl restart x"), so a file name or an identifier alone on a line
 * (a list of `a.ts`) stays plain. Code inside a sentence is never one.
 */
export function commandOfLine(all: Inline[]): string | null {
  const line = all.length && all[all.length - 1].t === "text" && !all[all.length - 1].v.trim() ? all.slice(0, -1) : all;
  const last = line[line.length - 1];
  if (!last || last.t !== "code") return null;
  const before = line.slice(0, -1);
  const rest = before.map((x) => x.v).join("").trim();
  if (before.some((x) => x.t === "code")) return null;
  if (rest && !(before.length === 1 && before[0].t === "text" && rest.endsWith(":"))) return null;
  const cmd = last.v.trim();
  return /\s/.test(cmd) ? cmd : null;
}

/** What copying a code block puts on the clipboard: a leading "$ " taken off each line, no trailing newline. */
export function copyTextOf(code: string): string {
  return code
    .replace(/^(\s*)\$ /gm, "$1")
    .replace(/\s+$/, "");
}

/** A message as one line of plain text (the rail, a pointer card, a quote): marks dropped, whitespace folded. */
export function plainLine(text: string, max = 140): string {
  const t = cleanChatText(text)
    .replace(/```[\w+#.-]*\n?/g, " ")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
