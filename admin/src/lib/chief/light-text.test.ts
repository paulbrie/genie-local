// Markdown-light (light-text.ts) and its drawing (components/chief/light-text.tsx, rendered to static markup here):
// what it reads, and that nothing typed ever becomes HTML or carries a control, hidden or bidi character.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { LightText } from "../../components/chief/light-text";
import { cleanChatText, commandOfLine, copyTextOf, inlines, parseLight, plainLine } from "./light-text";

const ch = (n: number) => String.fromCodePoint(n);
const html = (text: string) => renderToStaticMarkup(createElement(LightText, { text }));

describe("chief chat: markdown-light", () => {
  it("reads paragraphs (a newline a line break), lists, bold, inline code and fenced blocks", () => {
    assert.deepEqual(parseLight("Pushed **3fa91c2** to `origin/main`.\nNo deploy.\n\n- tsc\n- 212 tests\n\n1. first\n2. second\n\n```ts\nconst a = 1;\n```"), [
      {
        t: "p",
        lines: [
          [
            { t: "text", v: "Pushed " },
            { t: "b", v: "3fa91c2" },
            { t: "text", v: " to " },
            { t: "code", v: "origin/main" },
            { t: "text", v: "." },
          ],
          [{ t: "text", v: "No deploy." }],
        ],
      },
      { t: "ul", items: [[{ t: "text", v: "tsc" }], [{ t: "text", v: "212 tests" }]] },
      { t: "ol", start: 1, items: [[{ t: "text", v: "first" }], [{ t: "text", v: "second" }]] },
      { t: "pre", text: "const a = 1;", lang: "ts" },
    ]);
  });

  it("keeps code as typed: no bold inside it, an unclosed fence runs to the end", () => {
    assert.deepEqual(inlines("`**not bold**` and **bold**"), [
      { t: "code", v: "**not bold**" },
      { t: "text", v: " and " },
      { t: "b", v: "bold" },
    ]);
    assert.deepEqual(parseLight("```\n**x**\n\n- y"), [{ t: "pre", text: "**x**\n\n- y", lang: null }]);
    assert.deepEqual(inlines("2 ** 3 and a ** b"), [{ t: "text", v: "2 ** 3 and a ** b" }]);
  });

  it("a list item's indented next line belongs to it; a list starting at 3 says so", () => {
    assert.deepEqual(parseLight("3. one\n   more\n4. two"), [{ t: "ol", start: 3, items: [[{ t: "text", v: "one more" }], [{ t: "text", v: "two" }]] }]);
  });

  it("drops control, hidden and bidi characters, keeps newlines", () => {
    const t = `a${ch(0x202e)}b${ch(0x200b)}c${ch(7)}d${ch(0x1b)}[31me\r\nf${ch(0x2066)}g${ch(0xe0041)}`;
    assert.equal(cleanChatText(t), "abcd[31me\nfg");
  });

  it("draws HTML as text, never as markup", () => {
    const out = html('<script>alert(1)</script> <img src=x onerror="alert(2)"> **<b>x</b>** `<i>`\n```\n</pre><script>alert(3)</script>\n```');
    assert.ok(!/<script|<img|<b>|<i>|onerror="/.test(out), out);
    assert.match(out, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(out, /<strong>&lt;b&gt;x&lt;\/b&gt;<\/strong>/);
    assert.match(out, /<code class="chf-code">&lt;i&gt;<\/code>/);
    assert.match(out, /<pre class="chf-pre"><code>&lt;\/pre&gt;&lt;script&gt;alert\(3\)&lt;\/script&gt;<\/code><\/pre>/);
  });

  it("draws the marks it knows as elements, and nothing hidden gets through", () => {
    assert.equal(html("one\ntwo\n\n- a **b**"), '<div class="chf-light"><p>one<br/>two</p><ul class="chf-ul"><li>a <strong>b</strong></li></ul></div>');
    assert.ok(!html(`x${ch(0x202e)}y${ch(0)}z`).includes(ch(0x202e)));
    assert.equal(html("[a link](javascript:alert(1))"), '<div class="chf-light"><p>[a link](javascript:alert(1))</p></div>');
  });

  it("one plain line for a quote or the rail", () => {
    assert.equal(plainLine("**Pushed** `abc`\n\n- one\n```\ncode\n```"), "Pushed abc - one code");
    assert.equal(plainLine("x".repeat(200), 10), `${"x".repeat(9)}…`);
  });
});

describe("chief chat: proposed commands", () => {
  const cmd = (s: string) => commandOfLine(inlines(s));
  it("a line that is only one code span of a command, or a colon then one at the end", () => {
    assert.equal(cmd("`sudo systemctl restart muse-local`"), "sudo systemctl restart muse-local");
    assert.equal(cmd("  `npm test`  "), "npm test");
    assert.equal(cmd("typed by you: `sudo systemctl restart muse-local`"), "sudo systemctl restart muse-local");
  });
  it("not code inside a sentence, a lone word or file name, two spans, bold, empty", () => {
    assert.equal(cmd("Edit `src/a.ts` and run it"), null);
    assert.equal(cmd("run it with `npm test`"), null);
    assert.equal(cmd("`src/a.ts`"), null);
    assert.equal(cmd("`ls`"), null);
    assert.equal(cmd("`npm test` and `npm run lint`"), null);
    assert.equal(cmd("see `a b`: `npm test`"), null);
    assert.equal(cmd("**done:** `npm test`"), null);
    assert.equal(cmd("plain"), null);
    assert.equal(commandOfLine([]), null);
  });
  it("copy text drops a leading $ per line and the trailing newline", () => {
    assert.equal(copyTextOf("$ cd /opt\n$ npm test\n"), "cd /opt\nnpm test");
    assert.equal(copyTextOf("echo $HOME\n  $ ls -l"), "echo $HOME\n  ls -l");
    assert.equal(copyTextOf("\n"), "");
  });
  it("renders a button for a block and a command line, none in a sentence", () => {
    const n = (t: string) => (html(t).match(/chf-copy"/g) ?? []).length;
    assert.equal(n("```\n$ a\n$ b\n```"), 1);
    assert.equal(n("One command:\n`sudo systemctl restart x`"), 1);
    assert.equal(n("- typed by you: `sudo reboot now`\n- `x.ts`"), 1);
    assert.equal(n("Edit `a.ts` then `npm test` please"), 0);
  });
});

describe("mentions of files (T-983)", () => {
  it("picks out @path and @\"a path\" as marks, as typed", () => {
    assert.deepEqual(inlines("read @src/a.ts, then @\"my docs/b c.md\" ok"), [
      { t: "text", v: "read " },
      { t: "mention", v: "@src/a.ts", path: "src/a.ts" },
      { t: "text", v: ", then " },
      { t: "mention", v: '@"my docs/b c.md"', path: "my docs/b c.md" },
      { t: "text", v: " ok" },
    ]);
  });
  it("is not one in an e-mail address or inside code", () => {
    assert.deepEqual(inlines("mail me@x.com"), [{ t: "text", v: "mail me@x.com" }]);
    assert.deepEqual(inlines("`@src/a.ts`"), [{ t: "code", v: "@src/a.ts" }]);
    assert.equal(parseLight("```\n@a.ts\n```")[0].t, "pre");
  });
  it("draws as plain text where the page has not found the file: the same characters, never HTML", () => {
    const html = renderToStaticMarkup(createElement(LightText, { text: "see @src/<b>x</b>.ts and @a.ts" }));
    assert.match(html, /see @src\/&lt;b&gt;x&lt;\/b&gt;\.ts and @a\.ts/);
    assert.doesNotMatch(html, /<a |mn-chip/);
  });
  it("keeps bold and mentions together, and plainLine as before", () => {
    assert.deepEqual(inlines("**bold** @a.ts").map((x) => x.t), ["b", "text", "mention"]);
    assert.equal(plainLine("see @a.ts now"), "see @a.ts now");
  });
});
