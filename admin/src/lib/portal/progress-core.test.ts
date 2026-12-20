import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { appendProgress, describeCommand, describeScreen, describeTool, PROGRESS_HEADER, PROGRESS_LINES_MAX, progressEndsWith, progressLines } from "./progress-core";

const screen = (...lines: string[]) => lines.join("\n");

describe("portal progress", () => {
  it("reads the last tool call of a working Claude as plain words", () => {
    const s = screen(
      "● I'll look at the footer component first.",
      "",
      "● Read(src/components/footer.tsx)",
      "  ⎿  Read 80 lines",
      "",
      "● Bash(npm test -- footer)",
      "  ⎿  Running…",
      "",
      "✻ Cogitating… (1m 12s · ↓ 2.1k tokens · esc to interrupt)",
      "",
      "────────────────────────────────",
      "❯ ",
      "────────────────────────────────",
      "  ⏵⏵ auto mode on · esc to interrupt",
    );
    assert.equal(describeScreen(s, "claude-working"), "Running the tests (1m 12s into this step)");
  });

  it("takes Claude's own words when they come last, the first sentence only, and masks a secret in them", () => {
    const s = screen(
      "● Bash(cat .env)",
      "  ⎿  DATABASE_URL=postgres://x:" + "hunter2@localhost/db",
      "",
      "● The footer's link had no label; I've added one and I'm running the tests next. Then the build.",
      "  More words on a second line that belong to the same paragraph.",
      "",
      "❯ ",
    );
    assert.equal(describeScreen(s, "claude-working"), "The footer's link had no label; I've added one and I'm running the tests next.");
    const leak = screen("● Found it: password=hunter2 in the config.", "❯ ");
    assert.equal(describeScreen(leak, "claude-working")?.includes("hunter2"), false);
  });

  it("says the states the screen alone doesn't tell", () => {
    assert.equal(describeScreen("● Edit(x)", "claude-input"), "Waiting for the owner's go-ahead on something.");
    assert.equal(describeScreen("● Edit(x)", "claude-idle"), "Paused: waiting for the next word.");
    assert.equal(describeScreen("● Edit(x)", "claude-background"), "Paused: waiting for the next word.");
    assert.equal(describeScreen("$ ", "busy"), "Running a command.");
    assert.equal(describeScreen("", "claude-working"), null);
    assert.equal(describeScreen("✻ Thinking… (5s · esc to interrupt)", "claude-working"), "Working on it (5s into this step)");
  });

  it("knows the tools, MCP ones included, and what a command is for", () => {
    assert.equal(describeTool("Edit(src/app/page.tsx)"), "Changing the code");
    assert.equal(describeTool("Grep(pattern: \"footer\")"), "Reading the code");
    assert.equal(describeTool("local-genie - add_task_comment (MCP)(project: \"shop\", id: 12…"), "Updating the request");
    assert.equal(describeTool("Task(Explore the repo)"), "Working with a helper");
    assert.equal(describeTool("Bash(git commit -m \"footer label\")"), "Saving the work");
    assert.equal(describeTool("Bash(npm run build)"), "Building it");
    assert.equal(describeTool("Bash(npx tsc --noEmit)"), "Checking the code");
    assert.equal(describeTool("Bash(curl -s http://localhost:4321/)"), "Trying it out");
    assert.equal(describeTool("Just words, no tool"), null);
    assert.equal(describeCommand("./scripts/whatever.sh"), "Running a command");
    assert.equal(describeCommand("npm install"), "Installing what it needs");
  });

  it("keeps one line per step that goes on, a new line per new step, and never loses the first", () => {
    const t0 = new Date("2026-12-08T21:30:00.000Z");
    const t1 = new Date("2026-12-08T21:30:30.000Z");
    const t2 = new Date("2026-12-08T21:31:00.000Z");
    let body = appendProgress(null, "Reading the code", t0);
    assert.equal(body, `${PROGRESS_HEADER}\n- 2026-12-08T21:30:00.000Z Reading the code`);
    body = appendProgress(body, "Reading the code", t1);
    assert.deepEqual(progressLines(body), [{ from: t0.toISOString(), to: t1.toISOString(), text: "Reading the code" }]);
    body = appendProgress(body, "Running the tests", t2);
    assert.equal(progressLines(body).length, 2);
    assert.equal(progressEndsWith(body, "Running the tests"), true);
    assert.equal(progressEndsWith(body, "Reading the code"), false);
    for (let i = 0; i < PROGRESS_LINES_MAX + 20; i++) body = appendProgress(body, `Step ${i}`, new Date(t2.getTime() + (i + 1) * 30_000));
    const lines = progressLines(body);
    assert.equal(lines.length, PROGRESS_LINES_MAX);
    assert.equal(lines[0].text, "Reading the code");
    assert.equal(lines[lines.length - 1].text, `Step ${PROGRESS_LINES_MAX + 19}`);
  });

  it("reads back only well-formed lines", () => {
    assert.deepEqual(progressLines("Some header\n- not a time Reading\n- 2026-12-08T21:30:00.000Z Reading the code\n"), [{ from: "2026-12-08T21:30:00.000Z", to: null, text: "Reading the code" }]);
  });
});
