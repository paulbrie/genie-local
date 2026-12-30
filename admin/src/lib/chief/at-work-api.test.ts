// GET /api/chief/at-work (at-work-api.ts) on stand-ins: who reads it (anyone signed in), what's checked (the stream,
// an unknown thread), the chief's steps unreadable (no session, Codex, its transcript gone), a block at work with its
// lines and then only what changed since the cursor (all again for another parse's), a folded block's lines only when
// opened, a block whose reply posted kept once its steps leave the transcript read, one with nothing read left out,
// only the chief's own session read, and the database not ready.
import { strict as assert } from "node:assert";
import { beforeEach, describe, it } from "node:test";

import type { Viewer } from "./api";
import { atWorkApi, keptBlocks, type AtWorkDeps, type KeptBlocks } from "./at-work-api";
import type { ChiefState, WorkData, WorkMessage } from "./at-work-core";
import { ingestWorkLine, newWorkParse, type WorkParse } from "./at-work-parse";
import { ChiefNotReady } from "./store";

const T0 = Date.parse("2026-12-30T10:00:00.000Z");
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();
const date = (s: number) => new Date(T0 + s * 1000);
const PAUL: Viewer = { subject: "user:paul@example.com", userId: 1, name: "Paul", admin: true };
const IOANA: Viewer = { subject: "user:ioana@example.com", userId: 3, name: "Ioana", admin: false };
const base = (s: number) => ({ isSidechain: false, cwd: "/opt/project", sessionId: "c0ffee00-1111", timestamp: iso(s) });
const line = (o: Record<string, unknown>) => JSON.stringify(o);
const prompt = (s: number) => line({ ...base(s), type: "user", message: { role: "user", content: 'Chat: 1 new message from "Paul" on the Chief of Staff page (main chat). Read it with: npm --prefix /opt/project/admin run -s cos -- chat unread' } });
const bash = (s: number, id: string, description: string) => line({ ...base(s), type: "assistant", message: { id: `m${id}`, role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "true", description } }] } });
const done = (s: number, id: string) => line({ ...base(s), type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "the output, never sent" }] } });

let viewer: Viewer | null;
let parse: WorkParse;
let messages: WorkMessage[];
let threads: Set<number>;
let chief: { session: string | null; state: ChiefState; why: string | null };
let asked: string[];
let kept: KeptBlocks;
let now: Date;

const feed = (...lines: string[]) => {
  for (const l of lines) ingestWorkLine(parse, l);
};
const deps = (over: Partial<AtWorkDeps> = {}): AtWorkDeps => ({
  who: async () => viewer,
  threadExists: async (id) => threads.has(id),
  messages: async (threadId) => messages.filter((m) => m.threadId === threadId),
  chief: async () => chief,
  read: async (session) => {
    asked.push(session);
    return session === "gone" ? null : { partial: false, parse };
  },
  kept,
  now: () => now,
  ...over,
});
const read = async (q: string, d = deps()) => {
  const res = await atWorkApi(d).get(new Request(`http://localhost/api/chief/at-work${q}`));
  return { status: res.status, json: (await res.json()) as WorkData & { error?: string }, cache: res.headers.get("cache-control") };
};

beforeEach(() => {
  viewer = PAUL;
  parse = newWorkParse(true);
  feed(prompt(5), bash(9, "a", "Read the new message"), done(10, "a"), bash(20, "b", "Run the tests"));
  messages = [{ id: 12, threadId: null, toldAt: date(5.1), readAt: date(10), answeredAt: null }];
  threads = new Set([22]);
  chief = { session: "c0ffee00-1111", state: "working", why: null };
  asked = [];
  kept = keptBlocks();
  now = date(30);
});

describe("GET /api/chief/at-work", () => {
  it("401 signed out; 400 without a stream; a member reads it; no-store", async () => {
    viewer = null;
    assert.equal((await read("?stream=main")).status, 401);
    assert.deepEqual(asked, []);
    viewer = IOANA;
    for (const q of ["", "?stream=", "?stream=abc", "?stream=0", "?stream=-1", "?stream=1.5"]) assert.equal((await read(q)).status, 400, q);
    const r = await read("?stream=main");
    assert.equal(r.status, 200);
    assert.equal(r.cache, "no-store");
    assert.equal(r.json.stream, "main");
  });

  it("an unknown thread: 404; a thread with nothing told: no block, nothing read", async () => {
    const r = await read("?stream=77");
    assert.equal(r.status, 404);
    assert.match(r.json.error!, /no thread T-77/);
    const n = await read("?stream=22");
    assert.equal(n.status, 200);
    assert.deepEqual(n.json.blocks, []);
    assert.equal(n.json.stream, 22);
    assert.deepEqual(asked, []);
  });

  it("the chief's steps unreadable: known false, why, no block; only the chief's own session is read", async () => {
    chief = { session: null, state: null, why: "The chief runs Codex now: its steps aren't in a transcript the admin reads." };
    const c = await read("?stream=main");
    assert.equal(c.json.known, false);
    assert.match(c.json.why!, /Codex/);
    assert.deepEqual(c.json.blocks, []);
    assert.deepEqual(asked, []);
    chief = { session: "gone", state: "idle", why: null };
    const g = await read("?stream=main");
    assert.equal(g.json.known, false);
    assert.match(g.json.why!, /transcript/);
    chief = { session: "c0ffee00-1111", state: "working", why: null };
    await read("?stream=main");
    assert.deepEqual(asked, ["gone", "c0ffee00-1111"]);
  });

  it("a block at work: its lines, then only what changed since the cursor; all again for another parse's cursor", async () => {
    const a = await read("?stream=main");
    assert.equal(a.json.known, true);
    assert.equal(a.json.reset, true);
    const [b] = a.json.blocks;
    assert.equal(b.state, "live");
    assert.equal(b.doing, "running a command");
    assert.deepEqual(b.lines!.map((s) => [s.text, s.state]), [["Read the new message", "ok"], ["Run the tests", "run"]]);
    assert.ok(!JSON.stringify(a.json).includes("never sent"), "never a command's output");
    feed(done(40, "b"), bash(41, "c", "Reply to Paul"));
    now = date(42);
    const d = await read(`?stream=main&since=${encodeURIComponent(a.json.cursor!)}`);
    assert.equal(d.json.reset, false);
    assert.deepEqual(d.json.blocks[0].lines!.map((s) => [s.text, s.state]), [["Run the tests", "ok"], ["Reply to Paul", "run"]]);
    const same = await read(`?stream=main&since=${encodeURIComponent(d.json.cursor!)}`);
    assert.deepEqual(same.json.blocks[0].lines, []);
    const other = await read("?stream=main&since=zzzw9.3");
    assert.equal(other.json.reset, true);
    assert.equal(other.json.blocks[0].lines!.length, 3);
  });

  it("its reply posted: folded, its lines only when opened (all of them), kept once they leave the transcript read", async () => {
    feed(done(40, "b"), bash(41, "c", "Reply to Paul"), done(42, "c"));
    messages[0].answeredAt = date(41.5);
    now = date(50);
    const f = await read("?stream=main");
    const [b] = f.json.blocks;
    assert.equal(b.state, "done");
    assert.equal(b.lines, undefined);
    assert.equal(b.commands, 3);
    const o = await read("?stream=main&open=12,99,x");
    assert.equal(o.json.blocks[0].full, true);
    assert.deepEqual(o.json.blocks[0].lines!.map((s) => s.text), ["Read the new message", "Run the tests", "Reply to Paul"]);
    assert.equal(kept.size(), 1);
    // (the transcript read again from a later tail: nothing of that work in it, the block as it was)
    parse = newWorkParse(false);
    feed(bash(900, "z", "Later work"));
    const k = await read("?stream=main&open=12");
    assert.equal(k.json.blocks[0].state, "done");
    assert.deepEqual(k.json.blocks[0].lines!.map((s) => s.text), ["Read the new message", "Run the tests", "Reply to Paul"]);
    // (and with the chief's steps unreadable now, still there)
    chief = { session: null, state: null, why: "No Chief of Staff terminal." };
    const u = await read("?stream=main");
    assert.equal(u.json.known, false);
    assert.equal(u.json.blocks[0].id, 12);
  });

  it("a reply whose command hasn't been answered yet isn't kept until it is (or a minute after)", async () => {
    feed(done(40, "b"), bash(41, "c", "Reply to Paul"));
    messages[0].answeredAt = date(41.5);
    now = date(42);
    assert.equal((await read("?stream=main")).json.blocks[0].state, "done");
    assert.equal(kept.size(), 0);
    now = date(120);
    await read("?stream=main");
    assert.equal(kept.size(), 1);
  });

  it("answered with nothing of its work read: no block (its pill as before)", async () => {
    messages = [{ id: 11, threadId: null, toldAt: date(-500), readAt: date(-499), answeredAt: date(-400) }];
    parse = newWorkParse(false);
    feed(bash(20, "b", "Run the tests"));
    assert.deepEqual((await read("?stream=main")).json.blocks, []);
  });

  it("the database not ready: 503", async () => {
    const r = await read(
      "?stream=main",
      deps({
        messages: async () => {
          throw new ChiefNotReady();
        },
      }),
    );
    assert.equal(r.status, 503);
  });
});
