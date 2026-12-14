import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  agentDetail,
  agentSummary,
  DONE_QUIET_MS,
  GONE_MS,
  ingestLine,
  modelFamily,
  newParse,
  QUIET_MS,
  redactText,
  roleOf,
  stateOf,
  stepText,
  stripReminders,
  terminalOf,
} from "./agent-team-core";

const T0 = Date.parse("2026-12-14T20:00:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const env = (s: number) => ({ isSidechain: true, agentId: "a1b2c3d4e5f6a7b8c", cwd: "/opt/project", sessionId: "s1", timestamp: at(s) });

const brief = (s: number, text: string) => JSON.stringify({ ...env(s), type: "user", message: { role: "user", content: text } });
const assistant = (s: number, id: string, blocks: unknown[], extra: Record<string, unknown> = {}, model = "claude-opus-4-5") =>
  JSON.stringify({
    ...env(s),
    type: "assistant",
    message: {
      id,
      model,
      role: "assistant",
      content: blocks,
      stop_reason: extra.stop_reason ?? null,
      usage: { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, output_tokens: 50 },
    },
    ...(extra.isApiErrorMessage ? { isApiErrorMessage: true } : {}),
  });
const result = (s: number, id: string, isError = false) =>
  JSON.stringify({ ...env(s), type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok", is_error: isError }] } });

function feed(lines: string[]) {
  const p = newParse();
  for (const l of lines) ingestLine(p, l);
  return p;
}

const DONE = [
  brief(0, "<system-reminder>harness notes</system-reminder>Extract the tickets from the board.\nThen report back."),
  assistant(2, "m1", [{ type: "thinking", thinking: "plan", signature: "x" }]),
  assistant(3, "m1", [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/opt/project/admin/src/lib/x.ts" } }]),
  result(4, "t1"),
  assistant(6, "m2", [{ type: "text", text: "Now the tests." }]),
  assistant(7, "m2", [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "npm test\necho done" } }]),
  result(20, "t2", true),
  "not json at all",
  assistant(25, "m3", [{ type: "text", text: "## Done\nThree tickets extracted." }], { stop_reason: "end_turn" }),
];

describe("agent team: a transcript read line by line", () => {
  it("reads a finished agent: its brief, model, steps, tokens and report", () => {
    const p = feed(DONE);
    assert.equal(p.brief, "Extract the tickets from the board.\nThen report back.");
    assert.equal(p.model, "claude-opus-4-5");
    assert.equal(p.toolCalls, 2);
    assert.equal(p.toolErrors, 1);
    const s = agentSummary("a1", p, { now: T0 + 3600_000, mtimeMs: T0 + 25_000, sessionLive: true });
    assert.equal(s.state, "done");
    assert.equal(s.title, "Extract the tickets from the board.");
    assert.equal(s.family, "opus");
    assert.equal(s.role, "worker");
    assert.equal(s.durationMs, 25_000);
    assert.equal(s.doing, "Done");
    // three messages, each counted once though m1 and m2 have two lines each
    assert.equal(s.tokens.output, 150);
    assert.equal(s.tokens.cacheRead, 3000);
    assert.equal(s.tokens.context, 1210);
    const d = agentDetail("a1", p, { now: T0 + 3600_000, mtimeMs: T0 + 25_000, sessionLive: true, size: 1234 });
    assert.equal(d.words, "## Done\nThree tickets extracted.");
    assert.deepEqual(d.steps.map((x) => x.text), ["Read admin/src/lib/x.ts", "$ npm test"]);
  });

  it("is running mid-task, then quiet, then stopped once its session is gone", () => {
    const p = feed(DONE.slice(0, 5).concat(DONE[5]));
    const last = T0 + 7_000;
    assert.equal(stateOf(p, last + 1000, last, true), "running");
    assert.equal(agentSummary("a", p, { now: last + 1000, mtimeMs: last, sessionLive: true }).doing, "$ npm test");
    assert.equal(stateOf(p, last + QUIET_MS, last, true), "quiet");
    assert.equal(stateOf(p, last + GONE_MS, last, false), "stopped");
    // (whether its session runs unknown: never taken for gone)
    assert.equal(stateOf(p, last + GONE_MS, last, null), "running");
  });

  it("ending on words with no stop reason: running a moment, then done", () => {
    const p = feed([brief(0, "Advise on the plan."), assistant(5, "m1", [{ type: "text", text: "My advice: ship it." }])]);
    const last = T0 + 5_000;
    assert.equal(stateOf(p, last + 1000, last, true), "running");
    assert.equal(stateOf(p, last + DONE_QUIET_MS, last, true), "done");
  });

  it("an API error is a failure, an interruption a stop", () => {
    const failed = feed([
      brief(0, "Do it."),
      assistant(3, "e1", [{ type: "text", text: "API Error: 529 overloaded" }], { isApiErrorMessage: true }, "<synthetic>"),
    ]);
    const s = agentSummary("a", failed, { now: T0 + 10_000, mtimeMs: T0 + 3000, sessionLive: true });
    assert.equal(s.state, "failed");
    assert.equal(s.model, null);
    assert.equal(s.doing, "API Error: 529 overloaded");
    const stopped = feed([
      brief(0, "Do it."),
      assistant(3, "m1", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "sleep 99" } }]),
      JSON.stringify({ ...env(9), type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } }),
    ]);
    assert.equal(stateOf(stopped, T0 + 10_000, T0 + 9000, true), "stopped");
  });

  it("a later message to a finished agent sets it going again; harness notes don't", () => {
    const p = feed(DONE);
    ingestLine(p, JSON.stringify({ ...env(40), type: "user", isMeta: true, message: { role: "user", content: "<system-reminder>x</system-reminder>" } }));
    assert.equal(stateOf(p, T0 + 41_000, T0 + 40_000, true), "done");
    ingestLine(p, brief(50, "One more thing: add the totals."));
    assert.equal(stateOf(p, T0 + 51_000, T0 + 50_000, true), "running");
    assert.equal(p.brief, "Extract the tickets from the board.\nThen report back.");
  });

  it("never shows a secret in a brief or a report", () => {
    const p = feed([
      brief(0, "Deploy with sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAA\nexport DATABASE_URL=postgres://u:hunter22@h/d"),
      assistant(2, "m1", [{ type: "text", text: "Used ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123 to push." }], { stop_reason: "end_turn" }),
    ]);
    const d = agentDetail("a", p, { now: T0 + 60_000, mtimeMs: T0 + 2000, sessionLive: true, size: 1 });
    for (const text of [d.brief ?? "", d.words ?? "", d.title, d.doing ?? ""]) {
      assert.ok(!/sk-ant-api03-A|hunter22|ghp_ABCDEF/.test(text), text);
    }
    assert.ok(d.brief?.includes("\n"), "newlines kept");
  });

  it("blanks headers and tokens where they're written, not prose about them", () => {
    const out = redactText(
      [
        "Not behind the session cookie: /api/login, /api/portal/*.",
        "> Cookie: admin_session=abc.def",
        "curl -H 'Authorization: Bearer abcdefghijklmnop' http://x",
        "REDIS_URL=redis://cache:6379/0",
        `key ${"aB3".repeat(15)}`,
      ].join("\n"),
    ).split("\n");
    assert.equal(out[0], "Not behind the session cookie: /api/login, /api/portal/*.");
    assert.equal(out[1], "> Cookie: ***");
    assert.ok(!out[2].includes("abcdefghijklmnop"), out[2]);
    assert.equal(out[3], "REDIS_URL=***");
    assert.equal(out[4], "key [redacted token]");
  });
});

describe("agent team: words", () => {
  it("tells model families and roles", () => {
    assert.equal(modelFamily("claude-fable-5"), "fable");
    assert.equal(modelFamily("claude-sonnet-4-5-20250929"), "sonnet");
    assert.equal(modelFamily("claude-haiku-4-5"), "haiku");
    assert.equal(modelFamily(null), "other");
    assert.equal(roleOf("fable", "Build it."), "advisor");
    assert.equal(roleOf("opus", "You are the advisor on this plan."), "advisor");
    assert.equal(roleOf("sonnet", "Extract the data. An advisor will review it later, far down…".padEnd(500, ".")), "advisor");
    assert.equal(roleOf("sonnet", `${"x".repeat(450)} advisor`), "worker");
  });

  it("puts tool calls in words, one line, redacted", () => {
    assert.equal(stepText("Grep", { pattern: "foo", path: "/opt/project/admin/src" }, "/opt/project"), 'Grep "foo" in admin/src');
    assert.equal(stepText("Read", { file_path: "/etc/a/b/c/d.ts" }), "Read …/b/c/d.ts");
    assert.equal(stepText("Agent", { description: "Review the diff", prompt: "…" }), "Agent: Review the diff");
    assert.equal(stepText("mcp__local-genie__list_tasks", {}), "local-genie › list_tasks");
    assert.ok(!stepText("Bash", { command: "curl -H 'Authorization: Bearer abc' x" }).includes("abc"));
  });

  it("strips the harness's notes, and names admin terminals only", () => {
    assert.equal(stripReminders("<system-reminder>a\nb</system-reminder>\nDo X<system-reminder>c"), "Do X");
    assert.equal(terminalOf("admin-Chief of Staff"), "Chief of Staff");
    assert.equal(terminalOf("claude-paul"), null);
    assert.equal(terminalOf(null), null);
  });
});
