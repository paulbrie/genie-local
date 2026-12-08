import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { lockingTicket, lockMessage } from "./project-lock-core";

const now = Date.parse("2026-12-08T12:00:00Z");
const soon = new Date("2026-12-08T12:10:00Z");
const past = new Date("2026-12-08T11:50:00Z");
const t = (o: Partial<{ id: number; title: string; status: string; assignee: string | null; claimedUntil: Date | null }>) => ({ id: 1, title: "A ticket", status: "open", assignee: null, claimedUntil: null, ...o });

describe("one ticket at a time", () => {
  it("names the ticket in progress whose agent is live or whose lease runs, never the one asked about", () => {
    const tasks = [t({ id: 1, status: "in_progress", assignee: "Ada" }), t({ id: 2 }), t({ id: 3, status: "in_progress", assignee: "ci", claimedUntil: soon })];
    assert.equal(lockingTicket(tasks, 2, new Set(["Ada"]), now)?.id, 1);
    assert.equal(lockingTicket(tasks, 1, new Set(["Ada"]), now)?.id, 3);
    assert.equal(lockingTicket(tasks, null, new Set(), now)?.id, 3);
  });
  it("lets an agent that went away, an open ticket with a stale assignee and a done one block nothing", () => {
    const tasks = [t({ id: 1, status: "in_progress", assignee: "Gone", claimedUntil: past }), t({ id: 4, status: "open", assignee: "Ada" }), t({ id: 5, status: "done", assignee: "Ada" })];
    assert.equal(lockingTicket(tasks, 2, new Set(["Ada"]), now), null);
  });
  it("says who is on what", () => {
    assert.equal(lockMessage({ id: 7, title: "Footer", assignee: "shop-7" }, "shop"), 'shop works one ticket at a time, and #7 ("Footer") is under way with shop-7: wait for it, or finish or release it first.');
  });
});
