import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { browserZone, TZ_OPTION, validZone, zoneKeeper, zoneOptionArgs } from "./viewer-tz.mjs";

describe("viewer-tz", () => {
  it("takes only a zone Intl knows by name", () => {
    assert.equal(validZone("Europe/Bucharest"), "Europe/Bucharest");
    assert.equal(validZone(" America/New_York "), "America/New_York");
    assert.equal(validZone("Asia/Kolkata"), "Asia/Kolkata");
    assert.equal(validZone("UTC"), "UTC");
    for (const bad of ["", "Mars/Olympus_Mons", "+03:00", "-05:00", "UTC0", "Europe/Bucharest; tmux kill-server", "$(id)", "a\nb", "x".repeat(80), 42, null, undefined, {}]) {
      assert.equal(validZone(bad), null, JSON.stringify(bad));
    }
  });

  it("knows the zone it runs in", () => {
    assert.equal(browserZone(), validZone(Intl.DateTimeFormat().resolvedOptions().timeZone));
  });

  it("keeps it as a session's user option, as argv", () => {
    assert.equal(TZ_OPTION, "@spiridus-tz");
    assert.deepEqual(zoneOptionArgs("admin-carsim-284", "Europe/Bucharest"), ["set-option", "-t", "admin-carsim-284", "@spiridus-tz", "Europe/Bucharest"]);
    assert.equal(zoneOptionArgs("admin-carsim-284", "Not/A_Zone"), null);
    assert.equal(zoneOptionArgs(null, "Europe/Bucharest"), null);
  });

  it("sets it once per zone a socket sends, and again when it changes", () => {
    const ran: string[][] = [];
    const keep = zoneKeeper((argv) => ran.push(argv));
    assert.equal(keep("admin-a", "Europe/Bucharest"), true);
    assert.equal(keep("admin-a", "Europe/Bucharest"), false, "a resize sends it again: nothing to do");
    assert.equal(keep("admin-a", "bogus"), false);
    assert.equal(keep("admin-a", undefined), false, "an older page sends none");
    assert.equal(keep("admin-a", "America/New_York"), true);
    assert.deepEqual(ran.map((a) => a[4]), ["Europe/Bucharest", "America/New_York"]);
  });
});
