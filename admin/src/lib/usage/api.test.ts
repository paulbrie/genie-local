// The Usage tab's routes (api.ts) with a store in memory: admins only, the data's shape and figures, the header's
// total, the database before migration 0055 said in words, a source missing.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import type { Viewer } from "../chief/api";
import { usageApi, type Reading, type TotalData, type UsageApiDeps, type UsageData } from "./api";
import type { Tokens } from "./core";
import type { RollupReport } from "./rollup";
import { UsageNotReady } from "./store";

const tk = (input: number, output: number, cacheRead = 0, cacheWrite = 0): Tokens => ({ input, output, cacheRead, cacheWrite, cacheWrite1h: 0, calls: 1 });
const ADMIN: Viewer = { subject: "admin", userId: null, name: "Admin", admin: true };
const MEMBER: Viewer = { subject: "user:m@example.com", userId: 7, name: "Mira", admin: false };
const req = (who: string) => new Request(`http://x/api/chief/usage?as=${who}`);
const NOW = new Date("2026-12-20T12:00:00Z");

const report: RollupReport = {
  at: NOW.toISOString(),
  ms: 12,
  pending: 0,
  moved: 0,
  sources: [
    { source: "claude", root: "/h/.claude/projects", found: true, files: 3, read: 3, bytes: 100, error: null },
    { source: "codex", root: "/h/.codex", found: false, files: 0, read: 0, bytes: 0, error: null },
    { source: "codex_box", root: "/r/.codex-box/jobs", found: true, files: 1, read: 1, bytes: 10, error: null },
    { source: "muse_pod", root: "/h/.local/state/muse/days", found: true, files: 1, read: 1, bytes: 10, error: null },
  ],
};

function deps(over: { ready?: boolean; calls?: string[] } = {}): UsageApiDeps {
  const calls = over.calls ?? [];
  const notReady = () => {
    throw new UsageNotReady();
  };
  return {
    who: async (r) => (new URL(r.url).searchParams.get("as") === "admin" ? ADMIN : new URL(r.url).searchParams.get("as") === "member" ? MEMBER : null),
    store: {
      threadUsage: async id => ({ tasks: [{ name: "task " + id, models: [] }] }),
      readSums: async () => {
        calls.push("readSums");
        if (over.ready === false) notReady();
        return {
          models: [
            { source: "claude", model: "claude-opus-5-5", bucket: "today", tokens: tk(1_000, 2_000, 30_000, 4_000) },
            { source: "claude", model: "claude-sonnet-5-5", bucket: "old", tokens: tk(500, 50) },
            { source: "muse_pod", model: "muse", bucket: "week", tokens: tk(900, 100) },
          ],
          units: [
            { source: "claude", session: "s1", agent: "", model: "claude-opus-5-5", project: "", chief: true, bucket: "today", tokens: tk(1_000, 2_000, 30_000, 4_000) },
            { source: "claude", session: "s1", agent: "a1", model: "claude-sonnet-5-5", project: "", chief: true, bucket: "old", tokens: tk(500, 50) },
            { source: "muse_pod", session: "", agent: "", model: "muse", project: "", chief: false, bucket: "week", tokens: tk(900, 100) },
          ],
          days: [{ source: "claude", model: "claude-opus-5-5", day: "2026-12-20", tokens: tk(1_000, 2_000, 30_000, 4_000) }],
          spans: [
            { source: "claude", oldest: "2026-11-20", newest: "2026-12-20" },
            { source: "muse_pod", oldest: "2026-12-19", newest: "2026-12-19" },
          ],
        };
      },
      dayTotal: async (day) => {
        calls.push(`dayTotal ${day}`);
        if (over.ready === false) notReady();
        return tk(1_000, 2_000, 30_000, 4_000);
      },
      staffLinks: async () => ({ staff: [{ threadId: 3, agentId: "a1" }], threads: [{ id: 3, title: "The usage tab", project: "admin", closed: false }] }),
      voiceSeconds: async () => ({ today: 90, week: 600, all: 6_000, calls: 12, since: "2026-12-16" }),
    },
    reading: async (waitMs): Promise<Reading> => {
      calls.push(`reading ${waitMs}`);
      return { running: false, lastAt: NOW.toISOString(), report, error: null };
    },
    places: { claude: "/h/.claude/projects", codex: "/h/.codex", codex_box: "/r/.codex-box/jobs", muse_pod: "/h/.local/state/muse/days" },
    now: () => NOW,
  };
}

describe("the usage routes", () => {
  it("only admins: a member gets 403 and nothing is read; no session 401", async () => {
    const calls: string[] = [];
    const api = usageApi(deps({ calls }));
    for (const [who, status] of [
      ["member", 403],
      ["nobody", 401],
    ] as const) {
      const a = await api.usage(req(who));
      const b = await api.total(req(who));
      assert.equal(a.status, status);
      assert.equal(b.status, status);
    }
    assert.deepEqual(calls, []);
    assert.equal(((await (await api.usage(req("member"))).json()) as { error: string }).error, "Only this server's admins see the usage.");
  });

  it("the tab's data: rows by model with their estimate, the total, by thread and project, the sources, the voice", async () => {
    const calls: string[] = [];
    const res = await usageApi(deps({ calls })).usage(req("admin"));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const d = (await res.json()) as Extract<UsageData, { ready: true }>;
    assert.ok(d.ready);
    assert.deepEqual(calls.slice(0, 1), ["reading 2500"]);
    assert.deepEqual(d.window, { today: "2026-12-20", weekFrom: "2026-12-14", chartFrom: "2026-12-07" });
    assert.deepEqual(
      d.models.map((m) => [m.key, m.counted]),
      [
        ["claude:opus", true],
        ["muse_pod", true],
        ["claude:sonnet", true],
        ["muse_mac", false],
      ],
    );
    const opus = d.models[0];
    assert.equal(opus.tokens.today.cacheRead, 30_000);
    // $4 × 0.001 + $20 × 0.002 + $0.20 × 0.03 + $5 × 0.004
    assert.ok(Math.abs(opus.money.today.usd - (0.004 + 0.04 + 0.006 + 0.02)) < 1e-12);
    assert.equal(d.total.tokens.all.input, 2_400);
    assert.equal(d.total.money.week.own, 1_000);
    assert.deepEqual(
      d.groups.map((g) => g.key),
      ["t3", "chief", "unjoined"],
    );
    assert.deepEqual(
      d.projects.map((p) => [p.key, p.tokens.all.output]),
      [["admin", 50]],
    );
    assert.equal(d.chart.days.length, 14);
    assert.deepEqual(
      d.chart.series.map((s) => [s.key, s.values[13]]),
      [["claude:opus", 37_000]],
    );
    assert.deepEqual(
      d.sources.map((s) => [s.key, s.found]),
      [
        ["claude", true],
        ["codex", false],
        ["codex_box", true],
        ["muse_pod", true],
        ["muse_mac", null],
        ["voice", null],
      ],
    );
    assert.match(d.sources[1].note, /Nothing found where it is read \(below\)\./);
    assert.equal(d.sources[1].where, "/h/.codex");
    assert.match(d.since, /Claude from 2026-11-20 and Muse on the pod from 2026-12-19/);
    assert.deepEqual(d.voice, { ready: true, today: 90, week: 600, all: 6_000, calls: 12, since: "2026-12-16" });
    assert.ok(d.notCounted.some((n) => n.includes("The Claude app")));
  });

  it("the header's total: today's UTC day, never waiting for a reading", async () => {
    const calls: string[] = [];
    const res = await usageApi(deps({ calls })).total(req("admin"));
    const t = (await res.json()) as Extract<TotalData, { ready: true }>;
    assert.deepEqual(t, { ready: true, day: "2026-12-20", total: 37_000, cacheRead: 30_000, tokens: tk(1_000, 2_000, 30_000, 4_000) });
    assert.deepEqual(calls, ["reading 0", "dayTotal 2026-12-20"]);
  });

  it("before migration 0055: both say so in words, 200, nothing else", async () => {
    const api = usageApi(deps({ ready: false }));
    const a = (await (await api.usage(req("admin"))).json()) as UsageData;
    assert.equal(a.ready, false);
    assert.match((a as { message: string }).message, /migration 0055/);
    const b = (await (await api.total(req("admin"))).json()) as TotalData;
    assert.equal(b.ready, false);
  });
});

it("restricts task totals to admins and returns just the requested thread", async () => {
  const api = usageApi(deps());
  const read = (user: string, id: string) => api.usage(new Request(req(user).url + "&thread=" + id));
  assert.equal((await read("member", "3")).status, 403);
  assert.equal((await read("admin", "-1")).status, 400);
  const data = await (await read("admin", "3")).json();
  assert.deepEqual(data.tasks, [{ name: "task 3", models: [] }]);
  assert.equal(data.groups, undefined);
});
