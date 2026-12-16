import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  chiefChanges,
  chiefFirst,
  chiefOf,
  chiefState,
  chiefTeam,
  familyLabel,
  footerAgents,
  isChiefName,
  sidebarTerminals,
  TEAM_SHOWN,
} from "./chief-of-staff";

describe("isChiefName", () => {
  it("knows the name in any case, its words apart by spaces, - or _", () => {
    for (const n of ["Chief of Staff", "chief of staff", "CHIEF-OF-STAFF", "chief_of_staff", "  Chief  of Staff "]) {
      assert.equal(isChiefName(n), true, n);
    }
  });
  it("and nothing else", () => {
    for (const n of ["Chief of Staff 2", "chief", "Chiefofstaff", "my chief of staff", "staff"]) assert.equal(isChiefName(n), false, n);
  });
});

describe("chiefOf", () => {
  it("is none with no mark and no such name", () => {
    assert.equal(chiefOf([{ name: "paul" }, { name: "astra", mark: "" }]), null);
  });
  it("is the one named so, with no mark anywhere", () => {
    assert.equal(chiefOf([{ name: "paul" }, { name: "Chief of Staff" }]), "Chief of Staff");
  });
  it("is the one marked, over the one named so", () => {
    assert.equal(chiefOf([{ name: "Chief of Staff" }, { name: "paul", mark: "1" }]), "paul");
  });
  it("is the oldest marked, should two be", () => {
    assert.equal(chiefOf([{ name: "a", mark: "1" }, { name: "b", mark: "1" }]), "a");
  });
  it("is not the one named so once it was taken off", () => {
    assert.equal(chiefOf([{ name: "Chief of Staff", mark: "0" }, { name: "paul" }]), null);
  });
  it("is the next one named so when the first was taken off", () => {
    assert.equal(chiefOf([{ name: "Chief of Staff", mark: "0" }, { name: "chief-of-staff" }]), "chief-of-staff");
  });
  it("follows its mark through a rename", () => {
    assert.equal(chiefOf([{ name: "paul" }, { name: "Planner", mark: "1" }]), "Planner");
  });
});

describe("chiefChanges", () => {
  const sessions = [{ name: "a", mark: "1" }, { name: "b" }, { name: "c", mark: "0" }, { name: "d", mark: "1" }];
  it("marks it and unsets every other mark, so there is one at a time", () => {
    assert.deepEqual(chiefChanges(sessions, "b", true), [
      ["a", null],
      ["d", null],
      ["b", "1"],
    ]);
  });
  it("leaves a taken-off mark alone", () => {
    assert.ok(!chiefChanges(sessions, "b", true).some(([n]) => n === "c"));
  });
  it("marks the one already marked again, alone", () => {
    assert.deepEqual(chiefChanges([{ name: "a", mark: "1" }], "a", true), [["a", "1"]]);
  });
  it("takes it off with a 0, which keeps one named Chief of Staff off too", () => {
    assert.deepEqual(chiefChanges(sessions, "a", false), [["a", "0"]]);
    const after = [{ name: "Chief of Staff", mark: "0" }];
    assert.equal(chiefOf(after), null);
  });
});

describe("chiefFirst", () => {
  it("puts it first and keeps the others' order", () => {
    assert.deepEqual(chiefFirst(["a", "b", "c", "d"], (x) => x === "c"), ["c", "a", "b", "d"]);
  });
  it("leaves a list without it, or with it first, as it was (a copy)", () => {
    const list = ["a", "b"];
    const none = chiefFirst(list, () => false);
    assert.deepEqual(none, list);
    assert.notEqual(none, list);
    assert.deepEqual(chiefFirst(list, (x) => x === "a"), list);
  });
  it("keeps it first over a list sorted by activity", () => {
    const byUrgency = [
      { name: "x", status: "claude-input" },
      { name: "y", status: "claude-working" },
      { name: "cos", status: "idle", chief: true },
    ];
    assert.deepEqual(
      chiefFirst(byUrgency, (t) => !!t.chief).map((t) => t.name),
      ["cos", "x", "y"],
    );
  });
});

describe("sidebarTerminals", () => {
  const t = (name: string, status: string, chief = false) => ({ name, status, chief });
  it("gives it its own row, even at a bare shell, and the others at work after", () => {
    const r = sidebarTerminals([t("a", "claude-working"), t("b", "idle"), t("cos", "idle", true), t("c", "busy")]);
    assert.equal(r.chief?.name, "cos");
    assert.deepEqual(
      r.others.map((x) => x.name),
      ["a", "c"],
    );
  });
  it("is the list at work as before with none", () => {
    const r = sidebarTerminals([t("a", "claude-idle"), t("b", "idle")]);
    assert.equal(r.chief, null);
    assert.deepEqual(
      r.others.map((x) => x.name),
      ["a"],
    );
  });
});

describe("chiefState", () => {
  it("says what it's doing", () => {
    assert.equal(chiefState("claude-input"), "waiting for you");
    assert.equal(chiefState("claude-working"), "working");
    assert.equal(chiefState("claude-idle"), "ready");
    assert.equal(chiefState("claude-background"), "in the background");
    assert.equal(chiefState("busy"), "running a command");
    assert.equal(chiefState("idle"), "at a shell prompt");
  });
  it("and what runs in the background, as the footer counts it", () => {
    assert.equal(chiefState("claude-working", "2 local agents, 1 shell"), "working · 2 local agents, 1 shell");
    assert.equal(chiefState("claude-background", "work"), "in the background");
  });
});

describe("footerAgents", () => {
  it("counts the agents the footer names", () => {
    assert.equal(footerAgents("2 local agents, 1 shell"), 2);
    assert.equal(footerAgents("1 agent"), 1);
    assert.equal(footerAgents("1 shell, 3 background agents"), 3);
  });
  it("is 0 for none, a shell alone, or work it didn't count", () => {
    for (const b of [null, undefined, "", "1 shell", "work", "2 tasks"]) assert.equal(footerAgents(b), 0, String(b));
  });
});

describe("familyLabel", () => {
  it("names the four families, nothing for another model", () => {
    assert.deepEqual(
      ["fable", "opus", "sonnet", "haiku", "other", null].map(familyLabel),
      ["Fable", "Opus", "Sonnet", "Haiku", null, null],
    );
  });
});

describe("chiefTeam", () => {
  const a = (id: string, state: string, role = "worker", startedAt: string | null = `2026-12-16T10:0${id.length}:00Z`) => ({
    id,
    title: `brief ${id}`,
    role,
    state,
    startedAt,
  });
  const ids = (xs: { id: string }[]) => xs.map((x) => x.id);

  it("is empty with no agents", () => {
    assert.deepEqual(chiefTeam([]), { shown: [], more: 0, finished: 0, live: 0 });
  });
  it("shows only those at work, and counts the ones that ended", () => {
    const r = chiefTeam([a("w1", "done"), a("w2", "running"), a("w3", "failed"), a("w4", "stopped"), a("w5", "quiet")]);
    assert.deepEqual(ids(r.shown), ["w2", "w5"]);
    assert.equal(r.finished, 3);
    assert.equal(r.live, 2);
    assert.equal(r.more, 0);
  });
  it("is no group when every one has ended", () => {
    const r = chiefTeam([a("w1", "done"), a("w2", "failed")]);
    assert.equal(r.live, 0);
    assert.equal(r.shown.length, 0);
    assert.equal(r.finished, 2);
  });
  it("puts running before quiet, advisors before workers, then by start", () => {
    const r = chiefTeam([
      a("q-adv", "quiet", "advisor", "2026-12-16T09:00:00Z"),
      a("w-late", "running", "worker", "2026-12-16T10:30:00Z"),
      a("w-early", "running", "worker", "2026-12-16T10:00:00Z"),
      a("adv", "running", "advisor", "2026-12-16T11:00:00Z"),
      a("q-w", "quiet", "worker", "2026-12-16T08:00:00Z"),
    ]);
    assert.deepEqual(ids(r.shown), ["adv", "w-early", "w-late", "q-adv", "q-w"]);
  });
  it("one with no start goes before those started (the order is stable)", () => {
    const r = chiefTeam([a("b", "running", "worker", "2026-12-16T10:00:00Z"), a("a", "running", "worker", null)]);
    assert.deepEqual(ids(r.shown), ["a", "b"]);
  });
  it(`shows ${TEAM_SHOWN} at most and counts the rest`, () => {
    const many = Array.from({ length: 9 }, (_, i) => a(`w${i}`, "running", "worker", `2026-12-16T10:${String(i).padStart(2, "0")}:00Z`));
    const r = chiefTeam([...many, a("d", "done")]);
    assert.equal(r.shown.length, TEAM_SHOWN);
    assert.deepEqual(ids(r.shown), ["w0", "w1", "w2", "w3", "w4", "w5"]);
    assert.equal(r.more, 3);
    assert.equal(r.live, 9);
    assert.equal(r.finished, 1);
  });
  it("takes another cap", () => {
    const r = chiefTeam([a("x", "running"), a("y", "running"), a("z", "running")], 2);
    assert.equal(r.shown.length, 2);
    assert.equal(r.more, 1);
  });
  it("doesn't reorder the list it was given", () => {
    const list = [a("b", "running", "worker", "2026-12-16T11:00:00Z"), a("a", "running", "worker", "2026-12-16T10:00:00Z")];
    chiefTeam(list);
    assert.deepEqual(ids(list), ["b", "a"]);
  });
});
