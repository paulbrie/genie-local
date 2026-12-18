// The app on a screen of its own (tui's createTestApp): keys, the composer, answering a question, the sizes, and that
// nothing is sent but what was typed and submitted with Enter.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createTestApp } from "tui";

import { createCosApp } from "./app.ts";
import type { Agent, Snapshot, Source, Turn } from "./model.ts";
import { emptyBox, emptyTickets } from "./model.ts";
import { createDemoSource } from "./sources/demo.ts";
import { memoryStore } from "./store.ts";

const T0 = Date.parse("2026-12-17T10:00:00Z");
const MIN = 60_000;

const turn = (id: string, role: Turn["role"], text: string, at: number): Turn => ({ id, role, at, parts: [{ kind: "text", text }], rev: 1 });

const QUESTIONS = turn(
  "c2",
  "cos",
  "Two things are yours.\n\n**Waiting for you**\n\n1. Ship Friday's demo flagged, or wait for Monday?\n2. May I email the customer for a PDF?\n",
  T0 - 2 * MIN,
);

const agent = (id: string, over: Partial<Agent> = {}): Agent => ({
  id,
  title: `Agent ${id}`,
  name: `Agent ${id}`,
  family: "opus",
  role: "worker",
  state: "running",
  startedAt: T0 - 10 * MIN,
  lastAt: T0 - MIN,
  durationMs: 9 * MIN,
  doing: `doing ${id}`,
  parent: null,
  toolCalls: 3,
  context: 1000,
  ...over,
});

function fakeSource(over: Partial<Snapshot> = {}) {
  const sent: string[] = [];
  let snap: Snapshot = {
    mode: "live",
    cos: { name: "Chief of Staff", status: "ready", since: T0 - MIN, background: null, prompt: null },
    turns: [turn("o1", "owner", "Where's payroll?", T0 - 5 * MIN), QUESTIONS],
    agents: [agent("a1"), agent("a2", { family: "haiku", parent: "a1" }), agent("f1", { state: "done", lastAt: T0 - 3 * MIN })],
    tickets: { ...emptyTickets(), known: true, open: 4, inProgress: [{ id: 52, project: "evo", title: "Payroll import", status: "in_progress", assignee: null, at: null }] },
    box: { ...emptyBox(), known: true, memTotal: 32 * 1024 ** 3, memAvailable: 17 * 1024 ** 3, cpu: [0.1, 0.2], cores: 16, load: 1.2 },
    conn: { state: "ok", message: null, at: T0 },
    missing: { conversation: null, team: null, tickets: null, box: null },
    rev: 1,
    ...over,
  };
  let changed = () => {};
  let result: { ok: true } | { ok: false; reason: string } = { ok: true };
  const source: Source = {
    mode: "live",
    multiline: true,
    target: "the test",
    snapshot: () => snap,
    start(cb) {
      changed = cb;
    },
    stop() {},
    async send(text) {
      sent.push(text);
      return result;
    },
    async story(id) {
      return { lines: [`story of ${id}`], now: "now line", note: "", brief: "the brief", report: null, steps: [] };
    },
  };
  return {
    source,
    sent,
    set(p: Partial<Snapshot>) {
      snap = { ...snap, ...p, rev: snap.rev + 1 };
      changed();
    },
    refuse(reason: string) {
      result = { ok: false, reason };
    },
  };
}

function setup(columns = 200, rows = 55, over: Partial<Snapshot> = {}, cfg: Partial<Parameters<typeof createCosApp>[0]> = {}) {
  const fake = fakeSource(over);
  const store = memoryStore();
  const writes: string[] = [];
  let quit = false;
  const cos = createCosApp({ source: fake.source, now: () => T0, timers: false, theme: "dark", store, write: (s) => writes.push(s), bell: true, onQuit: () => (quit = true), ...cfg });
  const app = createTestApp({ columns, rows, view: cos.view, keys: cos.keys, mouse: { motion: false } });
  cos.attach({ redraw: () => app.frame.redraw(), focus: (id) => app.focus(id) });
  app.settle();
  return { app, cos, fake, store, writes, quit: () => quit };
}

const flush = () => new Promise((r) => setImmediate(r));
const text = (app: ReturnType<typeof createTestApp>) => app.screen().join("\n");

describe("the screen", () => {
  for (const [c, r] of [
    [200, 55],
    [100, 30],
    [45, 30],
  ] as const) {
    it(`draws at ${c}x${r} with nothing past the edge`, () => {
      const { app } = setup(c, r);
      const lines = app.screen();
      assert.equal(lines.length, r);
      for (const l of lines) assert.ok([...l].length <= c, `too long: ${l}`);
      const s = lines.join("\n");
      assert.match(s, c < 84 ? /CoS/ : /Chief of Staff/);
      assert.match(s, /WAITING FOR YOU · 2/);
      if (c >= 84) assert.match(s, /TEAM/);
      else assert.match(s, /Chat\s+Team 2\s+Asks 2/);
    });
  }

  it("follows a resize, both ways", () => {
    const { app } = setup(200, 55);
    app.resize(45, 30);
    app.settle();
    assert.match(text(app), /Chat\s+Team/);
    app.resize(100, 30);
    app.settle();
    assert.doesNotMatch(text(app), /Chat\s+Team/);
    assert.match(text(app), /TEAM/);
    app.resize(30, 12);
    app.settle();
    assert.equal(app.screen().length, 12);
  });

  it("shows a running agent under its parent", () => {
    const { app } = setup(200, 55);
    const s = app.screen();
    const a1 = s.findIndex((l) => l.includes("◑ Agent a1"));
    const a2 = s.findIndex((l) => l.includes("◑ Agent a2"));
    assert.ok(a1 > 0 && a2 > a1, "a2 under a1");
    assert.match(s[a2], /└─/);
    assert.match(text(app), /FINISHED/);
  });

  it("draws no escape sequence a source let through", () => {
    const { app, fake } = setup(100, 30);
    fake.set({ turns: [turn("x", "cos", "evil \x1b]52;c;aGk=\x07 and \x1b[2J clear ‮ reversed \x9b31m", T0)] });
    app.settle();
    const s = text(app);
    assert.match(s, /evil and clear reversed/);
    for (let y = 0; y < 30; y++) for (let x = 0; x < 100; x++) assert.doesNotMatch(app.cell(x, y).text, /[\x00-\x1f\x7f-\x9f‮]/);
  });
});

describe("the composer", () => {
  it("sends nothing while typing, and exactly what was typed on Enter", async () => {
    const { app, fake } = setup();
    app.type("Hello there");
    await flush();
    assert.deepEqual(fake.sent, []);
    app.press("enter");
    await flush();
    assert.deepEqual(fake.sent, ["Hello there"]);
    app.settle();
    assert.doesNotMatch(app.screen().slice(-6).join("\n"), /Hello there/, "the composer is empty again");
  });

  it("keeps line breaks: shift+enter and alt+enter add a line, Enter sends", async () => {
    const { app, fake } = setup();
    app.type("one");
    app.press("shift+enter");
    app.type("two");
    app.press("alt+enter");
    app.type("three");
    await flush();
    assert.deepEqual(fake.sent, []);
    app.press("enter");
    await flush();
    assert.deepEqual(fake.sent, ["one\ntwo\nthree"]);
  });

  it("a line ending in a backslash goes on to the next on Enter, as in Claude Code", async () => {
    const { app, fake } = setup();
    app.type("first\\");
    app.press("enter");
    app.type("second");
    await flush();
    assert.deepEqual(fake.sent, []);
    app.press("enter");
    await flush();
    assert.deepEqual(fake.sent, ["first\nsecond"]);
  });

  it("never sends a paste, even one with line breaks or a carriage return in it", async () => {
    const { app, fake } = setup();
    app.input("\x1b[200~first line\nsecond line\r\nthird\r\x1b[201~");
    app.settle();
    await flush();
    assert.deepEqual(fake.sent, []);
    assert.match(text(app), /first line/);
    app.press("enter");
    await flush();
    assert.equal(fake.sent.length, 1);
    assert.match(fake.sent[0], /^first line\nsecond line\nthird/);
  });

  it("sends nothing empty", async () => {
    const { app, fake } = setup();
    app.press("enter");
    app.type("   ");
    app.press("enter");
    await flush();
    assert.deepEqual(fake.sent, []);
  });

  it("brings back what was sent with Up, and the draft with Down", async () => {
    const { app } = setup();
    app.type("first");
    app.press("enter");
    await flush();
    app.type("second");
    app.press("enter");
    await flush();
    app.type("draft");
    app.press("up");
    app.settle();
    assert.match(text(app), /› second/);
    app.press("up");
    app.settle();
    assert.match(text(app), /› first/);
    app.press("down");
    app.press("down");
    app.settle();
    assert.match(text(app), /› draft/);
  });

  it("keeps the message when the source refuses it, and says why", async () => {
    const { app, fake } = setup();
    fake.refuse("the admin can't be reached");
    app.type("Keep me");
    app.press("enter");
    await flush();
    app.settle();
    const s = text(app);
    assert.match(s, /Not sent: the admin can't be reached/);
    assert.match(s, /› Keep me/);
  });

  it("ctrl+c clears a draft first, then quits", () => {
    const r = setup();
    r.app.type("draft");
    r.app.press("ctrl+c");
    r.app.settle();
    assert.equal(r.quit(), false);
    assert.doesNotMatch(text(r.app), /› draft/);
    r.app.press("ctrl+c");
    assert.equal(r.quit(), true);
  });
});

describe("a choice in its terminal", () => {
  const prompt = { name: "Chief of Staff", status: "prompt" as const, since: T0, background: null, prompt: ["Bash command", "  rm -rf build", "Do you want to proceed?", "❯ 1. Yes", "  2. No"] };

  it("is shown, and Enter doesn't send while it is there", async () => {
    const { app, fake } = setup(200, 55, { cos: prompt });
    assert.match(text(app), /WAITING ON A CHOICE IN ITS TERMINAL/);
    assert.match(text(app), /❯ 1\. Yes/);
    app.type("1");
    app.press("enter");
    await flush();
    assert.deepEqual(fake.sent, [], "a 1 typed here never answers the choice");
    app.settle();
    assert.match(text(app), /Not sent: it waits on that choice/);
    assert.match(text(app), /‖ 1/, "the message is kept");
  });

  it("lets the message go once the choice is gone", async () => {
    const { app, fake } = setup(100, 30, { cos: prompt });
    app.type("go on");
    app.press("enter");
    await flush();
    fake.set({ cos: { ...prompt, status: "ready", prompt: null } });
    app.settle();
    app.press("enter");
    await flush();
    assert.deepEqual(fake.sent, ["go on"]);
  });

  it("rings the bell and says so in the window's title", () => {
    const { app, fake, writes } = setup(100, 30);
    fake.set({ cos: prompt });
    app.settle();
    assert.ok(writes.includes("\x07"));
    assert.ok(writes.some((w) => w.startsWith("\x1b]2;▲ 3 waiting")));
  });
});

describe("questions", () => {
  it("alt+2 starts the answer in the composer; Enter sends it and the question goes", async () => {
    const { app, fake, cos } = setup();
    assert.equal(cos.questions.length, 2);
    app.press("alt+2");
    app.settle();
    assert.match(text(app), /About “May I email the customer for a PDF\?”:/);
    await flush();
    assert.deepEqual(fake.sent, [], "starting an answer sends nothing");
    app.type("yes");
    app.press("enter");
    await flush();
    assert.deepEqual(fake.sent, ["About “May I email the customer for a PDF?”: yes"]);
    app.settle();
    assert.equal(cos.questions.length, 1);
    assert.match(text(app), /WAITING FOR YOU · 1/);
  });

  it("Tab reaches them; arrows pick, Enter answers, x dismisses", async () => {
    const { app, cos, fake } = setup();
    app.press("tab");
    assert.match(app.focused(), /^asks/);
    app.press("down");
    app.press("x");
    app.settle();
    assert.equal(cos.questions.length, 1);
    assert.match(cos.questions[0].text, /^Ship Friday/);
    app.press("enter");
    app.settle();
    assert.match(app.focused(), /^composer/);
    assert.match(text(app), /About “Ship Friday's demo flagged, or wait for Monday\?”:/);
    await flush();
    assert.deepEqual(fake.sent, []);
  });

  it("a click on one starts its answer", () => {
    const { app } = setup();
    const at = app.find("2  May I email");
    assert.ok(at);
    app.click(at.x + 4, at.y);
    app.settle();
    assert.match(text(app), /About “May I email/);
  });

  it("are all in the Asks tab on a phone", () => {
    const { app } = setup(45, 30);
    app.click(app.find("Asks")!.x, app.find("Asks")!.y);
    app.settle();
    const s = text(app);
    assert.match(s, /1 {2}Ship Friday's demo flagged/);
    assert.match(s, /2 {2}May I email the customer/);
    assert.match(app.focused(), /^asks/, "the tab's part has the keys");
    app.press("enter");
    app.settle();
    assert.match(text(app), /About “Ship Friday's demo flagged/);
  });
});

describe("questions stay on screen", () => {
  const SIX = turn("c6", "cos", `Six things.\n\n**Waiting for you**\n\n${[1, 2, 3, 4, 5, 6].map((i) => `${i}. Q${i}: shall I do the thing numbered ${i} today?`).join("\n")}\n`, T0 - 2 * MIN);
  const choice = { name: "Chief of Staff", status: "prompt" as const, since: T0, background: null, prompt: ["Bash command", "  rm -rf build", "  Clean the build", "Do you want to proceed?", "❯ 1. Yes", "  2. Yes, and don't ask again", "  3. No"] };

  it("through later messages and answers to the others, until answered or dismissed (x)", async () => {
    const commit = turn("c3", "cos", "Built and tested.\n\nShall I commit the payroll fix and push it to evoplayground's main?", T0 - MIN);
    const { app, cos, fake } = setup(200, 55, { turns: [turn("o1", "owner", "Where's payroll?", T0 - 5 * MIN), QUESTIONS, commit] });
    assert.equal(cos.questions.length, 3);
    app.press("alt+1");
    app.type("ship it flagged");
    app.press("enter");
    await flush();
    fake.set({ turns: [...fake.source.snapshot().turns, turn("o2", "owner", fake.sent[0], T0), turn("c4", "cos", "Noted: we ship it flagged.", T0 + MIN), turn("o3", "owner", "and the tests too", T0 + 2 * MIN), turn("c5", "cos", "Running them.", T0 + 3 * MIN)] });
    app.settle();
    assert.deepEqual(
      cos.questions.map((q) => q.text),
      ["May I email the customer for a PDF?", "Shall I commit the payroll fix and push it to evoplayground's main?"],
    );
    assert.match(text(app), /WAITING FOR YOU · 2/);
    assert.match(text(app), /Shall I commit the payroll fix/);
    // dismissed: gone, and asked again in other words it stays gone
    app.press("tab");
    app.press("down");
    app.press("x");
    app.settle();
    assert.deepEqual(cos.questions.map((q) => q.text), ["May I email the customer for a PDF?"]);
    fake.set({ turns: [...fake.source.snapshot().turns, turn("c7", "cos", "Tests pass. Shall I commit the payroll fix and push it to evoplayground's main now?", T0 + 4 * MIN)] });
    app.settle();
    assert.deepEqual(cos.questions.map((q) => q.text), ["May I email the customer for a PDF?"]);
  });

  it("while it works", () => {
    const { app, fake } = setup(100, 30);
    fake.set({ cos: { name: "Chief of Staff", status: "working", since: T0 - MIN, background: null, prompt: null } });
    app.settle();
    const s = text(app);
    assert.match(s, /WAITING FOR YOU · 2/);
    assert.match(s, /1 {2}Ship Friday's demo/);
    assert.match(s, /working/);
  });

  for (const [c, r] of [
    [45, 12],
    [45, 20],
    [60, 30],
    [84, 12],
    [100, 14],
    [100, 20],
    [149, 30],
    [150, 34],
    [235, 60],
    [235, 16],
  ] as const) {
    it(`at ${c}x${r}: at least one, and how many more, working or waiting on a choice`, () => {
      for (const cosNow of [undefined, choice, { ...choice, status: "working" as const, prompt: null }]) {
        const { app } = setup(c, r, { turns: [turn("o1", "owner", "go", T0 - 5 * MIN), SIX], ...(cosNow ? { cos: cosNow } : {}) });
        const lines = app.screen();
        for (const l of lines) assert.ok([...l].length <= c, `too long: ${l}`);
        const s = lines.join("\n");
        // in the questions' band (the conversation above shows some too)
        const band = lines.filter((l) => /▌.*Q\d: shall I/.test(l)).join("\n");
        const seen = [1, 2, 3, 4, 5, 6].filter((i) => band.includes(`Q${i}: shall I`));
        assert.ok(seen.length >= 1, `a question in sight at ${c}x${r} (${cosNow?.status ?? "ready"}):\n${s}`);
        if (seen.length < 6) assert.match(s, new RegExp(`\\+${6 - seen.length} (more|in Asks)`), `how many more at ${c}x${r} (${cosNow?.status ?? "ready"}):\n${s}`);
        // its band where there's room, else the top bar's words
        if (cosNow === choice) assert.match(s, /WAITING ON A CHOICE|waiting on a choice in its terminal/);
      }
    });
  }

  it("on a phone's Team tab, one row and how many more; its Asks tab, as many as fit", () => {
    const { app } = setup(45, 20, { turns: [turn("o1", "owner", "go", T0 - 5 * MIN), SIX] });
    app.click(app.find("Team")!.x, app.find("Team")!.y);
    app.settle();
    let s = text(app);
    assert.match(s, /▌ 1 {1,2}Q1: shall I do the thing/);
    assert.match(s, /\+5 more/);
    assert.match(s, /◑ Agent a1/, "the team is there");
    app.click(app.find("Asks 6")!.x, app.find("Asks 6")!.y);
    app.settle();
    s = text(app);
    assert.match(s, /1 {2}Q1: shall I do the thing/);
    assert.match(s, /\+\d more · ↑↓/);
    // the pick stays in sight
    for (let i = 0; i < 5; i++) app.press("down");
    app.settle();
    assert.match(text(app), /6 {2}Q6: shall I do the thing/);
  });

  it("in the demo: asked again in fewer words, listed once in its full words; one more at the end of a later reply", async () => {
    let t = T0;
    const demo = createDemoSource({ now: () => t, timers: false, promptAt: 40 });
    const cos = createCosApp({ source: demo, now: () => t, timers: false, theme: "dark" });
    const app = createTestApp({ columns: 150, rows: 40, view: cos.view, keys: cos.keys });
    cos.attach({ redraw: () => app.frame.redraw(), focus: (id) => app.focus(id) });
    const run = (s: number) => {
      for (let i = 0; i < s * 10; i++) {
        t += 100;
        demo.tick();
      }
      app.settle();
    };
    run(90);
    assert.deepEqual(
      cos.questions.map((q) => q.text.slice(0, 40)),
      ["Ship Friday's demo with the 11 undecided", "May I email the customer, from the box's", "Shall I commit the payroll import and pu"],
    );
    // answering the first leaves the other two, through the reply to it
    app.press("alt+1");
    app.type("ship it flagged");
    app.press("enter");
    await flush();
    run(30);
    assert.deepEqual(cos.questions.map((q) => q.text.slice(0, 20)), ["May I email the cust", "Shall I commit the p"]);
    assert.match(text(app), /WAITING FOR YOU · 2/);
  });

  it("kept between runs for the chief of staff followed, once its message is out of the transcript's window", () => {
    const store = memoryStore();
    const first = fakeSource();
    createTestApp({ columns: 100, rows: 30, view: createCosApp({ source: first.source, now: () => T0, timers: false, theme: "dark", store, questionsKey: "live:chief" }).view }).settle();
    // the next run reads a transcript that no longer holds that message
    const next = fakeSource({ turns: [turn("o9", "owner", "hello", T0)] });
    const cos = createCosApp({ source: next.source, now: () => T0, timers: false, theme: "dark", store, questionsKey: "live:chief" });
    const app = createTestApp({ columns: 100, rows: 30, view: cos.view });
    app.settle();
    assert.equal(cos.questions.length, 2);
    assert.match(text(app), /WAITING FOR YOU · 2/);
    // not for another chief of staff, nor the demo
    const other = createCosApp({ source: next.source, now: () => T0, timers: false, theme: "dark", store, questionsKey: null });
    createTestApp({ columns: 100, rows: 30, view: other.view }).settle();
    assert.equal(other.questions.length, 0);
  });
});

describe("the team", () => {
  it("opens an agent's story with Enter and closes it with Esc", async () => {
    const { app } = setup();
    app.press("tab");
    app.press("tab");
    app.press("tab");
    assert.match(app.focused(), /^team/);
    app.press("down");
    app.press("enter");
    await flush();
    app.settle();
    assert.match(text(app), /story of a2/);
    assert.match(text(app), /started by: Agent a1/);
    app.press("escape");
    app.settle();
    assert.doesNotMatch(text(app), /story of a2/);
    assert.match(text(app), /FINISHED/);
  });

  it("opens one with a click", async () => {
    const { app } = setup();
    const at = app.find("✓ Agent f1")!;
    app.click(at.x, at.y);
    await flush();
    app.settle();
    assert.match(text(app), /story of f1/);
  });
});

describe("keys", () => {
  it("? shows the keys; Esc closes them", () => {
    const { app } = setup();
    app.press("escape");
    app.type("?");
    app.settle();
    assert.match(text(app), /IN THE COMPOSER/);
    app.press("escape");
    app.settle();
    assert.doesNotMatch(text(app), /IN THE COMPOSER/);
  });

  it("letters typed in the composer stay text: q doesn't quit, ? isn't help", () => {
    const r = setup();
    r.app.type("q?/t");
    r.app.settle();
    assert.equal(r.quit(), false);
    assert.match(text(r.app), /› q\?\/t/);
    assert.doesNotMatch(text(r.app), /IN THE COMPOSER/);
  });

  it("ctrl+k finds a command by its words and runs it", () => {
    const { app } = setup();
    app.press("ctrl+k");
    app.type("open agent a2");
    app.settle();
    assert.match(text(app), /Open agent: Agent a2/);
    app.press("enter");
    app.settle();
    assert.match(text(app), /story of a2|Reading its story/);
  });

  it("/ searches the conversation and n moves between matches", () => {
    const { app } = setup();
    app.press("escape");
    app.type("/");
    app.type("payroll");
    app.settle();
    assert.match(text(app), /1 of 1/);
    app.press("escape");
    app.settle();
    assert.doesNotMatch(text(app), /1 of 1/);
  });

  it("t unfolds a reply's tool steps", () => {
    const { app, fake } = setup();
    fake.set({ turns: [{ id: "s", role: "cos", at: T0, rev: 1, parts: [{ kind: "steps", steps: [{ tool: "Bash", text: "npm test" }, { tool: "Read", text: "a.ts" }] }, { kind: "text", text: "Done." }] }] });
    app.settle();
    assert.match(text(app), /▸ 2 steps · Bash · Read/);
    app.press("escape");
    app.type("t");
    app.settle();
    assert.match(text(app), /▾ 2 steps/);
    assert.match(text(app), /Bash\s+npm test/);
  });

  it("a click on the folded steps unfolds them", () => {
    const { app, fake } = setup(100, 30);
    fake.set({ turns: [{ id: "s", role: "cos", at: T0, rev: 1, parts: [{ kind: "steps", steps: [{ tool: "Bash", text: "npm test" }] }, { kind: "text", text: "Done." }] }] });
    app.settle();
    const at = app.find("▸ 1 step")!;
    app.click(at.x + 2, at.y);
    app.settle();
    assert.match(text(app), /▾ 1 step/);
  });

  it("remembers the look and the history between runs", async () => {
    const { app, store } = setup();
    app.type("remember me");
    app.press("enter");
    await flush();
    app.press("escape");
    app.type("L");
    const saved = store.load();
    assert.deepEqual(saved.history, ["remember me"]);
    assert.equal(saved.theme, "light");
  });
});

describe("the focus", () => {
  it("Tab goes composer, questions, conversation, team, tickets, and wraps; shift+tab goes back", () => {
    const { app } = setup();
    const seen: string[] = [];
    for (let i = 0; i < 6; i++) {
      seen.push(app.focused().split(/[^a-z]/)[0]);
      app.press("tab");
      app.settle();
    }
    assert.deepEqual(seen, ["composer", "asks", "chat", "team", "tickets", "composer"]);
    app.press("shift+tab");
    app.settle();
    app.press("shift+tab");
    app.settle();
    assert.match(app.focused(), /^tickets/);
  });

  it("passes over a part with nothing in it: no questions, no agents, no tickets", () => {
    const { app } = setup(200, 55, { turns: [turn("o1", "owner", "hi", T0 - MIN)], agents: [], tickets: { ...emptyTickets(), known: true } });
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      seen.push(app.focused().split(/[^a-z]/)[0]);
      app.press("tab");
      app.settle();
    }
    assert.deepEqual(seen, ["composer", "chat", "composer"]);
  });

  it("names the focused part in the footer, and its keys", () => {
    const { app } = setup();
    const footer = () => app.screen()[54];
    assert.match(footer(), /composer\s+↵ send/);
    app.press("tab");
    app.settle();
    app.press("tab");
    app.settle();
    assert.match(footer(), /conversation\s+↑↓ scroll/);
    assert.match(footer(), /q close/);
    app.press("tab");
    app.settle();
    assert.match(footer(), /team\s+↑↓ pick/);
  });

  it("an unfocused composer doesn't read as one being typed in", () => {
    const { app } = setup();
    assert.match(text(app), /Message the chief of staff…/);
    app.press("escape");
    app.settle();
    assert.doesNotMatch(text(app), /Message the chief of staff…/);
    assert.match(text(app), /Press i or ↵ to write to the chief of staff/);
  });

  it("marks the picked agent only while the team has the keyboard, and keeps it on its agent as the list changes", () => {
    const { app, cos, fake } = setup();
    assert.ok(!app.screen().some((l) => l.includes("▶ ◑") || /▶\s+✓/.test(l)));
    for (let i = 0; i < 3; i++) {
      app.press("tab");
      app.settle();
    }
    app.press("down");
    app.settle();
    assert.equal(cos.state.pick, "a2");
    const marked = app.screen().filter((l) => l.includes("▶"));
    assert.equal(marked.length, 1, "one mark");
    // a new agent comes first in the list: the pick stays on a2
    fake.set({ agents: [{ ...fake.source.snapshot().agents[0], id: "a0", startedAt: T0 - 20 * MIN }, ...fake.source.snapshot().agents] });
    app.settle();
    assert.equal(cos.state.pick, "a2");
  });

  it("the tickets: Enter starts a message about the picked one", () => {
    const { app, fake } = setup();
    for (let i = 0; i < 4; i++) {
      app.press("tab");
      app.settle();
    }
    assert.match(app.focused(), /^tickets/);
    app.press("enter");
    app.settle();
    assert.match(app.focused(), /^composer/);
    assert.match(text(app), /About #52 \(evo: Payroll import\):/);
    assert.deepEqual(fake.sent, []);
  });
});

describe("leaving, and what's never sent without asking", () => {
  for (const word of [":q", "q", ":quit", "quit", "exit"]) {
    it(`"${word}" alone offers to close this app; Enter closes it and sends nothing`, async () => {
      const r = setup();
      r.app.type(word);
      r.app.press("enter");
      r.app.settle();
      assert.match(text(r.app), /Close cos-tui\?/);
      await flush();
      assert.deepEqual(r.fake.sent, []);
      r.app.press("enter");
      r.app.settle();
      assert.equal(r.quit(), true);
      await flush();
      assert.deepEqual(r.fake.sent, []);
    });
  }

  it("Esc keeps the words in the composer; s sends them after all", async () => {
    const r = setup();
    r.app.type(":q");
    r.app.press("enter");
    r.app.press("escape");
    r.app.settle();
    assert.equal(r.quit(), false);
    assert.match(text(r.app), /› :q/);
    r.app.press("enter");
    r.app.type("s");
    await flush();
    assert.deepEqual(r.fake.sent, [":q"]);
  });

  for (const cmd of ["/clear", "/compact", "/logout"]) {
    it(`${cmd} asks first, and Enter (the default) doesn't send it`, async () => {
      const r = setup();
      r.app.type(cmd);
      r.app.press("enter");
      r.app.settle();
      assert.match(text(r.app), new RegExp(`Send \\${cmd} to the chief of staff\\?`));
      r.app.press("enter");
      r.app.settle();
      await flush();
      assert.deepEqual(r.fake.sent, []);
      assert.equal(r.quit(), false);
      assert.match(text(r.app), /Not sent:/);
      // y sends it, asked again
      r.app.press("enter");
      r.app.type("y");
      await flush();
      assert.deepEqual(r.fake.sent, [cmd]);
    });
  }

  it("/exit asks; Enter closes this app, the chief of staff's session left alone", async () => {
    const r = setup();
    r.app.type("/exit");
    r.app.press("enter");
    r.app.settle();
    assert.match(text(r.app), /ends the chief of staff's Claude session/);
    r.app.press("enter");
    await flush();
    assert.equal(r.quit(), true);
    assert.deepEqual(r.fake.sent, []);
  });

  it("an ordinary slash command goes as typed", async () => {
    const r = setup();
    r.app.type("/model opus");
    r.app.press("enter");
    await flush();
    assert.deepEqual(r.fake.sent, ["/model opus"]);
  });
});

describe("notes and times", () => {
  const note = (id: string, at: number, title: string, body: string): Turn => ({ id, role: "note", at, rev: 1, parts: [{ kind: "text", text: body }], note: { kind: "handback", title, body, agent: null } });

  it("an agent's hand-back is one line, opened with o or a click, never “you”", () => {
    const { app } = setup(200, 55, { turns: [turn("o1", "owner", "go", T0 - 30 * MIN), note("n1", T0 - 5 * MIN, "sp: clearer focus", "## Report\n\nAll done.")] });
    let s = text(app);
    assert.match(s, /✓ sp: clearer focus\s+handed back its report/);
    assert.doesNotMatch(s, /All done/);
    assert.equal((s.match(/\byou\b/g) ?? []).length, 1, "only the owner's own message is theirs");
    // no questions here: one Tab to the conversation
    app.press("tab");
    app.settle();
    app.press("o");
    app.settle();
    s = text(app);
    assert.match(s, /All done\./);
    const at = app.find("sp: clearer focus")!;
    app.click(at.x, at.y);
    app.settle();
    assert.doesNotMatch(text(app), /All done\./);
  });

  it("shows times in the viewer's zone, and names the server's when it may not be theirs", () => {
    const bucharest = setup(200, 55, {}, { zone: { get: () => ({ name: "Europe/Bucharest", source: "browser", viewer: true }) } });
    // T0 is 10:00 UTC, 12:00 in Bucharest; the owner's message 5 minutes before
    assert.match(text(bucharest.app), /11:55/);
    assert.match(bucharest.app.screen()[0], /12:00\s/);
    const server = setup(200, 55);
    assert.match(server.app.screen()[0], /10:00 UTC/);
    assert.match(text(server.app), /09:55/);
  });
});
