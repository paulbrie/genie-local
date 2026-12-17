import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CHIEF_OPTION,
  CHIEF_TITLE,
  chiefFirst,
  chiefOf,
  chiefPlan,
  type ChiefStep,
  FORMER_TITLE,
  freeName,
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

// A tmux server as far as the plan goes: each session's name, mark and the name kept, its id (what doesn't change) and
// its tickets (by name, as tasks.assignee): steps run one by one, checking what tmux and setChiefOfStaff would.
type Sim = { id: string; name: string; mark?: string | null; was?: string | null };
function run(sessions: Sim[], steps: ChiefStep[], tickets: Record<string, string[]> = {}) {
  const ss = sessions.map((s) => ({ ...s }));
  const held = { ...tickets };
  const chiefs: (string | null)[] = [];
  for (const st of steps) {
    if ("rename" in st) {
      const s = ss.find((x) => x.name === st.rename);
      assert.ok(s, `no session "${st.rename}"`);
      assert.ok(!ss.some((x) => x.name === st.to), `"${st.to}" is taken`);
      assert.ok(!held[st.to], `tickets of "${st.to}" would be merged into another's`);
      s.name = st.to;
      if (held[st.rename]) [held[st.to], held[st.rename]] = [held[st.rename], undefined!];
    } else {
      const s = ss.find((x) => x.name === st.session);
      assert.ok(s, `no session "${st.session}"`);
      if (st.option === CHIEF_OPTION) s.mark = st.value;
      else s.was = st.value;
    }
    assert.ok(ss.filter((x) => x.mark === "1").length <= 1, "two marked");
    chiefs.push(chiefOf(ss));
  }
  const byId = (id: string) => ss.find((s) => s.id === id)!;
  return { ss, byId, held, chiefs, chief: chiefOf(ss) };
}

describe("chiefPlan, made the Chief of Staff", () => {
  it("marks it and renames it, keeping the name it had", () => {
    const r = run([{ id: "$1", name: "paul" }, { id: "$2", name: "armata-530" }], chiefPlan([{ name: "paul" }, { name: "armata-530" }], "armata-530", true), {
      "armata-530": ["#912"],
    });
    assert.equal(r.byId("$2").name, CHIEF_TITLE);
    assert.equal(r.byId("$2").mark, "1");
    assert.equal(r.byId("$2").was, "armata-530");
    assert.equal(r.chief, CHIEF_TITLE);
    assert.deepEqual(r.held[CHIEF_TITLE], ["#912"]);
  });
  it("first gives the one called so before (by its name alone) a name of its own, its tickets with it", () => {
    const sessions: Sim[] = [{ id: "$20", name: CHIEF_TITLE }, { id: "$6", name: "armata-530" }];
    const steps = chiefPlan(sessions, "armata-530", true);
    assert.deepEqual(steps[0], { rename: CHIEF_TITLE, to: FORMER_TITLE });
    const r = run(sessions, steps, { [CHIEF_TITLE]: ["#955"], "armata-530": ["#912"] });
    assert.equal(r.byId("$20").name, FORMER_TITLE);
    assert.equal(r.byId("$6").name, CHIEF_TITLE);
    assert.deepEqual(r.held[FORMER_TITLE], ["#955"]);
    assert.deepEqual(r.held[CHIEF_TITLE], ["#912"]);
    assert.equal(r.chief, CHIEF_TITLE);
    assert.equal(r.byId("$6").mark, "1");
  });
  it("gives the one before the name it had back, mark and kept name gone", () => {
    const sessions: Sim[] = [{ id: "$17", name: CHIEF_TITLE, mark: "1", was: "Fable" }, { id: "$6", name: "armata-530" }];
    const r = run(sessions, chiefPlan(sessions, "armata-530", true));
    assert.equal(r.byId("$17").name, "Fable");
    assert.equal(r.byId("$17").mark, null);
    assert.equal(r.byId("$17").was, null);
    assert.equal(r.chief, CHIEF_TITLE);
    // (one of the two at every step, under the name it has then: the one before, then this one)
    assert.deepEqual(r.chiefs, ["Fable", "Fable", null, "armata-530", "armata-530", CHIEF_TITLE]);
  });
  it("or a free one when that's taken meanwhile", () => {
    const sessions: Sim[] = [{ id: "$17", name: CHIEF_TITLE, mark: "1", was: "Fable" }, { id: "$3", name: "Fable" }, { id: "$6", name: "x" }];
    const r = run(sessions, chiefPlan(sessions, "x", true));
    assert.equal(r.byId("$17").name, "Fable 2");
    assert.equal(r.byId("$3").name, "Fable");
  });
  it("frees the name from one taken off that kept it", () => {
    const sessions: Sim[] = [{ id: "$1", name: CHIEF_TITLE, mark: "0" }, { id: "$2", name: "b" }];
    const r = run(sessions, chiefPlan(sessions, "b", true));
    assert.equal(r.byId("$1").name, FORMER_TITLE);
    assert.equal(r.chief, CHIEF_TITLE);
    assert.equal(r.byId("$2").name, CHIEF_TITLE);
  });
  it("only marks one called so already, and takes another's mark off (its kept name too)", () => {
    const sessions: Sim[] = [{ id: "$1", name: "Boss", mark: "1", was: "astra" }, { id: "$2", name: CHIEF_TITLE, mark: "0" }];
    const steps = chiefPlan(sessions, CHIEF_TITLE, true);
    assert.ok(!steps.some((s) => "rename" in s));
    const r = run(sessions, steps);
    assert.equal(r.chief, CHIEF_TITLE);
    assert.equal(r.byId("$1").mark, null);
    assert.equal(r.byId("$1").was, null);
    assert.equal(r.byId("$1").name, "Boss");
  });
  it("marks it before renaming it: a rename refused leaves it the Chief of Staff under its own name", () => {
    const sessions: Sim[] = [{ id: "$1", name: "a" }];
    const steps = chiefPlan(sessions, "a", true);
    const r = run(sessions, steps.slice(0, -1));
    assert.equal(r.chief, "a");
  });
});

describe("chiefPlan, taken off", () => {
  it("gives it back the name it had, its tickets with it, and keeps it off", () => {
    const sessions: Sim[] = [{ id: "$6", name: CHIEF_TITLE, mark: "1", was: "armata-530" }];
    const r = run(sessions, chiefPlan(sessions, CHIEF_TITLE, false), { [CHIEF_TITLE]: ["#912", "#958"] });
    assert.equal(r.byId("$6").name, "armata-530");
    assert.equal(r.byId("$6").mark, "0");
    assert.equal(r.byId("$6").was, null);
    assert.deepEqual(r.held["armata-530"], ["#912", "#958"]);
    assert.equal(r.chief, null);
  });
  it("keeps its name when the one it had is taken, and is off all the same", () => {
    const sessions: Sim[] = [{ id: "$6", name: CHIEF_TITLE, mark: "1", was: "armata-530" }, { id: "$9", name: "armata-530" }];
    const r = run(sessions, chiefPlan(sessions, CHIEF_TITLE, false));
    assert.equal(r.byId("$6").name, CHIEF_TITLE);
    assert.equal(r.chief, null);
  });
  it("takes off one that is it by its name alone: unmarked, it would still count", () => {
    const sessions: Sim[] = [{ id: "$20", name: CHIEF_TITLE }];
    assert.equal(chiefOf(sessions), CHIEF_TITLE);
    const r = run(sessions, chiefPlan(sessions, CHIEF_TITLE, false));
    assert.equal(r.byId("$20").name, CHIEF_TITLE);
    assert.equal(r.chief, null);
  });
  it("keeps a name given by hand since", () => {
    const sessions: Sim[] = [{ id: "$6", name: "Boss", mark: "1", was: "armata-530" }];
    const r = run(sessions, chiefPlan(sessions, "Boss", false));
    assert.equal(r.byId("$6").name, "Boss");
    assert.equal(r.byId("$6").was, null);
    assert.equal(r.chief, null);
  });
});

describe("chiefPlan, one after the other", () => {
  it("hands the name over and back, each terminal with its own tickets", () => {
    let ss: Sim[] = [{ id: "$1", name: "astra" }, { id: "$2", name: "omv" }];
    let held: Record<string, string[]> = { astra: ["#1"], omv: ["#2"] };
    for (const [id, on] of [["$1", true], ["$2", true], ["$2", false], ["$1", true]] as const) {
      const name = ss.find((s) => s.id === id)!.name;
      const r = run(ss, chiefPlan(ss, name, on), held);
      ss = r.ss;
      held = r.held;
    }
    const by = (id: string) => ss.find((s) => s.id === id)!;
    assert.equal(by("$1").name, CHIEF_TITLE);
    assert.equal(by("$2").name, "omv");
    assert.equal(chiefOf(ss), CHIEF_TITLE);
    assert.deepEqual(held[CHIEF_TITLE], ["#1"]);
    assert.deepEqual(held.omv, ["#2"]);
  });
});

describe("freeName", () => {
  it("is the name when it's free, else the first free one with a number", () => {
    assert.equal(freeName("Fable", new Set(["x"])), "Fable");
    assert.equal(freeName("Fable", new Set(["Fable", "Fable 2"])), "Fable 3");
  });
  it("stays a name tmux takes (64 characters at most)", () => {
    const long = "a".repeat(64);
    assert.ok(freeName(long, new Set([long])).length <= 64);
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
