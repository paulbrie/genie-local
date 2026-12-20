// The staff terminal's tail reader (agent-term.ts) on transcripts written here, in a temporary folder: only the tail
// of a big one is read, then only what was appended; a line half written waits; a file grown past the tail, replaced or
// gone starts over or answers null; asks at once share one read; only the latest few transcripts are kept.
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { termReader } from "./agent-term";

const dir = mkdtempSync(path.join(os.tmpdir(), "agent-term-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const env = { isSidechain: true, agentId: "a0000000000000001", cwd: "/opt/project", sessionId: "s0000000-1111", timestamp: "2026-12-20T20:00:00.000Z" };
const say = (text: string) => JSON.stringify({ ...env, type: "assistant", message: { id: `m-${text}`, model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text }] } }) + "\n";
const bash = (id: string, command: string) => JSON.stringify({ ...env, type: "assistant", message: { id: `m-${id}`, model: "claude-opus-5-5", role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } }) + "\n";
const out = (id: string, text: string) => JSON.stringify({ ...env, type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text }] } }) + "\n";
/** a big tool result, as a Read of a large file writes one */
const filler = (n: number) => JSON.stringify({ ...env, type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `r${n}`, content: "x ".repeat(40_000) }] } }) + "\n";

function file(name: string, body: string): string {
  const p = path.join(dir, name);
  writeFileSync(p, body);
  return p;
}

describe("the staff terminal's tail reader", () => {
  it("reads a 5 MB transcript from its tail only, then only what is appended", async () => {
    let body = say("the brief's answer at the head") + bash("head1", "echo from the head");
    while (body.length < 5 * 1024 * 1024) body += filler(body.length);
    body += say("near the end") + bash("t1", "npm test");
    const p = file("big.jsonl", body);
    const r = termReader(async () => p);
    const t0 = performance.now();
    const a = await r.read("s1", "a1", null);
    const ms = performance.now() - t0;
    assert.ok(a, "read");
    assert.equal(a.partial, true);
    assert.deepEqual(a.delta.steps.map((s) => s.text), ["near the end", "npm test"], "nothing of the head");
    assert.ok(ms < 500, `${ms} ms`);
    appendFileSync(p, out("t1", "ok 1\nok 2") + say("all green"));
    const b = await r.read("s1", "a1", a.delta.cursor);
    assert.equal(b!.delta.reset, false);
    assert.deepEqual(b!.delta.steps.map((s) => [s.text, s.out ?? null]), [
      ["npm test", "ok 1\nok 2"],
      ["all green", null],
    ]);
    const c = await r.read("s1", "a1", b!.delta.cursor);
    assert.deepEqual(c!.delta.steps, [], "unchanged: nothing");
  });

  it("a line half written waits for its end", async () => {
    const whole = say("first");
    const next = say("second");
    const p = file("half.jsonl", whole + next.slice(0, 30));
    const r = termReader(async () => p);
    const a = await r.read("s", "a", null);
    assert.equal(a!.partial, false);
    assert.deepEqual(a!.delta.steps.map((s) => s.text), ["first"]);
    appendFileSync(p, next.slice(30));
    const b = await r.read("s", "a", a!.delta.cursor);
    assert.deepEqual(b!.delta.steps.map((s) => s.text), ["second"]);
  });

  it("grown past its tail, replaced or cut: read again from its tail, the cursor starting over", async () => {
    const p = file("grow.jsonl", say("one"));
    const r = termReader(async () => p, { tail: 64 * 1024 });
    const a = await r.read("s", "a", null);
    appendFileSync(p, filler(1) + filler(2) + say("after a big jump"));
    const b = await r.read("s", "a", a!.delta.cursor);
    assert.equal(b!.delta.reset, true);
    assert.equal(b!.partial, true);
    assert.deepEqual(b!.delta.steps.map((s) => s.text), ["after a big jump"]);
    // replaced under the same name (another inode)
    const q = path.join(dir, "grow.tmp");
    writeFileSync(q, say("a new file"));
    renameSync(q, p);
    const c = await r.read("s", "a", b!.delta.cursor);
    assert.equal(c!.delta.reset, true);
    assert.deepEqual(c!.delta.steps.map((s) => s.text), ["a new file"]);
    rmSync(p);
    assert.equal(await r.read("s", "a", c!.delta.cursor), null, "gone: null");
  });

  it("an agent with no transcript: null; two asks at once share one read; the latest few kept", async () => {
    let resolved = 0;
    const p = file("shared.jsonl", say("hello"));
    const r = termReader(
      async (_s, agent) => {
        resolved++;
        return agent === "none" ? null : p;
      },
      { kept: 2 },
    );
    assert.equal(await r.read("s", "none", null), null);
    resolved = 0;
    const [x, y] = await Promise.all([r.read("s", "a1", null), r.read("s", "a1", null)]);
    assert.equal(resolved, 1);
    assert.deepEqual(x, y);
    await r.read("s", "a2", null);
    await r.read("s", "a3", null);
    assert.equal(r.size(), 2);
  });
});
