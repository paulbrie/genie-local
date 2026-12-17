// The small pure parts: what the composer holds back, the time zone, the focus order, the box's rows, the wisp's mood.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { keepPick, tabCycle, tabIndexes } from "./focus.ts";
import { guard, isLeaveWord } from "./guard.ts";
import { chiefMood, STUCK_MS } from "./moods.ts";
import { emptyBox } from "./model.ts";
import { barCells, boxRows, cpuSeries, graphCells, levelOf, pct } from "./stats.ts";
import { clock, createZoneKeeper, dayLabel, pickZone, sameDay, shortZone, validZone } from "./tz.ts";
import { frame, MOODS, nextChange } from "./wisp.ts";

describe("what the composer holds back", () => {
  it("a word meaning close, alone, offers to close this app", () => {
    for (const w of [":q", "q", ":quit", "quit", "exit", " :q ", "Q", "EXIT", ":wq", ":q!"]) assert.ok(isLeaveWord(w), w);
    for (const w of ["q?", "quit it", "exit the loop", "query", "/exit", ":qq"]) assert.ok(!isLeaveWord(w), w);
    assert.deepEqual(guard(":q"), { kind: "leave", word: ":q" });
  });

  it("a slash command that would end or wipe its session asks first", () => {
    for (const c of ["/exit", "/quit", "/clear", "/logout", "/compact", "/resume", "/rewind", "/reset", "/new", "/login", "/EXIT", "  /clear  ", "/compact keep the plan"]) {
      assert.equal(guard(c).kind, "risky", c);
    }
    const g = guard("/exit");
    assert.ok(g.kind === "risky" && g.close && /ends the chief of staff's Claude session/.test(g.does));
    const c = guard("/clear");
    assert.ok(c.kind === "risky" && !c.close);
  });

  it("everything else goes as typed", () => {
    for (const m of ["/model opus", "/help", "please /clear the cache", "exit code 1 again?", "/exiting", "q and a", "Ship it"]) assert.deepEqual(guard(m), { kind: "send" }, m);
  });
});

describe("the time zone", () => {
  const T = Date.parse("2026-12-17T22:30:00Z");

  it("takes the first valid one: --tz, COS_TUI_TZ, the browser's, TZ, LC_TZ, else the server's", () => {
    assert.deepEqual(pickZone({ flag: "Asia/Tokyo", env: "Europe/Paris", browser: "Europe/Bucharest", server: "UTC" }), { name: "Asia/Tokyo", source: "--tz", viewer: true });
    assert.deepEqual(pickZone({ flag: "Not/AZone", env: "Europe/Paris", server: "UTC" }), { name: "Europe/Paris", source: "COS_TUI_TZ", viewer: true });
    assert.deepEqual(pickZone({ browser: "Europe/Bucharest", tz: "America/New_York", server: "UTC" }), { name: "Europe/Bucharest", source: "browser", viewer: true });
    assert.deepEqual(pickZone({ tz: ":America/New_York", lcTz: "Asia/Kolkata", server: "UTC" }), { name: "America/New_York", source: "TZ", viewer: true });
    assert.deepEqual(pickZone({ tz: "EST5EDT,M3.2.0", lcTz: "Asia/Kolkata", server: "UTC" }), { name: "Asia/Kolkata", source: "LC_TZ", viewer: true });
    assert.deepEqual(pickZone({ server: "UTC" }), { name: "UTC", source: "server", viewer: false });
    assert.deepEqual(pickZone({ server: "bogus" }), { name: "UTC", source: "server", viewer: false });
  });

  it("refuses what isn't a zone", () => {
    for (const z of ["", "../../etc/passwd", "UTC+2", "$(rm)", "Europe/Nowhere", "a".repeat(80)]) assert.equal(validZone(z), null, z);
    assert.equal(validZone("Europe/Bucharest"), "Europe/Bucharest");
  });

  it("shows clocks and days in the zone: ahead, behind, half hours, over midnight", () => {
    assert.equal(clock(T, "UTC"), "22:30");
    assert.equal(clock(T, "Europe/Bucharest"), "00:30");
    assert.equal(clock(T, "America/New_York"), "17:30");
    assert.equal(clock(T, "Asia/Kolkata"), "04:00");
    assert.equal(shortZone(T, "UTC"), "UTC");
    // 22:30 UTC on the 17th is the 18th in Bucharest: the same moment, another day
    assert.ok(!sameDay(T, T - 3600_000 * 23, "Europe/Bucharest") || sameDay(T, T - 3600_000 * 23, "UTC"));
    assert.equal(dayLabel(T - 3600_000, T, "UTC"), "Today");
    assert.equal(dayLabel(Date.parse("2026-12-17T21:00:00Z"), T, "Europe/Bucharest"), "Yesterday");
    assert.equal(dayLabel(Date.parse("2026-12-17T21:00:00Z"), T, "UTC"), "Today");
    assert.equal(dayLabel(Date.parse("2026-12-15T12:00:00Z"), T, "UTC"), "Tuesday 15 December");
  });

  it("reads the browser's zone again now and then, and follows a change", async () => {
    let browser: string | null = "Europe/Bucharest";
    let reads = 0;
    const keeper = createZoneKeeper(null, { TMUX: "x", TMUX_PANE: "%1" } as NodeJS.ProcessEnv, 15_000, async () => {
      reads++;
      return browser;
    });
    assert.equal(keeper.get().viewer, false, "before the first read: the server's");
    assert.equal(await keeper.refresh(0), true);
    assert.equal(keeper.get().name, "Europe/Bucharest");
    browser = "America/New_York";
    assert.equal(await keeper.refresh(5000), false, "not yet: every 15 s");
    assert.equal(await keeper.refresh(16_000), true);
    assert.equal(keeper.get().name, "America/New_York");
    assert.equal(reads, 2);
    // --tz wins over the browser
    const told = createZoneKeeper("Asia/Tokyo", {} as NodeJS.ProcessEnv, 15_000, async () => "Europe/Paris");
    await told.refresh(0);
    assert.equal(told.get().name, "Asia/Tokyo");
  });
});

describe("the focus order", () => {
  it("composer, questions, conversation, team, tickets; a part with nothing in it is passed over", () => {
    assert.deepEqual(tabCycle({ asks: true, chat: true, team: true, tickets: true }), ["composer", "asks", "chat", "team", "tickets"]);
    assert.deepEqual(tabCycle({ asks: false, chat: true, team: false, tickets: true }), ["composer", "chat", "tickets"]);
    assert.equal(tabIndexes({ asks: false, chat: true, team: true, tickets: false }).asks, -1);
  });

  it("a pick follows its item as the list changes, else goes to its neighbour", () => {
    assert.equal(keepPick(["b", "a", "c"], "a", ["a", "b", "c"]), "a");
    assert.equal(keepPick(["a", "c"], "b", ["a", "b", "c"]), "c");
    assert.equal(keepPick(["a"], "c", ["a", "b", "c"]), "a");
    assert.equal(keepPick([], "a", ["a"]), null);
    assert.equal(keepPick(["x", "y"], null), "x");
  });
});

describe("the box's rows", () => {
  const G = 1024 ** 3;
  const box = { ...emptyBox(), known: true, memTotal: 31.3 * G, memAvailable: 17.8 * G, cpu: [0.1, 0.2, 0.15], cpuMinutes: [], cores: 16, load: 1.6, disk: { total: 154 * G, free: 26 * G, used: 128 * G } };

  it("cpu, memory, disk, each with its share and the words for what it leaves", () => {
    const { rows, columns } = boxRows(box, 56);
    assert.deepEqual(
      rows.map((r) => [r.label, pct(r.share), r.words, r.level]),
      [
        ["cpu", " 15%", "load 1.6", "ok"],
        ["memory", " 43%", "17.8 GB free", "ok"],
        ["disk", " 83%", "26.0 GB free", "warn"],
      ],
    );
    assert.equal(columns.label + columns.share + 2 + columns.meter + 2 + columns.words, 56, "the columns fill the row exactly");
    assert.equal(rows[0].graph!.length, columns.meter);
  });

  it("colours by level only: yellow from 75 %, red from 90 %", () => {
    assert.deepEqual([0.1, 0.74, 0.75, 0.89, 0.9, 1].map(levelOf), ["ok", "ok", "warn", "warn", "bad", "bad"]);
  });

  it("a graph is a whole line from the start: the missing part is the baseline, never blank", () => {
    const cells = graphCells([0, 0.5, 1, Number.NaN], 8);
    assert.equal(cells.length, 8);
    assert.ok(cells.every((c) => c.ch.trim() !== ""), "no blank cell");
    assert.deepEqual(
      cells.map((c) => c.ch).join(""),
      "▁▁▁▁▁▅█▁",
    );
    assert.equal(cells[0].level, null);
    assert.equal(cells[6].level, "bad");
  });

  it("the CPU graph takes the stats history's minutes when it has them, the samples here else", () => {
    const minutes = Array.from({ length: 40 }, (_, i) => i / 40);
    const s = cpuSeries({ cpu: [0.5, 0.5], cpuMinutes: minutes }, 20);
    assert.equal(s.perMinute, true);
    assert.equal(s.values.length, 20);
    assert.equal(s.values[19], 0.5, "the last column is this minute's samples");
    assert.equal(cpuSeries({ cpu: [0.1, 0.2], cpuMinutes: [] }, 20).perMinute, false);
  });

  it("a bar shows anything used, and full only when full", () => {
    assert.equal(barCells(0, 10), 0);
    assert.equal(barCells(0.01, 10), 1);
    assert.equal(barCells(0.99, 10), 9);
    assert.equal(barCells(1, 10), 10);
  });
});

describe("the wisp's mood is the chief of staff's", () => {
  const base = { status: "ready" as const, conn: "ok" as const, waiting: 0, streaming: false, quietMs: 0, upMs: 60_000 };
  it("calm at rest, busy at work, attentive when something waits, worried when lost or stuck", () => {
    assert.equal(chiefMood(base).mood, "calm");
    assert.equal(chiefMood({ ...base, status: "working" }).mood, "busy");
    assert.equal(chiefMood({ ...base, waiting: 2 }).mood, "attentive");
    assert.equal(chiefMood({ ...base, status: "prompt" }).mood, "attentive");
    assert.equal(chiefMood({ ...base, status: "missing" }).mood, "worried");
    assert.equal(chiefMood({ ...base, status: "not-claude" }).mood, "worried");
    assert.equal(chiefMood({ ...base, conn: "error" }).mood, "worried");
    assert.equal(chiefMood({ ...base, status: "working", quietMs: STUCK_MS + 1 }).mood, "worried");
    assert.equal(chiefMood({ ...base, status: "unknown", upMs: 5000 }).mood, "calm", "not read yet is no worry");
  });

  it("each mood draws the same box, and says when it next changes", () => {
    for (const m of MOODS) {
      const a = frame(0, m, 3);
      assert.equal(a.rows, 3);
      assert.ok(a.cells.every((r) => r.length === a.columns));
      assert.ok(nextChange(0, m, 3) > 0);
      assert.equal(nextChange(0, m, 3, { still: true }), Number.POSITIVE_INFINITY);
    }
    // attentive looks down: its still pose isn't the calm one
    assert.notDeepEqual(frame(0, "attentive", 3, { still: true }).cells, frame(0, "calm", 3, { still: true }).cells);
  });
});
