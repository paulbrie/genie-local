// What each source's records say (parse.ts): Claude Code's transcript lines, Codex's rollouts (per-answer records, and
// an older CLI's running totals), codex-box's jobs, the Muse gate's days; and the fold that counts each answer once.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { claudeLine } from "./testing";
import { claudeEvent, codexBoxJob, codexEvent, foldEvents, museDay, newCodexState, projectOfCwd, seenKey, tierModel, type UsageEvent } from "./parse";

const ROOT = "/opt/project/projects";

const file = { session: "11111111-2222-3333-4444-555555555555", agent: "" };

describe("Claude Code's transcripts", () => {
  it("an answer's model, day, ids and usage kept apart; the rest of a line never kept", () => {
    const e = claudeEvent(claudeLine({ id: "msg_01A", ts: "2026-12-20T23:59:30.000Z", input: 3, output: 120, read: 40_000, write: 900, write1h: 600, cwd: "/opt/project/projects/armata/web" }), file, ROOT)!;
    assert.deepEqual(e, {
      id: "msg_01A",
      model: "claude-opus-5-5",
      day: "2026-12-20",
      at: "2026-12-20T23:59:30.000Z",
      session: file.session,
      agent: "",
      project: "armata",
      usage: { input: 3, output: 120, cacheRead: 40_000, cacheWrite: 900, cacheWrite1h: 600 },
    });
  });

  it("an agent's line counts as that agent's, wherever it is written", () => {
    const e = claudeEvent(claudeLine({ id: "msg_01B", ts: "2026-12-20T10:00:00Z", agentId: "a1b2c3d4e5f6a7b8c", output: 5 }), file, ROOT)!;
    assert.equal(e.agent, "a1b2c3d4e5f6a7b8c");
    assert.equal(e.session, file.session);
  });

  it("not answers: user lines, tool results that mention usage, API errors, lines without a time, broken JSON", () => {
    assert.equal(claudeEvent(JSON.stringify({ type: "user", message: { role: "user", content: 'the "usage" of "assistant"' }, timestamp: "2026-12-20T10:00:00Z" }), file, ROOT), null);
    assert.equal(claudeEvent(claudeLine({ id: "msg_x", ts: "2026-12-20T10:00:00Z", model: "<synthetic>", output: 9 }), file, ROOT), null);
    assert.equal(claudeEvent(JSON.stringify({ ...JSON.parse(claudeLine({ id: "msg_y", ts: "2026-12-20T10:00:00Z", output: 9 })), isApiErrorMessage: true }), file, ROOT), null);
    assert.equal(claudeEvent(JSON.stringify({ ...JSON.parse(claudeLine({ id: "msg_z", ts: "x", output: 9 })), timestamp: undefined }), file, ROOT), null);
    assert.equal(claudeEvent('{"type":"assistant","usage": {', file, ROOT), null);
    assert.equal(claudeEvent(JSON.stringify({ type: "progress", data: "assistant usage" }), file, ROOT), null);
  });

  it("Haiku 5.5's long prompts are their own price; others never", () => {
    assert.equal(tierModel("claude-haiku-5-5", 100_000), "claude-haiku-5-5");
    assert.equal(tierModel("claude-haiku-5-5", 100_001), "claude-haiku-5-5@long");
    assert.equal(tierModel("claude-opus-5-5", 900_000), "claude-opus-5-5");
    assert.equal(tierModel("gpt-6.2-sol", 272_001), "gpt-6.2-sol@long");
    const e = claudeEvent(claudeLine({ id: "msg_h", model: "claude-haiku-5-5", ts: "2026-12-20T10:00:00Z", input: 1, read: 90_000, write: 10_000 }), file, ROOT)!;
    assert.equal(e.model, "claude-haiku-5-5@long");
  });

  it("the projects' folder of a working directory, nothing else", () => {
    assert.equal(projectOfCwd("/opt/project/projects/armata", ROOT), "armata");
    assert.equal(projectOfCwd("/opt/project/projects/", ROOT), "");
    assert.equal(projectOfCwd("/opt/project/admin", ROOT), "");
    assert.equal(projectOfCwd("/opt/project/projects-old/x", ROOT), "");
    assert.equal(projectOfCwd(null, ROOT), "");
  });
});

describe("Codex's rollouts", () => {
  const rec = (rid: string, ts: string, u: Record<string, number>, model = "gpt-6.2-sol") =>
    JSON.stringify({ timestamp: ts, type: "token_usage_record", payload: { thread_id: "t", turn_id: "x", session_id: "019a-sess", response_id: rid, model, usage: u, turn_token_usage: u, thread_token_usage: u } });
  const meta = JSON.stringify({ timestamp: "2026-12-15T20:04:40Z", type: "session_meta", payload: { id: "019a-sess", cwd: "/opt/project/projects/omv-prototype", originator: "codex-tui", base_instructions: { text: "never kept" } } });
  const turn = (model: string) => JSON.stringify({ timestamp: "2026-12-15T20:05:30Z", type: "turn_context", payload: { model, cwd: "/opt/project/projects/omv-prototype" } });
  const count = (ts: string, total: Record<string, number>, last: Record<string, number> = total) =>
    JSON.stringify({ timestamp: ts, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: total, last_token_usage: last }, rate_limits: { plan_type: "never kept" } } });

  it("each answer's record: input without the cached part, cache reads and writes, output", () => {
    const s = newCodexState("from-the-name");
    assert.equal(codexEvent(meta, s, ROOT), null);
    assert.equal(codexEvent(turn("gpt-6.2-sol"), s, ROOT), null);
    const e = codexEvent(rec("resp_1", "2026-12-15T20:05:34.424Z", { input_tokens: 13_668, cached_input_tokens: 11_392, cache_write_input_tokens: 0, output_tokens: 152, reasoning_output_tokens: 0, total_tokens: 13_820 }), s, ROOT)!;
    assert.deepEqual(e, { id: "resp_1", model: "gpt-6.2-sol", day: "2026-12-15", at: "2026-12-15T20:05:34.424Z", session: "019a-sess", agent: "", project: "omv-prototype", usage: { input: 2_276, output: 152, cacheRead: 11_392, cacheWrite: 0, cacheWrite1h: 0 } });
    // (with records, the running totals are not counted again)
    assert.equal(codexEvent(count("2026-12-15T20:05:34.447Z", { input_tokens: 13_668, cached_input_tokens: 11_392, output_tokens: 152, total_tokens: 13_820 }), s, ROOT), null);
    const long = codexEvent(rec("resp_2", "2026-12-15T20:06:00Z", { input_tokens: 300_000, cached_input_tokens: 290_000, output_tokens: 10 }), s, ROOT)!;
    assert.equal(long.model, "gpt-6.2-sol@long");
  });

  it("an older CLI's rollout: the running total's steps, a repeat and a restart counted right", () => {
    const s = newCodexState("old");
    codexEvent(turn("gpt-5.5"), s, ROOT);
    const a = codexEvent(count("2026-12-01T10:00:00Z", { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, total_tokens: 1050 }), s, ROOT)!;
    assert.deepEqual([a.id, a.model, a.usage], ["old:t1050", "gpt-5.5", { input: 400, output: 50, cacheRead: 600, cacheWrite: 0, cacheWrite1h: 0 }]);
    assert.equal(codexEvent(count("2026-12-01T10:00:01Z", { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, total_tokens: 1050 }), s, ROOT), null);
    const b = codexEvent(count("2026-12-01T10:01:00Z", { input_tokens: 2500, cached_input_tokens: 1800, output_tokens: 80, total_tokens: 2580 }), s, ROOT)!;
    assert.deepEqual(b.usage, { input: 300, output: 30, cacheRead: 1200, cacheWrite: 0, cacheWrite1h: 0 });
    const c = codexEvent(count("2026-12-01T11:00:00Z", { input_tokens: 100, cached_input_tokens: 0, output_tokens: 5, total_tokens: 105 }), s, ROOT)!;
    assert.deepEqual(c.usage, { input: 100, output: 5, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
  });
});

describe("each answer once", () => {
  const ev = (id: string, usage: Partial<UsageEvent["usage"]>, over: Partial<UsageEvent> = {}): UsageEvent => ({
    id,
    model: "claude-opus-5-5",
    day: "2026-12-20",
    at: "2026-12-20T10:00:00Z",
    session: "s1",
    agent: "",
    project: "",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, ...usage },
    ...over,
  });

  it("an answer's lines count once, at their largest; an id seen in another file counts nothing", () => {
    const seen = new Set([seenKey("claude", "msg_copied")]);
    const f = foldEvents(
      "claude",
      [ev("msg_1", { input: 5, output: 10, cacheRead: 100 }), ev("msg_1", { input: 5, output: 40, cacheRead: 100 }), ev("msg_copied", { output: 999 }), ev("msg_copied", { output: 1999 }), ev("msg_2", { output: 7 }, { day: "2026-12-21", at: "2026-12-21T00:00:01Z" })],
      null,
      seen,
    );
    assert.deepEqual(
      f.rows.map((r) => [r.day, r.tokens.input, r.tokens.output, r.tokens.cacheRead, r.tokens.calls]),
      [
        ["2026-12-20", 5, 40, 100, 1],
        ["2026-12-21", 0, 7, 0, 1],
      ],
    );
    assert.deepEqual(
      f.seen.map((s) => s.key),
      [seenKey("claude", "msg_1"), seenKey("claude", "msg_2")],
    );
    assert.equal(f.last?.id, "msg_2");
  });

  it("an answer the last read stopped on adds what it grew by; on its first line's day", () => {
    const first = foldEvents("claude", [ev("msg_9", { output: 10 }, { day: "2026-12-20", at: "2026-12-20T23:59:59Z" })], null, new Set());
    const seen = new Set(first.seen.map((s) => s.key));
    const next = foldEvents("claude", [ev("msg_9", { output: 25 }, { day: "2026-12-21", at: "2026-12-21T00:00:02Z" }), ev("msg_9", { output: 20 })], first.last, seen);
    assert.deepEqual(
      next.rows.map((r) => [r.day, r.tokens.output, r.tokens.calls]),
      [["2026-12-20", 15, 0]],
    );
    assert.deepEqual(next.seen, []);
    // the state handed in is not changed (it is kept only once the sums are)
    assert.equal(first.last!.u.output, 10);
  });

  it("the agent and session an answer is counted for", () => {
    const f = foldEvents("claude", [ev("m1", { output: 1 }, { agent: "a1" }), ev("m2", { output: 2 }, { agent: "a1" }), ev("m3", { output: 4 })], null, new Set());
    assert.deepEqual(
      f.rows.map((r) => [r.agent, r.tokens.output, r.tokens.calls]),
      [
        ["a1", 3, 2],
        ["", 4, 1],
      ],
    );
  });
});

describe("codex-box's jobs and the Muse gate's days", () => {
  it("a run's turns summed on the day it started; a check job, none", () => {
    const log = [
      JSON.stringify({ type: "thread.started", thread_id: "t" }),
      JSON.stringify({ type: "item.completed", item: { text: "turn.completed in words" } }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 180_270, cached_input_tokens: 160_506, cache_write_input_tokens: 0, output_tokens: 1_364, reasoning_output_tokens: 104 } }),
    ].join("\n");
    const row = codexBoxJob("armata-20261217T134727Z-cd32154-e38a", { id: "x", project: "armata", kind: "run", started: "2026-12-17T13:47:27Z", ended: "2026-12-17T13:48:22Z", model: null }, log)!;
    assert.deepEqual([row.day, row.session, row.project, row.model, row.tokens], ["2026-12-17", "armata-20261217T134727Z-cd32154-e38a", "armata", "", { input: 19_764, output: 1_364, cacheRead: 160_506, cacheWrite: 0, cacheWrite1h: 0, calls: 1 }]);
    assert.equal(codexBoxJob("armata-check", { kind: "check", started: "2026-12-17T12:30:13Z" }, ""), null);
    assert.equal(codexBoxJob("../x", { kind: "run", started: "2026-12-17T12:30:13Z" }, ""), null);
  });

  it("one of the gate's days: tokens in and out, its calls", () => {
    const row = museDay("2026-12-19.json", { first: "2026-12-19T19:45:21Z", last: "2026-12-19T20:58:01Z", calls: 145, tokens_in: 920_100, tokens_out: 174_107, seconds: 889.145 })!;
    assert.deepEqual([row.source, row.model, row.day, row.tokens], ["muse_pod", "muse", "2026-12-19", { input: 920_100, output: 174_107, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, calls: 145 }]);
    assert.equal(museDay("2026-13-40.json", { tokens_in: 1 }), null);
    assert.equal(museDay("ledger.lock", {}), null);
  });
});
