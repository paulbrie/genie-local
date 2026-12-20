// GET /api/chief/staff-terminal (staff-term-api.ts) on stand-ins: who reads it (anyone signed in), what's checked, an
// unknown thread, a thread with no staff, a staffer without an agent, the agent read being one of this thread's (never
// taken from the address), the cursor passed on only when it is one, and the chief's agents unknown.
import { strict as assert } from "node:assert";
import { beforeEach, describe, it } from "node:test";

import type { TermDelta } from "../agent-term-core";

import type { Viewer } from "./api";
import { staffTermApi, type StaffTermDeps } from "./staff-term-api";
import type { StaffTermData } from "./staff-term-core";
import { ChiefNotReady } from "./store";
import type { TeamAgentIn, TeamSource, ThreadWorkerIn } from "./team-core";

const T0 = new Date("2026-12-20T20:00:00Z");
const ago = (min: number) => new Date(T0.getTime() - min * 60_000);
const PAUL: Viewer = { subject: "user:paul@example.com", userId: 1, name: "Paul", admin: true };
const IOANA: Viewer = { subject: "user:ioana@example.com", userId: 3, name: "Ioana", admin: false };
const agent = (id: string, over: Partial<TeamAgentIn> = {}): TeamAgentIn => ({ id, title: `Agent ${id}`, role: "worker", family: "opus", model: "claude-opus-5-5", state: "running", startedAt: ago(10).toISOString(), lastAt: ago(0).toISOString(), doing: null, ...over });
const report = (name: string, over: Partial<ThreadWorkerIn> = {}): ThreadWorkerIn => ({ threadId: 22, threadTitle: "Stats per key", name, state: "running", note: null, agentId: null, startedAt: ago(10), updatedAt: ago(1), ...over });
const delta = (cursor: string): TermDelta => ({ cursor, reset: true, first: 1, steps: [{ n: 1, v: 1, at: null, kind: "cmd", text: "npm test", state: "run" }] });

let viewer: Viewer | null;
let team: TeamSource;
let workers: ThreadWorkerIn[];
let threads: Set<number>;
let asked: [string, string, string | null][];

const deps = (over: Partial<StaffTermDeps> = {}): StaffTermDeps => ({
  who: async () => viewer,
  threadExists: async (id) => threads.has(id),
  workers: async () => workers,
  team: async () => team,
  term: async (session, agentId, cursor) => {
    asked.push([session, agentId, cursor]);
    return agentId === "gone" ? null : { partial: false, delta: delta("e1.1") };
  },
  now: () => T0,
  ...over,
});
const read = async (q: string, d = deps()) => {
  const res = await staffTermApi(d).get(new Request(`http://localhost/api/chief/staff-terminal${q}`));
  return { status: res.status, json: (await res.json()) as StaffTermData & { error?: string }, cache: res.headers.get("cache-control") };
};

beforeEach(() => {
  viewer = PAUL;
  team = { known: true, terminal: "Chief of Staff", session: "c0ffee00-2222", agents: [agent("a1"), agent("a2", { lastAt: ago(3).toISOString() }), agent("a9")] };
  workers = [
    report("relay staffer", { agentId: "a1" }),
    report("reviewer", { agentId: "a2" }),
    report("codex", { model: "Codex (GPT-5.5)", startedAt: ago(30), updatedAt: ago(5) }),
    report("other builder", { threadId: 23, threadTitle: "Other", agentId: "a9" }),
  ];
  threads = new Set([22, 23, 24]);
  asked = [];
});

describe("GET /api/chief/staff-terminal", () => {
  it("401 signed out; 400 without a thread's number; a member reads it", async () => {
    viewer = null;
    assert.equal((await read("?thread=22")).status, 401);
    assert.deepEqual(asked, []);
    viewer = IOANA;
    assert.equal((await read("")).status, 400);
    assert.equal((await read("?thread=abc")).status, 400);
    assert.equal((await read("?thread=0")).status, 400);
    const r = await read("?thread=22");
    assert.equal(r.status, 200);
    assert.equal(r.cache, "no-store");
  });

  it("an unknown thread: 404; one with no staff: none, nothing read", async () => {
    const r = await read("?thread=77");
    assert.equal(r.status, 404);
    assert.match(r.json.error!, /no thread T-77/);
    const n = await read("?thread=24");
    assert.equal(n.status, 200);
    assert.deepEqual(n.json.staff, []);
    assert.equal(n.json.term, null);
    assert.deepEqual(asked, []);
  });

  it("the first staffer's steps by default; the one asked for; its cursor passed on", async () => {
    const a = await read("?thread=22");
    assert.deepEqual(a.json.staff.map((e) => e.name), ["relay staffer", "reviewer", "codex"]);
    assert.equal(a.json.picked, "a:a1");
    assert.equal(a.json.term?.state, "ok");
    assert.deepEqual(asked, [["c0ffee00-2222", "a1", null]]);
    const b = await read("?thread=22&staff=a%3Aa2&since=e1.1");
    assert.equal(b.json.picked, "a:a2");
    assert.deepEqual(asked.at(-1), ["c0ffee00-2222", "a2", "e1.1"]);
    await read("?thread=22&staff=a%3Aa2&since=..%2Fetc");
    assert.deepEqual(asked.at(-1), ["c0ffee00-2222", "a2", null], "a cursor that isn't one: none");
  });

  it("never another thread's agent: a key not of this thread's staff falls back to its first", async () => {
    const r = await read("?thread=22&staff=a%3Aa9");
    assert.equal(r.json.picked, "a:a1");
    assert.ok(!asked.some(([, a]) => a === "a9"));
    assert.ok(!JSON.stringify(r.json).includes("other builder"));
  });

  it("a staffer without an agent: listed, no terminal, nothing read", async () => {
    const r = await read("?thread=22&staff=w%3A22%3Acodex");
    assert.equal(r.json.picked, "w:22:codex");
    assert.equal(r.json.term, null);
    const codex = r.json.staff.find((e) => e.name === "codex")!;
    assert.equal(codex.agentId, null);
    assert.equal(codex.model, "Codex (GPT-5.5)");
    assert.deepEqual(asked, []);
  });

  it("an agent whose transcript is gone: missing; the chief's agents unknown: listed without terminals", async () => {
    team = { known: true, terminal: "Chief of Staff", session: "c0ffee00-2222", agents: [agent("gone")] };
    workers = [report("relay staffer", { agentId: "gone" })];
    const r = await read("?thread=22");
    assert.deepEqual(r.json.term, { key: "a:gone", agent: "gone", state: "missing" });
    team = { known: false, why: "There's no Chief of Staff terminal." };
    asked = [];
    const u = await read("?thread=22");
    assert.equal(u.json.known, false);
    assert.equal(u.json.why, "There's no Chief of Staff terminal.");
    assert.deepEqual(u.json.staff.map((e) => [e.name, e.agentId]), [["relay staffer", null]]);
    assert.equal(u.json.term, null);
    assert.deepEqual(asked, []);
  });

  it("the team's read failing is the team unknown; the chat not migrated: 503", async () => {
    const r = await read("?thread=22", deps({ team: async () => Promise.reject(new Error("boom")) }));
    assert.equal(r.status, 200);
    assert.equal(r.json.known, false);
    const n = await read("?thread=22", deps({ workers: async () => Promise.reject(new ChiefNotReady()), threadExists: async () => Promise.reject(new ChiefNotReady()) }));
    assert.equal(n.status, 503);
  });
});
