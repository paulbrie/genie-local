// The pure parts: cleaning untrusted text, finding what waits for the owner, the transcript as turns, the team as a
// tree, the layout for a size, reading a Claude Code screen.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { clean, cleanLine, redact, safe } from "./clean.ts";
import { stepOf, turnsOf } from "./conversation.ts";
import { layoutFor } from "./layout.ts";
import type { Agent, Turn } from "./model.ts";
import { answeredBy, answerPrefix, askedQuestions, listedQuestions, openQuestions } from "./questions.ts";
import { promptLines, screenState } from "./screen.ts";
import { finished, liveTree } from "./team.ts";
import { contrast, DARK, LIGHT, paletteFor } from "./theme.ts";

describe("clean", () => {
  it("takes out every escape a terminal would act on", () => {
    const evil = [
      "a\x1b[2Jb", // CSI: clear the screen
      "c\x1b]52;c;cHduZWQ=\x07d", // OSC 52: write the clipboard
      "e\x1b]8;;https://evil\x1b\\f", // OSC 8 link
      "g\x1bP+q544e\x1b\\h", // DCS
      "i\x1b_Gf=100;AAAA\x1b\\j", // APC: kitty graphics
      "k\x9b31ml", // 8-bit CSI
      "m\x9d0;title\x07n", // 8-bit OSC
      "o\x1bcp", // RIS: reset the terminal
      "q\x07\x08\x00r", // BEL, BS, NUL
      "s‮evil‬t", // bidi override
    ].join(" ");
    const out = clean(evil);
    assert.equal(out, "ab cd ef gh ij kl mn op qr sevilt");
    assert.doesNotMatch(out, /[\x00-\x08\x0b-\x1f\x7f-\x9f‪-‮⁦-⁩]/);
  });

  it("keeps line breaks and turns tabs and CRLF into plain text", () => {
    assert.equal(clean("a\r\nb\tc\rd"), "a\nb  c\nd");
    assert.equal(cleanLine("  a\n\n b  "), "a b");
  });

  it("an unterminated sequence takes nothing after it to the terminal", () => {
    assert.equal(clean("ok \x1b]52;c;AAAA"), "ok ");
  });

  it("masks what looks like a credential", () => {
    const s = redact(
      "key sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345 gh ghp_abcdefghijklmnopqrstuvwxyz0123456789 ADMIN_PASSWORD=hunter2hunter https://user:pa55word@example.com/x Authorization: Bearer abc.def.ghi",
    );
    assert.doesNotMatch(s, /abcdefghijklmnopqrstuvwxyz012345|ghp_abcdef|hunter2hunter|pa55word|Bearer abc/);
    assert.match(safe("plain words stay"), /plain words stay/);
  });
});

const cosTurn = (id: string, text: string, at = 1000, over: Partial<Turn> = {}): Turn => ({ id, role: "cos", at, parts: [{ kind: "text", text }], rev: 1, ...over });
const ownerTurn = (id: string, text: string, at = 500): Turn => ({ id, role: "owner", at, parts: [{ kind: "text", text }], rev: 1 });

describe("questions", () => {
  it("reads a list under a 'Waiting for you' line, in its forms", () => {
    for (const head of ["**Waiting for you**", "## Waiting for you", "Waiting for you:", "**Needs your call:**", "Your call:"]) {
      const qs = listedQuestions(`Done.\n\n${head}\n\n1. Ship it flagged,\n   or wait?\n2. May I email them?\n\nThat's all.`);
      assert.deepEqual(qs, ["Ship it flagged, or wait?", "May I email them?"], head);
    }
    assert.equal(listedQuestions("1. a list\n2. with no header"), null);
  });

  it("finds questions asked in prose, not in code, quotes or tables", () => {
    const qs = askedQuestions("I checked. Should I push it now?\n\n```\nwhy?\n```\n> Is this quoted?\n\n| a? | b |\n|---|---|\n\nOr wait until Monday?");
    assert.deepEqual(qs, ["Should I push it now?", "Or wait until Monday?"]);
  });

  it("keeps the latest list until answered here; prose questions until the owner speaks", () => {
    const turns = [ownerTurn("o1", "go", 100), cosTurn("c1", "**Waiting for you**\n\n1. A or B?", 200), cosTurn("c2", "Also, shall I commit?", 300)];
    const open = openQuestions(turns, new Set(), 400);
    assert.deepEqual(
      open.map((q) => q.text),
      ["A or B?", "shall I commit?"].map((t) => (t === "shall I commit?" ? "Also, shall I commit?" : t)),
    );
    const later = openQuestions([...turns, ownerTurn("o2", "unrelated", 500)], new Set(), 600);
    assert.deepEqual(
      later.map((q) => q.text),
      ["A or B?"],
      "the list stays; the prose question is settled by the owner's message",
    );
    const answered = answeredBy(`${answerPrefix(later[0])}A`, later);
    assert.deepEqual(answered, [later[0].id]);
    assert.deepEqual(openQuestions(turns, new Set(answered), 600).map((q) => q.text), ["Also, shall I commit?"]);
  });

  it("drops questions older than a day, and none while a reply is still being written", () => {
    const turns = [cosTurn("c1", "Shall I?", 0)];
    assert.equal(openQuestions(turns, new Set(), 25 * 3600_000).length, 0);
    assert.equal(openQuestions([cosTurn("c1", "Shall I?", 0, { streaming: true })], new Set(), 10).length, 0);
  });
});

describe("the transcript as turns", () => {
  it("groups the chief of staff's words and steps, keeps the owner's words, drops the CLI's notes", () => {
    const turns = turnsOf([
      { uuid: "u1", role: "user", timestamp: "2026-12-17T10:00:00Z", blocks: [{ kind: "text", text: "Fix the \x1b[31mboard\x1b[0m<system-reminder>secret</system-reminder>" }] },
      { uuid: "a1", role: "assistant", timestamp: "2026-12-17T10:00:05Z", blocks: [{ kind: "thinking", text: "hmm" }, { kind: "text", text: "On it." }] },
      { uuid: "a2", role: "assistant", timestamp: "2026-12-17T10:00:06Z", blocks: [{ kind: "tool_use", name: "Agent", text: JSON.stringify({ description: "Fix the board", model: "sonnet", prompt: "long brief" }) }] },
      { uuid: "u2", role: "user", timestamp: "2026-12-17T10:00:07Z", blocks: [{ kind: "tool_result", text: "agentId: x" }] },
      { uuid: "a3", role: "assistant", timestamp: "2026-12-17T10:09:00Z", blocks: [{ kind: "text", text: "Fixed." }] },
      { uuid: "u3", role: "user", timestamp: "2026-12-17T10:10:00Z", blocks: [{ kind: "text", text: "<command-name>/model</command-name><command-args>opus</command-args>" }] },
    ]);
    assert.equal(turns.length, 3);
    assert.deepEqual(turns[0].parts, [{ kind: "text", text: "Fix the board" }]);
    assert.equal(turns[1].role, "cos");
    assert.deepEqual(
      turns[1].parts.map((p) => p.kind),
      ["text", "steps", "text"],
    );
    assert.deepEqual(turns[1].parts[1], { kind: "steps", steps: [{ tool: "Agent", text: "Fix the board (sonnet)" }] });
    // a command the owner ran in its terminal is a note, not words of theirs
    assert.equal(turns[2].role, "note");
    assert.deepEqual(turns[2].note, { kind: "command", title: "/model opus", body: null });
  });

  it("says what a tool call is about in a few words", () => {
    assert.deepEqual(stepOf("Bash", JSON.stringify({ command: "npm test\nmore", description: "Run the tests" })), { tool: "Bash", text: "Run the tests" });
    assert.deepEqual(stepOf("Read", JSON.stringify({ file_path: "/a/b.ts" })), { tool: "Read", text: "/a/b.ts" });
    assert.deepEqual(stepOf("mcp__local-genie__list_tasks", JSON.stringify({ project: "admin" })), { tool: "local-genie list_tasks", text: "admin" });
  });
});

const agent = (id: string, over: Partial<Agent> = {}): Agent => ({
  id,
  title: id,
  name: id,
  family: "opus",
  role: "worker",
  state: "running",
  startedAt: 1,
  lastAt: 1,
  durationMs: 0,
  doing: null,
  parent: null,
  toolCalls: 0,
  context: 0,
  ...over,
});

describe("the team", () => {
  it("is a tree: advisors first, helpers under who started them, loops and lost parents at the top", () => {
    const lines = liveTree([
      agent("w1", { startedAt: 1 }),
      agent("adv", { role: "advisor", startedAt: 5 }),
      agent("h1", { parent: "w1", startedAt: 2 }),
      agent("h2", { parent: "h1", startedAt: 3 }),
      agent("lost", { parent: "gone", startedAt: 4 }),
      agent("x", { parent: "y", startedAt: 6 }),
      agent("y", { parent: "x", startedAt: 7 }),
      agent("done", { state: "done" }),
    ]);
    const ids = lines.map((l) => l.agent.id);
    assert.equal(ids[0], "adv");
    assert.ok(ids.indexOf("h1") === ids.indexOf("w1") + 1 && ids.indexOf("h2") === ids.indexOf("h1") + 1);
    assert.ok(ids.includes("lost") && ids.includes("x") && ids.includes("y"));
    assert.ok(!ids.includes("done"));
    assert.equal(lines.find((l) => l.agent.id === "h2")!.depth, 2);
    assert.deepEqual(
      finished([agent("a", { state: "done", lastAt: 1 }), agent("b", { state: "failed", lastAt: 2 })]).map((a) => a.id),
      ["b", "a"],
    );
  });
});

describe("the layout", () => {
  it("is wide at 200x55, two columns at 100x30, tabs at 45", () => {
    const wide = layoutFor(200, 55);
    assert.equal(wide.mode, "wide");
    assert.ok(wide.rail && wide.body.gutter > 0 && wide.body.columns <= 100);
    assert.ok(wide.body.x + wide.body.columns + 2 <= wide.rail.x, "the column, its scroll bar, then the rail");
    const mid = layoutFor(100, 30);
    assert.equal(mid.mode, "mid");
    assert.ok(mid.rail && mid.rail.columns >= 30);
    const narrow = layoutFor(45, 40);
    assert.equal(narrow.mode, "narrow");
    assert.equal(narrow.rail, null);
    assert.ok(narrow.tabs);
  });
});

describe("a Claude Code screen", () => {
  const prompt = "╭────────────────╮\n│ Bash command    │\n│  rm -rf build   │\n╰────────────────╯\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n";
  it("tells working, a choice, and ready apart", () => {
    assert.equal(screenState("✻ Thinking… (esc to interrupt)"), "working");
    assert.equal(screenState(prompt), "prompt");
    assert.equal(screenState("> \n  ? for shortcuts"), "ready");
    assert.equal(screenState("\x1b[1m❯\x1b[0m 1. Yes"), "prompt", "after its colours are taken out");
  });
  it("gives the choice's lines", () => {
    const lines = promptLines(prompt);
    assert.ok(lines.includes("Do you want to proceed?"));
    assert.ok(lines.includes("❯ 1. Yes"));
  });
});

describe("colours", () => {
  it("text is legible on both pages", () => {
    for (const p of [DARK, LIGHT]) {
      assert.ok(contrast(p.text, p.bg) >= 7, "body text");
      assert.ok(contrast(p.dim, p.bg) >= 4.5, "dim text");
      assert.ok(contrast(p.faint, p.bg) >= 3, "faint text");
      assert.ok(contrast(p.warn, p.warnBg) >= 3, "the questions' band");
      for (const f of Object.values(p.family)) assert.ok(contrast(f, p.bg) >= 3, "a model's colour");
    }
  });
  it("auto follows the terminal's background", () => {
    assert.equal(paletteFor("auto", "#ffffff").dark, false);
    assert.equal(paletteFor("auto", "#101010").dark, true);
    assert.equal(paletteFor("auto", null).dark, true);
    assert.equal(paletteFor("light", "#000000").dark, false);
  });
});
