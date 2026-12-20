// The pure parts: cleaning untrusted text, finding what waits for the owner, the transcript as turns, the team as a
// tree, the layout for a size, reading a Claude Code screen.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { clean, cleanLine, redact, safe } from "./clean.ts";
import { stepOf, turnsOf } from "./conversation.ts";
import { layoutFor, stackFor } from "./layout.ts";
import type { Agent, Turn } from "./model.ts";
import { answeredBy, answerPrefix, askedIn, askedQuestions, listedQuestions, markAnswered, openQuestions, questionId, sameQuestion, trackQuestions } from "./questions.ts";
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
      "key sk-" + "ant-api03-abcdefghijklmnopqrstuvwxyz012345 gh gh" + "p_abcdefghijklmnopqrstuvwxyz0123456789 ADMIN_PASSWORD=hunter2hunter https://user:" + "pa55word@example.com/x Authorization: Bearer abc.def.ghi",
    );
    assert.doesNotMatch(s, /abcdefghijklmnopqrstuvwxyz012345|ghp_abcdef|hunter2hunter|pa55word|Bearer abc/);
    assert.match(safe("plain words stay"), /plain words stay/);
  });
});

const cosTurn = (id: string, text: string, at = 1000, over: Partial<Turn> = {}): Turn => ({ id, role: "cos", at, parts: [{ kind: "text", text }], rev: 1, ...over });
const ownerTurn = (id: string, text: string, at = 500): Turn => ({ id, role: "owner", at, parts: [{ kind: "text", text }], rev: 1 });
const open = (turns: Turn[], now = 10_000, settled: Set<string> = new Set()) => openQuestions(turns, settled, now).map((q) => q.text);

describe("questions", () => {
  it("reads a list under a 'Waiting for you' line, in its forms", () => {
    for (const head of ["**Waiting for you**", "## Waiting for you", "Waiting for you:", "**Needs your call:**", "Your call:", "## What I need from you", "**Still open:**"]) {
      const qs = listedQuestions(`Done.\n\n${head}\n\n1. Ship it flagged,\n   or wait?\n2. May I email them?\n\nThat's all.`);
      assert.deepEqual(qs, ["Ship it flagged, or wait?", "May I email them?"], head);
    }
    assert.equal(listedQuestions("1. a list\n2. with no header"), null);
  });

  it("finds questions asked in prose, not in code, quotes or tables", () => {
    const qs = askedQuestions("I checked. Should I push it now?\n\n```\nwhy?\n```\n> Is this quoted?\n\n| a? | b |\n|---|---|\n\nOr wait until Monday?");
    assert.deepEqual(qs, ["Should I push it now?", "Or wait until Monday?"]);
  });

  it("keeps what it asks for the owner, through later messages and other answers, until that one is answered", () => {
    // as the chief of staff asked on 2026-12-18: a list, and a question that ends its message
    const turns = [
      ownerTurn("o1", "go", 100),
      cosTurn("c1", "Fixed, written.\n\n## What I need from you\n\n- Which Google Cloud project should it use?\n- Where does it run in production?\n\nShall I commit the fix and push it to armata's main?", 200),
    ];
    assert.deepEqual(open(turns), ["Which Google Cloud project should it use?", "Where does it run in production?", "Shall I commit the fix and push it to armata's main?"]);
    const later = [
      ...turns,
      ownerTurn("o2", "About “Which Google Cloud project should it use?”: teleport", 300),
      cosTurn("c2", "Noted: teleport. Still open on that ticket: where does it run in production? That decides the key.", 310),
      ownerTurn("o3", "About “Still open on that ticket: where does it run in production?”: vercel", 400),
      cosTurn("c3", "Noted, vercel.", 410),
      ownerTurn("o4", "and the tests too", 500),
      cosTurn("c4", "Running them.", 510),
    ];
    assert.deepEqual(open(later), ["Shall I commit the fix and push it to armata's main?"], "the answered two go, the third stays through four more messages");
    const done = [...later, ownerTurn("o5", "About “Shall I commit the fix and push it to armata's main?”: yes", 600)];
    assert.deepEqual(open(done), []);
  });

  it("an answer that quotes the lead-in, cut short, closes the question as listed without it", () => {
    const ask = cosTurn("lead1", "Checked.\n\nOne open question from before: of the two acccess tickets on Google's credentials, should I keep #957 or #963?", 200);
    assert.deepEqual(open([ask]), ["Of the two acccess tickets on Google's credentials, should I keep #957 or #963?"]);
    const answer = ownerTurn("o1", "About “One open question from before: of the two acccess tickets on Google's credentials, should…”: I solved it, marked it as done", 300);
    assert.deepEqual(open([ask, answer]), []);
    // the same quote without its lead-in, cut, and the whole sentence uncut
    assert.deepEqual(open([ask, ownerTurn("o2", "About “Of the two acccess tickets on Google's credentials, should…”: done", 300)]), []);
    assert.deepEqual(open([ask, ownerTurn("o3", "About “One open question from before: of the two acccess tickets on Google's credentials, should I keep #957 or #963?”: done", 300)]), []);
  });

  it("a short or unrelated quote does not close a question", () => {
    const ask = cosTurn("short1", "Fixed.\n\nShall I commit the fix and push it to armata's main?\n\nShall I commit the notes and push them to genie-local's main?", 200);
    const both = ["Shall I commit the fix and push it to armata's main?", "Shall I commit the notes and push them to genie-local's main?"];
    assert.deepEqual(open([ask]), both);
    for (const q of ["Shall I…", "Shall I commit…", "Which sho…"]) assert.deepEqual(open([ask, ownerTurn("o", `About “${q}”: yes`, 300)]), both, q);
    // two questions fit a cut quote of 34 characters: none closes; a specific one closes only its own
    assert.deepEqual(open([ask, ownerTurn("o", "About “Shall I commit the fix and push…”: yes", 300)]), [both[1]]);
    assert.deepEqual(open([ask, ownerTurn("o", "About “Shall I commit the…”: yes", 300)]), both);
  });

  it("a question in passing goes when the owner next writes; one that ends a message or stands on its own stays", () => {
    const text = "I checked the cache. Was it the culprit? No: the link provider was.\n\nWhich should I keep, #957 or #963?\n\nThe tests pass.";
    assert.deepEqual(
      askedIn(text).map((a) => [a.text, a.kept]),
      [
        ["Was it the culprit?", false],
        ["Which should I keep, #957 or #963?", true],
      ],
    );
    assert.deepEqual(askedIn("Done. Want me to deploy it?").map((a) => a.kept), [true], "the last paragraph");
    assert.deepEqual(askedIn("## Why did it freeze?\n\nThe link provider looped.").map((a) => a.kept), [false], "a heading is a title");
    const turns = [ownerTurn("o1", "go", 100), cosTurn("c1", text, 200)];
    // (within a message, what's kept first)
    assert.deepEqual(open(turns), ["Which should I keep, #957 or #963?", "Was it the culprit?"]);
    assert.deepEqual(open([...turns, ownerTurn("o2", "thanks", 300)]), ["Which should I keep, #957 or #963?"]);
  });

  it("lists a question asked again once, in its latest words and its first place; a different name or number is another", () => {
    assert.ok(sameQuestion("Shall I commit the fix and push it to armata's main?", "shall i commit the fix, and push it to Armata's main?"));
    assert.ok(sameQuestion("Shall I commit the fix and push it to armata's main?", "Shall I commit the fix and push it to armata's main, so production deploys it and the battles restart?"));
    assert.ok(sameQuestion("Shall I commit and push it to main?", "Should I commit and push it to main now?"));
    assert.ok(!sameQuestion("Shall I commit the fix and push it to armata's main?", "Shall I commit the fix and push it to genie-local's main?"));
    assert.ok(!sameQuestion("Shall I close ticket 52 now?", "Shall I close ticket 53 now?"));
    assert.ok(!sameQuestion("Shall I push?", "Shall I push the payroll fix?"), "too few words to tell");
    assert.deepEqual(askedIn("Still open on that ticket: where does it run in production?").map((a) => a.text), ["Where does it run in production?"], "a lead-in that only says it's asked again");
    const turns = [
      ownerTurn("o1", "go", 100),
      cosTurn("c1", "May I email the customer?\n\nShall I commit the fix and push it to armata's main?", 200),
      ownerTurn("o2", "About “May I email the customer?”: yes", 300),
      cosTurn("c2", "Sent.\n\nShall I commit the fix and push it to armata's main, so production deploys it?", 400),
      cosTurn("c3", "Shall I commit the fix and push it to armata's main, so production deploys it?", 500),
      cosTurn("c4", "Also: shall I commit the fix and push it to genie-local's main?", 600),
    ];
    const qs = openQuestions(turns, new Set(), 10_000);
    assert.deepEqual(
      qs.map((q) => q.text),
      ["Shall I commit the fix and push it to armata's main, so production deploys it?", "Shall I commit the fix and push it to genie-local's main?"],
    );
    assert.equal(qs[0].id, questionId("Shall I commit the fix and push it to armata's main?"), "its first wording's id: the pick stays on it");
    assert.equal(qs[0].at, 200);
    // an answer to its first wording answers it in every wording
    assert.deepEqual(open([...turns, ownerTurn("o3", "About “Shall I commit the fix and push it to armata's main?”: yes", 700)]), ["Shall I commit the fix and push it to genie-local's main?"]);
  });

  it("dismissed in one wording, it stays dismissed in another", () => {
    const turns = [cosTurn("c1", "Shall I commit the fix and push it to armata's main?", 200), cosTurn("c2", "Shall I commit the fix and push it to armata's main, so production deploys it?", 300)];
    assert.deepEqual(open(turns, 10_000, new Set([questionId("Shall I commit the fix and push it to armata's main?")])), []);
  });

  it("asked again in a message begun after its answer, it is open again; re-listed in the one being written then, it isn't", () => {
    const ask = cosTurn("c1", "Shall I commit it and push it to main?", 200);
    const answer = ownerTurn("o1", "About “Shall I commit it and push it to main?”: not yet", 300);
    // the reply under way when the answer came (begun at 250) still lists it: answered
    assert.deepEqual(open([ask, cosTurn("c2", "Tests pass.\n\n**Waiting for you**\n\n1. Shall I commit it and push it to main?", 250), answer]), []);
    // a later message asks it again: open
    assert.deepEqual(open([ask, answer, cosTurn("c3", "The next fix is ready. Shall I commit it and push it to main?", 900)]), ["Shall I commit it and push it to main?"]);
  });

  it("keeps a question once its message is past the transcript's window, and between runs", () => {
    const turns = [ownerTurn("o1", "go", 100), cosTurn("c1", "Shall I deploy the admin tonight?", 200)];
    const kept = trackQuestions(turns, []);
    const now = [ownerTurn("o9", "About “Something else entirely?”: no", 5000), cosTurn("c9", "Fine.", 5100)];
    assert.deepEqual(openQuestions(now, new Set(), 10_000, trackQuestions(now, kept)).map((q) => q.text), ["Shall I deploy the admin tonight?"]);
    assert.equal(trackQuestions(turns, kept), kept, "nothing new: the same list");
    // answered from here before the transcript shows it
    const answered = markAnswered(kept, openQuestions(turns, new Set(), 10_000, kept), 300);
    assert.deepEqual(openQuestions(turns, new Set(), 10_000, answered), []);
  });

  it("shows what a message still being written asks, and keeps it once it is finished; none while words arrive", () => {
    const turns = [ownerTurn("o1", "go", 100), cosTurn("c1", "Halfway. Is the cache the culprit? Let me check.", 200)];
    assert.deepEqual(trackQuestions(turns, [], { done: false }), [], "at work: not kept yet");
    assert.deepEqual(openQuestions(turns, new Set(), 300, undefined, { done: false }).map((q) => q.kept), [false], "but shown");
    assert.deepEqual(openQuestions(turns, new Set(), 300).map((q) => q.kept), [true], "finished: kept");
    assert.equal(openQuestions([cosTurn("c1", "Shall I?", 0, { streaming: true })], new Set(), 10).length, 0);
  });

  it("drops questions asked in passing after a day; a kept one stays", () => {
    const turns = [cosTurn("c1", "Was it the cache? No.\n\nDone.", 0), cosTurn("c2", "Shall I push it?", 0)];
    assert.deepEqual(openQuestions(turns, new Set(), 25 * 3600_000).map((q) => q.text), ["Shall I push it?"]);
  });
});

describe("the rows over the composer", () => {
  it("each block gets what it wants while the conversation keeps its few rows", () => {
    assert.deepEqual(stackFor(21, { prompt: 0, asks: 4, working: true }, 4), { prompt: 0, asks: 4, working: 1, convo: 13 });
  });

  it("short of rows: working goes first, then the questions to one, the conversation; one question row stays", () => {
    assert.deepEqual(stackFor(11, { prompt: 0, asks: 4, working: true }, 4), { prompt: 0, asks: 4, working: 0, convo: 5 });
    assert.deepEqual(stackFor(11, { prompt: 7, asks: 4, working: false }, 4), { prompt: 3, asks: 1, working: 0, convo: 4 });
    assert.deepEqual(stackFor(8, { prompt: 6, asks: 2, working: false }, 4), { prompt: 3, asks: 1, working: 0, convo: 1 }, "the choice before the conversation");
    assert.deepEqual(stackFor(4, { prompt: 7, asks: 4, working: true }, 4), { prompt: 0, asks: 1, working: 0, convo: 1 });
    for (let room = 2; room < 40; room++) {
      for (const prompt of [0, 5, 10]) {
        const s = stackFor(room, { prompt, asks: 7, working: true }, 4);
        assert.ok(s.asks >= 1, `a question row at ${room}`);
        const used = (s.prompt ? s.prompt + 1 : 0) + s.asks + 1 + (s.working ? 2 : 0) + s.convo + 1;
        assert.ok(used <= room + 1, `fits at ${room}: ${JSON.stringify(s)}`);
      }
    }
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
