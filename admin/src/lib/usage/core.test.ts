// The Usage tab's pure parts (core.ts, prices.ts): the UTC days and their buckets, the rows by model, the joins to
// threads and projects, the money at list price, the words.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import {
  addBucket,
  addDays,
  bucketOf,
  chartOf,
  claudeFamily,
  compactTokens,
  dayWindow,
  dollars,
  exactTokens,
  groupRows,
  headerLine,
  isDay,
  minutesWords,
  modelIdLabel,
  modelRows,
  moneyWords,
  orderRows,
  priceTokens,
  rowKeyOf,
  rowName,
  sinceSentence,
  totalOf,
  utcDay,
  zeroRanged,
  zoneNote,
  type ModelSum,
  type Tokens,
  type UnitSum,
} from "./core";
import { PRICES, priceId, priceOf } from "./prices";

const tk = (input: number, output: number, cacheRead = 0, cacheWrite = 0, cacheWrite1h = 0, calls = 1): Tokens => ({ input, output, cacheRead, cacheWrite, cacheWrite1h, calls });

describe("days are UTC days", () => {
  it("a time's UTC day, whatever the zone it was written in", () => {
    assert.equal(utcDay("2026-12-20T23:59:59.999Z"), "2026-12-20");
    assert.equal(utcDay("2026-12-21T01:30:00+02:00"), "2026-12-20");
    assert.equal(utcDay("2026-12-20T22:30:00-02:00"), "2026-12-21");
    assert.equal(utcDay("not a time"), null);
    assert.equal(utcDay(null), null);
    assert.ok(isDay("2026-12-20"));
    assert.ok(!isDay("2026-02-30"));
  });

  it("today, the last 7 days (today and the 6 before) and the chart's 14, across a month and a year", () => {
    const w = dayWindow(new Date("2027-01-02T00:10:00Z"));
    assert.deepEqual(w, { today: "2027-01-02", weekFrom: "2026-12-27", chartFrom: "2026-12-20" });
    assert.equal(addDays("2026-12-31", 1), "2027-01-01");
    assert.equal(bucketOf("2027-01-02", w), "today");
    assert.equal(bucketOf("2026-12-27", w), "week");
    assert.equal(bucketOf("2026-12-26", w), "old");
    // (a day ahead of the clock counts as today, never lost)
    assert.equal(bucketOf("2027-01-03", w), "today");
    // just before midnight UTC is yesterday for the table, even when it is already the next day in Bucharest
    assert.equal(bucketOf(utcDay("2027-01-01T23:59:00Z")!, w), "week");
  });

  it("the ranges hold each other: today is in the 7 days, both in since the start", () => {
    const r = zeroRanged();
    addBucket(r, "today", tk(1, 2));
    addBucket(r, "week", tk(10, 20));
    addBucket(r, "old", tk(100, 200));
    assert.equal(totalOf(r.today), 3);
    assert.equal(totalOf(r.week), 33);
    assert.equal(totalOf(r.all), 333);
  });

  it("says when today began in the viewer's zone", () => {
    assert.equal(zoneNote("2026-12-20", "Europe/Bucharest"), "Days are UTC days: today began at 02:00 your time.");
    assert.equal(zoneNote("2026-12-20", "UTC"), "Days are UTC days.");
    assert.equal(zoneNote("2026-07-20", "America/New_York"), "Days are UTC days: today began at 20:00 your time.");
  });
});

describe("rows by model", () => {
  it("one row per Claude family with its ids, one per Codex model, codex-box and Muse apart, Muse on the Mac listed not counted", () => {
    assert.equal(rowKeyOf("claude", "claude-opus-5-5"), "claude:opus");
    assert.equal(rowKeyOf("claude", "claude-haiku-5-5@long"), "claude:haiku");
    assert.equal(rowKeyOf("claude", "claude-mythos-5-2"), "claude:mythos");
    assert.equal(rowKeyOf("codex", "gpt-6.2-sol@long"), "codex:gpt-6.2-sol");
    assert.equal(rowKeyOf("codex_box", ""), "codex_box");
    assert.equal(rowName("claude:fable"), "Claude Fable");
    assert.equal(rowName("codex:gpt-6.2-sol"), "Codex (gpt-6.2-sol)");
    const sums: ModelSum[] = [
      { source: "claude", model: "claude-opus-5-5", bucket: "today", tokens: tk(100, 50, 1000, 200) },
      { source: "claude", model: "claude-opus-4-1-20250805", bucket: "old", tokens: tk(10, 5) },
      { source: "claude", model: "claude-fable-5-2", bucket: "week", tokens: tk(5000, 100) },
      { source: "codex", model: "gpt-6.2-sol", bucket: "today", tokens: tk(300, 30, 3000) },
      { source: "codex", model: "gpt-6.2-sol@long", bucket: "today", tokens: tk(1, 1, 1) },
      { source: "codex_box", model: "", bucket: "week", tokens: tk(7, 7) },
      { source: "muse_pod", model: "muse", bucket: "today", tokens: tk(40, 4) },
    ];
    const { rows, total } = modelRows(sums);
    assert.deepEqual(
      rows.map((r) => r.key),
      ["claude:fable", "codex:gpt-6.2-sol", "claude:opus", "muse_pod", "codex_box", "muse_mac"],
    );
    const opus = rows.find((r) => r.key === "claude:opus")!;
    assert.deepEqual(opus.ids, ["claude-opus-5-5", "claude-opus-4-1-20250805"]);
    assert.equal(totalOf(opus.tokens.today), 1350);
    assert.equal(totalOf(opus.tokens.week), 1350);
    assert.equal(totalOf(opus.tokens.all), 1365);
    assert.deepEqual(rows.find((r) => r.key === "codex:gpt-6.2-sol")!.ids, ["gpt-6.2-sol", "gpt-6.2-sol@long"]);
    assert.equal(rows.at(-1)!.counted, false);
    assert.equal(totalOf(total.tokens.today), 1350 + 3333 + 44);
    assert.equal(totalOf(total.tokens.all), 1365 + 5100 + 3333 + 14 + 44);
    // ordered by the range shown, the ones not counted last
    assert.deepEqual(
      orderRows(rows, "today").map((r) => r.key),
      ["codex:gpt-6.2-sol", "claude:opus", "muse_pod", "claude:fable", "codex_box", "muse_mac"],
    );
    assert.equal(modelIdLabel("claude-haiku-5-5@long"), "claude-haiku-5-5 (requests over 100,000 prompt tokens)");
  });

  it("the chart: tokens per day per row, the last 14 days, each row in its fixed place in the stack", () => {
    const w = dayWindow(new Date("2026-12-20T12:00:00Z"));
    const c = chartOf(
      [
        { source: "claude", model: "claude-opus-5-5", day: "2026-12-20", tokens: tk(1, 1) },
        { source: "claude", model: "claude-opus-4-7", day: "2026-12-20", tokens: tk(1, 0) },
        { source: "claude", model: "claude-sonnet-5-5", day: "2026-12-07", tokens: tk(10, 0) },
        { source: "claude", model: "claude-sonnet-5-5", day: "2026-12-06", tokens: tk(99, 0) },
      ],
      w,
    );
    assert.equal(c.days.length, 14);
    assert.equal(c.days[0], "2026-12-07");
    assert.deepEqual(
      c.series.map((s) => [s.key, s.values[0], s.values[13]]),
      [
        ["claude:sonnet", 10, 0],
        ["claude:opus", 0, 3],
      ],
    );
    // (the order is the colours', not the weights')
    const d = chartOf(
      [
        { source: "claude", model: "claude-opus-5-5", day: "2026-12-20", tokens: tk(1, 0) },
        { source: "muse_pod", model: "muse", day: "2026-12-20", tokens: tk(5, 0) },
        { source: "claude", model: "claude-haiku-5-5", day: "2026-12-20", tokens: tk(9, 0) },
      ],
      w,
    );
    assert.deepEqual(
      d.series.map((s) => s.key),
      ["claude:haiku", "muse_pod", "claude:opus"],
    );
  });
});

describe("money at list price", () => {
  it("each price read from the provider's page, with its date and source", () => {
    for (const p of PRICES) {
      // (Opus 5.6 and Sonnet 5.6 came out on 2026-12-21 and were read the day after)
      assert.equal(p.checked, /-5-6$/.test(p.id) ? "2026-12-22" : "2026-12-20");
      assert.match(p.source, /^https:\/\/(platform\.claude\.com|developers\.openai\.com)\//);
    }
    assert.equal(priceId("claude-opus-4-1-20250805"), "claude-opus-4-1");
    assert.equal(priceId("claude-opus-5-5[1m]"), "claude-opus-5-5");
    assert.equal(priceId("claude-haiku-5-5@long"), "claude-haiku-5-5@long");
    assert.equal(priceOf("claude-3-5-sonnet-20241022"), null);
    assert.equal(priceOf("gpt-5.5"), null);
    assert.equal(priceOf("muse"), null);
  });

  it("input, output, cache reads and both cache writes at their own rates", () => {
    // Opus 5.5: $4 in, $20 out, $0.20 cache read, $5 a 5-minute write, $8 an hour's
    const usd = priceTokens("claude-opus-5-5", tk(1_000_000, 1_000_000, 1_000_000, 2_000_000, 1_000_000));
    assert.equal(usd, 4 + 20 + 0.2 + 5 + 8);
    // GPT-6.2 Sol, short: $2 in, $10 out, $0.10 cached; long: $4, $15, $0.20
    assert.equal(priceTokens("gpt-6.2-sol", tk(1_000_000, 1_000_000, 1_000_000)), 12.1);
    assert.equal(priceTokens("gpt-6.2-sol@long", tk(1_000_000, 1_000_000, 1_000_000)), 19.2);
    assert.equal(priceTokens("claude-haiku-5-5@long", tk(1_000_000, 0)), 0.5);
    assert.equal(priceTokens("claude-sonnet-4-5-20250929", tk(1_000_000, 0)), 3);
    assert.equal(priceTokens("codex-box's unknown model", tk(1, 1)), null);
  });

  it("Claude Opus 5.6 and Sonnet 5.6: priced, at the 5.5 models' rates, in their families", () => {
    // Opus 5.6: $4 in, $20 out, $0.20 cache read, $5 a 5-minute write, $8 an hour's
    assert.equal(priceTokens("claude-opus-5-6", tk(1_000_000, 1_000_000, 1_000_000, 2_000_000, 1_000_000)), 4 + 20 + 0.2 + 5 + 8);
    // Sonnet 5.6: $2 in, $10 out, $0.10 cache read, $2.50 a 5-minute write, $4 an hour's
    assert.equal(priceTokens("claude-sonnet-5-6[1m]", tk(1_000_000, 1_000_000, 1_000_000, 2_000_000, 1_000_000)), 2 + 10 + 0.1 + 2.5 + 4);
    assert.equal(priceOf("claude-opus-5-6")?.name, "Claude Opus 5.6");
    assert.equal(priceOf("claude-sonnet-5-6")?.name, "Claude Sonnet 5.6");
    assert.equal(claudeFamily("claude-opus-5-6"), "opus");
    assert.equal(claudeFamily("claude-sonnet-5-6"), "sonnet");
  });

  it("a row's estimate: dollars for what's priced, the rest not priced, Muse your own hardware", () => {
    const { rows, total } = modelRows([
      { source: "claude", model: "claude-opus-5-5", bucket: "today", tokens: tk(1_000_000, 0) },
      { source: "claude", model: "claude-opus-9-9", bucket: "today", tokens: tk(500, 0) },
      { source: "codex_box", model: "", bucket: "today", tokens: tk(10, 0) },
      { source: "muse_pod", model: "muse", bucket: "today", tokens: tk(5, 5) },
    ]);
    const opus = rows.find((r) => r.key === "claude:opus")!.money.today;
    assert.deepEqual(opus, { usd: 4, unpriced: 500, own: 0 });
    assert.deepEqual(moneyWords(opus), { text: "$4.00", note: "plus 500 tokens not priced" });
    assert.deepEqual(moneyWords(rows.find((r) => r.key === "codex_box")!.money.today), { text: "not priced", note: "no verified list price: left blank" });
    assert.deepEqual(moneyWords(rows.find((r) => r.key === "muse_pod")!.money.today), { text: "your own hardware", note: null });
    assert.deepEqual(moneyWords(rows.find((r) => r.key === "muse_mac")!.money.today), { text: "—", note: null });
    assert.deepEqual(total.money.today, { usd: 4, unpriced: 510, own: 10 });
    assert.equal(dollars(0.004), "< $0.01");
    assert.equal(dollars(1234.4), "$1,234");
  });
});

describe("by thread and by project", () => {
  const u = (over: Partial<UnitSum>): UnitSum => ({ source: "claude", session: "s-chief", agent: "", model: "claude-opus-5-5", project: "", chief: false, bucket: "today", tokens: tk(10, 1), ...over });

  it("a thread's staffers by their agent ids, the chief's own session apart, its other agents, other sessions and the unjoined", () => {
    const units: UnitSum[] = [
      u({ chief: true, tokens: tk(1000, 100) }),
      u({ chief: true, bucket: "old", tokens: tk(1, 1) }),
      u({ agent: "a111", model: "claude-sonnet-5-5", tokens: tk(200, 20) }),
      u({ agent: "a111", model: "claude-sonnet-5-5", bucket: "week", tokens: tk(5, 5) }),
      u({ agent: "a222", model: "claude-fable-5-2", tokens: tk(300, 30) }),
      u({ agent: "a333", tokens: tk(40, 4) }),
      // an older chief session nobody marked: known as the chief's by its staffer, a444, named in T-7
      u({ session: "s-old", tokens: tk(9, 0), bucket: "old" }),
      u({ session: "s-old", agent: "a444", tokens: tk(8, 0), bucket: "old" }),
      u({ session: "s-other", tokens: tk(70, 7) }),
      u({ source: "codex", session: "c1", agent: "", model: "gpt-6.2-sol", tokens: tk(50, 5) }),
      u({ source: "codex_box", session: "armata-job-1", model: "", project: "armata", tokens: tk(60, 6) }),
      u({ source: "muse_pod", session: "", model: "muse", tokens: tk(3, 3) }),
    ];
    const { groups, projects } = groupRows(
      units,
      [
        { threadId: 4, agentId: "a111" },
        { threadId: 4, agentId: "a222" },
        { threadId: 9, agentId: "a111" },
        { threadId: 7, agentId: "a444" },
      ],
      [
        { id: 4, title: "Usage tab", project: "admin", closed: false },
        { id: 7, title: "Old work", project: null, closed: true },
      ],
    );
    assert.deepEqual(
      groups.map((g) => [g.key, totalOf(g.tokens.today), totalOf(g.tokens.all), g.agents]),
      [
        ["t4", 550, 560, 2],
        ["t7", 0, 8, 1],
        ["chief", 1100, 1111, 0],
        ["chief_agents", 44, 44, 0],
        ["other", 77, 77, 0],
        ["unjoined", 55 + 66 + 6, 55 + 66 + 6, 0],
      ],
    );
    // (a111 is named in T-4 and T-9: it counts for the first; s-old's own turns are the chief's)
    assert.ok(!groups.some((g) => g.key === "t9"));
    assert.equal(groups.find((g) => g.key === "t4")!.name, "T-4 Usage tab");
    assert.equal(groups.find((g) => g.key === "chief")!.tokens.all.input, 1010);
    assert.deepEqual(
      projects.map((p) => [p.key, p.name, totalOf(p.tokens.all), p.threads, p.jobs]),
      [
        ["admin", "admin", 560, 1, 0],
        ["armata", "armata", 66, 0, 1],
        ["none", "No project", 8, 1, 0],
      ],
    );
    const t4 = groups.find((g) => g.key === "t4")!;
    // Sonnet 5.5 205 in, 25 out; Fable 5.2 300 in, 30 out
    assert.ok(Math.abs(t4.money.all.usd - (205 * 2 + 25 * 10 + 300 * 8 + 30 * 40) / 1e6) < 1e-12);
  });

  it("nothing in a thread: only the chief's and the others' rows", () => {
    const { groups, projects } = groupRows([u({ chief: true })], [], []);
    assert.deepEqual(
      groups.map((g) => g.key),
      ["chief"],
    );
    assert.deepEqual(projects, []);
  });
});

describe("the words", () => {
  it("counts at a glance and exact", () => {
    assert.equal(compactTokens(950), "950");
    assert.equal(compactTokens(9_512), "9.51 k");
    assert.equal(compactTokens(81_200), "81.2 k");
    assert.equal(compactTokens(812_345), "812 k");
    assert.equal(compactTokens(999_950), "1 M");
    assert.equal(compactTokens(41_000_000), "41 M");
    assert.equal(compactTokens(41_234_567), "41.2 M");
    assert.equal(compactTokens(1_234_000_000), "1.23 B");
    assert.equal(exactTokens(41_234_567), "41,234,567");
    assert.equal(headerLine(41_234_567), "today: 41.2 M tokens");
    assert.equal(minutesWords(0), "none");
    assert.equal(minutesWords(45), "under a minute");
    assert.equal(minutesWords(750), "13 min");
  });

  it("what since the start covers, per source", () => {
    assert.equal(sinceSentence([]), "Nothing has been counted yet.");
    assert.equal(
      sinceSentence([
        { source: "muse_pod", oldest: "2026-12-19", newest: "2026-12-20" },
        { source: "claude", oldest: "2026-11-21", newest: "2026-12-20" },
      ]),
      '"Since the start" covers Claude from 2026-11-21 and Muse on the pod from 2026-12-19: the oldest records on this server when they were first counted, kept since (Claude Code deletes old transcripts; their totals stay here).',
    );
  });
});
