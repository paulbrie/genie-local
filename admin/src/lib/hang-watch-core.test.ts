import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  browserOf,
  frameScripts,
  type HangContext,
  hangNoteSchema,
  initialWatch,
  noteLine,
  pagePath,
  STALL_MS,
  sumRecent,
  type WatchEvent,
  type WatchState,
  watchStep,
} from "./hang-watch-core";

const ctx: HangContext = {
  page: "/projects/admin-v3/tasks",
  uptimeS: 42,
  dpr: 2,
  terms: [
    { name: "Chief of Staff", size: "126x34", shown: true, open: true, renderer: "dom", rx: 86_000, msgs: 40, maxMsg: 9000 },
    { name: "tui", size: "235x50", shown: false, open: true, renderer: "dom", rx: 0, msgs: 0, maxMsg: 0 },
  ],
};

/** Runs events through watchStep, the reports in order. */
function run(events: WatchEvent[], start = 0): { state: WatchState; reports: { kind: string; ms: number }[] } {
  let state = initialWatch(start);
  const reports: { kind: string; ms: number }[] = [];
  for (const e of events) {
    const r = watchStep(state, e);
    state = r.state;
    if (r.report) reports.push({ kind: r.report.kind, ms: r.report.ms });
  }
  return { state, reports };
}

/** A tick every second from `from` to `to` (inclusive). */
const ticks = (from: number, to: number): WatchEvent[] =>
  Array.from({ length: Math.floor((to - from) / 1000) + 1 }, (_, i) => ({ kind: "tick", at: from + i * 1000 }));

describe("hang-watch-core", () => {
  it("says nothing while the page beats", () => {
    const events: WatchEvent[] = [];
    for (let t = 1000; t <= 60_000; t += 1000) events.push({ kind: "beat", at: t - 300, hidden: false, ctx }, { kind: "tick", at: t });
    assert.deepEqual(run(events).reports, []);
  });

  it("calls a page stalled once, STALL_MS after its last beat, and answered again with the whole length", () => {
    const events: WatchEvent[] = [{ kind: "beat", at: 1000, hidden: false, ctx }, ...ticks(1500, 30_500), { kind: "beat", at: 31_000, hidden: false }];
    const { reports } = run(events);
    // the first tick at least STALL_MS after the beat at 1000 is the one at 6500
    assert.deepEqual(reports, [
      { kind: "stalled", ms: 5500 },
      { kind: "recovered", ms: 30_000 },
    ]);
  });

  it("does not call a page stalled a moment early", () => {
    const { reports } = run([{ kind: "beat", at: 1000, hidden: false }, ...ticks(1001, 1000 + STALL_MS - 1)]);
    assert.deepEqual(reports, []);
  });

  it("carries what the page was doing at its last beat", () => {
    let s = watchStep(initialWatch(0), { kind: "beat", at: 1000, hidden: false, ctx }).state;
    const found = [];
    for (const e of ticks(2000, 7000)) {
      const r = watchStep(s, e);
      s = r.state;
      if (r.report) found.push(r.report);
    }
    assert.equal(found.length, 1);
    assert.equal(found[0].kind, "stalled");
    assert.deepEqual(found[0].ctx, ctx);
  });

  it("never judges a hidden tab (its timers are throttled), and judges it again once shown", () => {
    const hidden = run([{ kind: "beat", at: 1000, hidden: true, ctx }, ...ticks(2000, 120_000)]);
    assert.deepEqual(hidden.reports, []);
    const shownAgain = run([{ kind: "beat", at: 1000, hidden: true }, ...ticks(2000, 9000), { kind: "beat", at: 9500, hidden: false }, ...ticks(10_000, 16_000)]);
    assert.deepEqual(shownAgain.reports, [{ kind: "stalled", ms: 15_000 - 9500 }]);
  });

  it("takes a late tick (the computer slept) as a fresh start, not a stall", () => {
    const { reports } = run([{ kind: "beat", at: 1000, hidden: false }, { kind: "tick", at: 2000 }, { kind: "tick", at: 600_000 }, { kind: "beat", at: 600_400, hidden: false }, { kind: "tick", at: 601_000 }]);
    assert.deepEqual(reports, []);
  });

  it("keeps a long frame's longest scripts, where they are and never more", () => {
    const got = frameScripts([
      { invoker: "WebSocket.onmessage", invokerType: "event-listener", sourceURL: "https://box.example/admin/_next/static/chunks/42.js?v=1#x", sourceFunctionName: "onmessage", sourceCharPosition: 1234, duration: 4100.6 },
      { invoker: "TimerHandler:setInterval", invokerType: "user-callback", sourceURL: "https://box.example/admin/_next/static/chunks/7.js", duration: 12 },
      { invoker: "x".repeat(500), invokerType: "classic-script", sourceURL: "not a url?q=secret", sourceCharPosition: -1, duration: 900 },
      { duration: 1 },
    ]);
    assert.equal(got.length, 3);
    assert.deepEqual(got[0], { invoker: "WebSocket.onmessage", type: "event-listener", source: "/admin/_next/static/chunks/42.js:1234", fn: "onmessage", ms: 4101 });
    assert.equal(got[1].invoker.length, 120);
    assert.equal(got[1].source, "not a url");
    assert.equal(got[2].ms, 12);
    assert.deepEqual(frameScripts(undefined), []);
  });

  it("names the page within the admin and sums a terminal's last seconds", () => {
    assert.equal(pagePath("/admin/projects/x/tasks", "/admin"), "/projects/x/tasks");
    assert.equal(pagePath("/admin", "/admin"), "/");
    assert.equal(pagePath("/administer", "/admin"), "/administer");
    assert.equal(pagePath("/terminals", ""), "/terminals");
    assert.deepEqual(sumRecent([{ rx: 10, msgs: 1, maxMsg: 10 }, { rx: 300, msgs: 3, maxMsg: 200 }]), { rx: 310, msgs: 4, maxMsg: 200 });
    assert.deepEqual(sumRecent([]), { rx: 0, msgs: 0, maxMsg: 0 });
  });

  it("takes only a bounded note of the expected shape", () => {
    assert.ok(hangNoteSchema.safeParse({ kind: "stalled", ms: 5000, ctx }).success);
    assert.ok(hangNoteSchema.safeParse({ kind: "recovered", ms: 18_000, ctx: null }).success);
    assert.ok(hangNoteSchema.safeParse({ kind: "long-frame", ms: 1200, ctx, scripts: frameScripts([{ invoker: "a", duration: 1200 }]) }).success);
    // a tab still on a build from before the canvas addon went
    assert.ok(hangNoteSchema.safeParse({ kind: "stalled", ms: 5000, ctx: { ...ctx, terms: [{ ...ctx.terms[0], renderer: "canvas" }] } }).success);
    for (const bad of [
      null,
      {},
      { kind: "other", ms: 1, ctx: null },
      { kind: "stalled", ms: -1, ctx: null },
      { kind: "stalled", ms: 1.5, ctx: null },
      { kind: "stalled", ms: 1, ctx: { ...ctx, page: "/".repeat(201) } },
      { kind: "stalled", ms: 1, ctx: { ...ctx, terms: Array(41).fill(ctx.terms[0]) } },
      { kind: "stalled", ms: 1, ctx: { ...ctx, terms: [{ ...ctx.terms[0], renderer: "webgl" }] } },
    ]) {
      assert.equal(hangNoteSchema.safeParse(bad).success, false, JSON.stringify(bad)?.slice(0, 80));
    }
  });

  it("names the browser by its name and major alone", () => {
    const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
    assert.equal(browserOf(mac, '"macOS"'), "Chrome 159 · macOS");
    assert.equal(browserOf(mac, null), "Chrome 159 · macOS");
    assert.equal(browserOf(`${mac} Edg/158.0.1`, '"Windows"'), "Edge 158 · Windows");
    assert.equal(browserOf("Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0", null), "Firefox 140 · Linux");
    assert.equal(browserOf("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Safari/605.1.15", null), "Safari 19 · macOS");
    assert.equal(browserOf("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.8154.6 Safari/537.36", null), "Chrome 159 · Linux");
    assert.equal(browserOf(null, null), "unknown");
  });

  it("writes one line, with no terminal's content and no line breaks", () => {
    const line = noteLine({ kind: "stalled", ms: 5200, ctx: { ...ctx, terms: [{ ...ctx.terms[0], name: "evil\nname" }, ctx.terms[1]] } }, "Chrome 159 · macOS");
    assert.equal(
      line,
      "[client-hang] page stalled 5.2 s so far (Chrome 159 · macOS) on /projects/admin-v3/tasks, 42 s after load, dpr 2; " +
        "terminals: evil name 126x34 dom rx 86000/40 max 9000, tui 235x50 dom hidden rx 0/0 max 0",
    );
    assert.equal(noteLine({ kind: "recovered", ms: 18_250, ctx: null }, "unknown"), "[client-hang] page answered again after 18.3 s (unknown)");
    assert.match(
      noteLine({ kind: "long-frame", ms: 1300, ctx: null, scripts: [{ invoker: "WebSocket.onmessage", type: "event-listener", source: "/a.js:1", fn: "", ms: 1290 }] }, "Chrome 159"),
      /^\[client-hang\] long frame 1300 ms \(Chrome 159\); scripts: 1290 ms event-listener WebSocket\.onmessage \/a\.js:1$/,
    );
  });
});
