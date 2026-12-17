// Times in the viewer's zone (tz.ts): which zone wins, the clock, the zone's name, and log lines' times.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { clock, instant, localizeLine, offsetMinutes, pickZone, shortZone, validZone } from "./tz.ts";

const at = (iso: string) => Date.parse(iso);

describe("which zone", () => {
  it("takes only what Intl knows by name", () => {
    assert.equal(validZone("Europe/Bucharest"), "Europe/Bucharest");
    assert.equal(validZone(" America/New_York "), "America/New_York");
    assert.equal(validZone(":Asia/Kolkata"), "Asia/Kolkata", "POSIX's file form");
    assert.equal(validZone("UTC"), "UTC");
    assert.equal(validZone("Etc/GMT+3"), "Etc/GMT+3");
    for (const bad of ["", "Mars/Olympus_Mons", "+03:00", "UTC0", "CET-1CEST,M3.5.0,M10.5.0/3", "../../etc/passwd", "Europe/Bucharest; rm -rf /", null, undefined]) {
      assert.equal(validZone(bad), null, String(bad));
    }
  });

  it("goes --tz, SP_TZ, the browser, TZ, LC_TZ, then the server's", () => {
    const all = { flag: "Asia/Tokyo", spTz: "Europe/Paris", browser: "Europe/Bucharest", tz: "America/New_York", lcTz: "Asia/Kolkata", server: "Etc/UTC" };
    assert.deepEqual(pickZone(all), { name: "Asia/Tokyo", source: "--tz", viewer: true });
    assert.equal(pickZone({ ...all, flag: null }).source, "SP_TZ");
    assert.equal(pickZone({ ...all, flag: null, spTz: "" }).source, "browser");
    assert.equal(pickZone({ server: "Etc/UTC", tz: "America/New_York", lcTz: "Asia/Kolkata" }).name, "America/New_York");
    assert.equal(pickZone({ server: "Etc/UTC", lcTz: "Asia/Kolkata" }).name, "Asia/Kolkata");
  });

  it("passes over an unknown zone to the next, and falls back on the server's, not known to be the viewer's", () => {
    assert.deepEqual(pickZone({ flag: "Mars/Olympus_Mons", browser: "Europe/Bucharest", server: "Etc/UTC" }), { name: "Europe/Bucharest", source: "browser", viewer: true });
    assert.deepEqual(pickZone({ tz: "UTC0", lcTz: "nowhere", server: "Etc/UTC" }), { name: "Etc/UTC", source: "server", viewer: false });
    assert.deepEqual(pickZone({ server: "garbage" }), { name: "UTC", source: "server", viewer: false });
  });
});

describe("the clock", () => {
  const t = at("2026-12-17T19:20:05Z");

  it("is ahead in Bucharest and behind in New York", () => {
    assert.equal(clock(t, "Etc/UTC"), "19:20:05");
    assert.equal(clock(t, "Europe/Bucharest"), "21:20:05");
    assert.equal(clock(t, "America/New_York"), "14:20:05");
    assert.equal(clock(t, "America/New_York", false), "14:20");
  });

  it("follows daylight saving", () => {
    assert.equal(offsetMinutes(at("2026-07-01T12:00:00Z"), "Europe/Bucharest"), 180);
    assert.equal(offsetMinutes(at("2026-12-01T12:00:00Z"), "Europe/Bucharest"), 120);
    assert.equal(offsetMinutes(at("2026-07-01T12:00:00Z"), "America/New_York"), -240);
    assert.equal(offsetMinutes(at("2026-12-01T12:00:00Z"), "America/New_York"), -300);
  });

  it("keeps half-hour zones' minutes", () => {
    assert.equal(clock(t, "Asia/Kolkata"), "00:50:05");
    assert.equal(offsetMinutes(t, "Asia/Kolkata"), 330);
    assert.equal(clock(t, "Asia/Kathmandu"), "01:05:05", "and a quarter-hour one");
  });

  it("writes midnight as 00, never 24", () => {
    assert.equal(clock(at("2026-12-17T22:00:00Z"), "Europe/Bucharest"), "00:00:00");
  });

  it("names the zone shortly", () => {
    assert.equal(shortZone(t, "Etc/UTC"), "UTC");
    assert.equal(shortZone(t, "America/New_York"), "EST");
    assert.equal(shortZone(at("2026-07-01T12:00:00Z"), "America/New_York"), "EDT");
    assert.equal(shortZone(t, "Europe/Bucharest"), "GMT+2");
    assert.equal(shortZone(t, "Asia/Kolkata"), "GMT+5:30");
  });
});

describe("log lines", () => {
  const S = "Etc/UTC";

  it("moves journalctl's and the deploy log's times, keeping their shape", () => {
    assert.equal(localizeLine("2026-12-17T18:57:29+00:00 box nginx[1]: reloaded", "Europe/Bucharest", S), "2026-12-17T20:57:29+02:00 box nginx[1]: reloaded");
    assert.equal(localizeLine("===== deploy OK 2026-12-17T18:57:27+00:00: 56aa1d0 is live =====", "America/New_York", S), "===== deploy OK 2026-12-17T13:57:27-05:00: 56aa1d0 is live =====");
  });

  it("crosses midnight both ways, the date with it", () => {
    assert.equal(localizeLine("2026-12-31T23:30:00+00:00 x", "Europe/Bucharest", S), "2027-01-01T01:30:00+02:00 x");
    assert.equal(localizeLine("2026-03-01T02:15:00Z y", "America/New_York", S), "2026-02-28T21:15:00-05:00 y");
  });

  it("keeps docker's fraction of a second, and reads any offset", () => {
    assert.equal(localizeLine("2026-12-16T20:06:57.021388318Z LOG: checkpoint", "Asia/Kolkata", S), "2026-12-17T01:36:57.021388318+05:30 LOG: checkpoint");
    assert.equal(localizeLine("at 2026-12-16T22:06:57+0200 done", "Etc/UTC", "Europe/Paris"), "at 2026-12-16T20:06:57+00:00 done");
  });

  it("reads nginx's own times at the start of a line as the server's", () => {
    assert.equal(localizeLine("2026/12/17 18:43:33 [error] 4793#4793: connect() failed", "Europe/Bucharest", S), "2026/12/17 20:43:33 [error] 4793#4793: connect() failed");
    assert.equal(localizeLine("2026/12/17 01:00:00 [warn] x", "America/New_York", S), "2026/12/16 20:00:00 [warn] x");
    assert.equal(instant(2026, 7, 1, 9, 0, 0, "Europe/Bucharest"), at("2026-07-01T06:00:00Z"));
  });

  it("leaves lines alone in the server's own zone, and what isn't a time", () => {
    const line = "2026-12-17T18:57:29+00:00 box x: 2026/12/17 18:57:29 [notice] version 1.2.3-4 at 12:00";
    assert.equal(localizeLine(line, S, S), line);
    assert.equal(localizeLine("build 2026-12-17 took 12:30 · id 2026-12-17T1", "Europe/Bucharest", S), "build 2026-12-17 took 12:30 · id 2026-12-17T1");
  });
});
