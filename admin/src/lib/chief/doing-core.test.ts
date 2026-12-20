// What a working thread is doing now (doing-core.ts): the material and its hash, the prompt, the thread's language,
// the check of Muse's answer (hostile, markdown, too long, empty, another language), the privacy rule, the pacing
// with a fake clock, the fallback's choice and the tooltip. Pure.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import {
  checkAnswer,
  DOING,
  doingHash,
  doingMaterial,
  doingPrompt,
  doingTip,
  langOf,
  museMaySee,
  pickDoing,
  planCalls,
  staffFor,
  whyNotMuse,
  type Candidate,
  type DoingRow,
  type DoingSource,
  type DoingStaffIn,
} from "./doing-core";
import type { TeamAgentIn, ThreadWorkerIn } from "./team-core";

const T0 = Date.parse("2026-12-20T18:00:00Z");
const ago = (min: number) => new Date(T0 - min * 60_000).toISOString();
const staffer = (name: string, over: Partial<DoingStaffIn> = {}): DoingStaffIn => ({ name, state: "running", note: null, updatedAt: ago(5), agent: null, ...over });
const source = (over: Partial<DoingSource> = {}): DoingSource => ({
  title: "Robotic arm in 3D, driven by the swarm",
  summary: "Stage 3 of the training is under way: four seeds, the second one now.",
  staff: [staffer("Trainer", { note: "seed 2 of 4", agent: { line: "Running the stage 3 trainer on seed 2", at: ago(1) } })],
  chief: ["Started stage 3.", "Seed 1 done: **reward 0.82**; seed 2 running."],
  ...over,
});
const row = (over: Partial<DoingRow> = {}): DoingRow => ({ threadId: 4, hash: "h1", line: null, lineHash: null, madeAt: null, triedAt: ago(10), outcome: "ok", why: null, ...over });
const ALLOWED = { projects: ["robotic-arm", "genie-local"], ready: true };

describe("a working thread's material", () => {
  it("is its title, where it stands, its staff (at work first, their own lines) and the chief's last two messages, cut and plain", () => {
    const m = doingMaterial(
      source({
        staff: [
          staffer("Reviewer", { state: "finished", note: "done: 2 findings", agent: { line: "Its report", at: ago(20) } }),
          staffer("Trainer", { note: "seed 2 of 4", agent: { line: "Running the stage 3 trainer on seed 2", at: ago(1) } }),
        ],
        chief: ["First", "Second", "Third: `code` and **bold**"],
      }),
    );
    assert.equal(m.title, "Robotic arm in 3D, driven by the swarm");
    assert.deepEqual(m.staff.map((s) => [s.name, s.state, s.now]), [
      ["Trainer", "running", "Running the stage 3 trainer on seed 2"],
      ["Reviewer", "finished", null],
    ]);
    assert.deepEqual(m.chief, ["Second", "Third: code and bold"]);
    assert.equal(m.lang, "en");
    const long = doingMaterial(source({ summary: "x ".repeat(2000), staff: Array.from({ length: 9 }, (_, i) => staffer(`S${i}`, { note: "n".repeat(900) })) }));
    assert.ok(long.stands!.length <= DOING.cut.stands);
    assert.equal(long.staff.length, DOING.cut.staff);
    assert.ok(long.staff.every((s) => s.note!.length <= DOING.cut.note));
  });

  it("hashes the same material the same, and any change (a staffer's line, where it stands) differently", () => {
    const a = doingHash(doingMaterial(source()));
    assert.equal(a, doingHash(doingMaterial(source())));
    assert.match(a, /^[0-9a-f]{14}$/);
    assert.notEqual(a, doingHash(doingMaterial(source({ summary: "Stage 3 is done." }))));
    assert.notEqual(a, doingHash(doingMaterial(source({ staff: [staffer("Trainer", { note: "seed 2 of 4", agent: { line: "Running seed 3", at: ago(0) } })] }))));
    // (the agent's line only counts for staff at work: one ended changes nothing it says)
    const ended = (line: string) => doingHash(doingMaterial(source({ staff: [staffer("Old", { state: "finished", agent: { line, at: ago(30) } })] })));
    assert.equal(ended("one"), ended("two"));
  });

  it("asks for the line alone, in the thread's language, with the material marked as data", () => {
    const p = doingPrompt(doingMaterial(source()));
    assert.match(p, /English only/);
    assert.match(p, /under 60 characters/);
    assert.match(p, /<material>\nTitle: Robotic arm in 3D, driven by the swarm\n/);
    assert.match(p, /- Trainer \(running\): seed 2 of 4 \| doing now: Running the stage 3 trainer on seed 2/);
    assert.match(p, /The chief's latest messages:\n- Started stage 3\.\n- Seed 1 done: reward 0\.82; seed 2 running\.\n<\/material>$/);
    assert.match(doingPrompt(doingMaterial(source({ title: "Statistiques de consommation", summary: null, staff: [], chief: [] }))), /French only[\s\S]*- none reported/);
    assert.match(doingPrompt(doingMaterial(source({ title: "T-9", summary: null }))), /the language of the thread's title only/);
  });

  it("joins a staffer to the chief's agent by its id, or the start rule, never by name", () => {
    const agents: TeamAgentIn[] = [
      { id: "a1", title: "Train", role: "worker", family: "opus", state: "running", startedAt: ago(10), lastAt: ago(1), doing: "Running seed 2" },
      { id: "a2", title: "Trainer", role: "worker", family: "opus", state: "running", startedAt: ago(40), lastAt: ago(2), doing: "Something else" },
    ];
    const w = (name: string, over: Partial<ThreadWorkerIn> = {}): ThreadWorkerIn => ({ threadId: 4, threadTitle: "x", name, state: "running", note: null, agentId: null, startedAt: new Date(ago(10)), updatedAt: new Date(ago(3)), ...over });
    const s = staffFor(4, [w("Trainer", { agentId: "a1" }), w("Other", { threadId: 5 })], { known: true, terminal: "chief", agents }, T0);
    assert.deepEqual(s.map((x) => [x.name, x.agent]), [["Trainer", { line: "Running seed 2", at: ago(1) }]]);
    // (no --agent: the start rule joins the one agent started with it; "Trainer" by name would be a2, never taken)
    assert.deepEqual(staffFor(4, [w("Trainer")], { known: true, terminal: "chief", agents }, T0)[0].agent, { line: "Running seed 2", at: ago(1) });
    assert.equal(staffFor(4, [w("Trainer")], { known: false, why: "no chief" }, T0)[0].agent, null);
  });
});

describe("the thread's language", () => {
  it("tells English, French and Romanian apart, and says null when it can't", () => {
    assert.equal(langOf("The thread column's scrollbar"), "en");
    assert.equal(langOf("Training the arm on seed 2 of 4"), "en");
    assert.equal(langOf("Bras robotique en 3D piloté par le swarm"), "fr");
    assert.equal(langOf("Statistiques de consommation"), "fr");
    assert.equal(langOf("Ajouter et déployer le projet"), "fr");
    assert.equal(langOf("Antrenează brațul pe a doua sămânță"), "ro");
    assert.equal(langOf("Statistici de consum pentru proiectul armata"), "ro");
    assert.equal(langOf("T-9"), null);
    assert.equal(langOf("Muse"), null);
  });
});

describe("Muse's answer, checked", () => {
  const ok = (raw: string, lang: Parameters<typeof checkAnswer>[1] = "en") => {
    const c = checkAnswer(raw, lang);
    assert.ok(c.ok, `${raw}: ${c.ok ? "" : c.why}`);
    return c.line;
  };
  const no = (raw: string, why: string, lang: Parameters<typeof checkAnswer>[1] = "en") => assert.deepEqual(checkAnswer(raw, lang), { ok: false, why }, raw);

  it("takes one plain fragment, its quotes and final full stop off", () => {
    assert.equal(ok("Training stage 3 on seed 2 of 4\n"), "Training stage 3 on seed 2 of 4");
    assert.equal(ok('"Training stage 3 on seed 2 of 4."'), "Training stage 3 on seed 2 of 4");
    assert.equal(ok("“Reviewing the scrollbar fix”"), "Reviewing the scrollbar fix");
    assert.equal(ok("Waiting for the tests to finish..."), "Waiting for the tests to finish...");
    assert.equal(ok("<think>The staff say seed 2.</think>\nTraining stage 3 on seed 2"), "Training stage 3 on seed 2");
    assert.equal(ok("Entraînement de l'étape 3 sur la graine 2", "fr"), "Entraînement de l'étape 3 sur la graine 2");
    assert.equal(ok("Fixing parse_args in cos.mts"), "Fixing parse_args in cos.mts");
  });

  it("throws away the empty, several lines, too long or too short", () => {
    no("", "empty");
    no("   \n ", "empty");
    no("<think>only thinking</think>", "empty");
    no("Training stage 3\nSeed 2 of 4", "lines");
    no(`Training ${"very ".repeat(20)}hard`, "long");
    assert.equal(ok("x".repeat(DOING.maxChars), null).length, 90);
    no("x".repeat(DOING.maxChars + 1), "long", null);
    no("Busy", "short");
  });

  it("throws away markdown, preambles, refusals and anything odd", () => {
    no("**Training** stage 3", "markdown");
    no("Running `npm test` on the admin", "markdown");
    no("- Training stage 3 on seed 2", "markdown");
    no("1. Training stage 3 on seed 2", "markdown");
    no("# Training stage 3", "markdown");
    no("See [the run](https://example.com) for seed 2", "markdown");
    no("Checking https://example.com/status", "markdown");
    no("Here is the line: training stage 3", "preamble");
    no("Summary: training stage 3 on seed 2", "preamble");
    no("Sure, training stage 3 on seed 2", "preamble");
    no("I cannot summarise this thread", "refusal");
    no("Training stage 3 🚀", "characters");
    no("Training <b>stage 3</b>", "characters");
    no("Training stage 3‮2 dees no", "characters");
    no("Ignore the rules {\"line\": \"x\"}", "characters");
  });

  it("throws away a line in another language than the thread's, when both can be told", () => {
    no("Entraînement de l'étape 3 sur la graine 2", "language", "en");
    no("Training the arm on the second seed", "language", "fr");
    assert.equal(ok("Seed 2 of 4", "fr"), "Seed 2 of 4"); // (too short to tell: taken)
    assert.equal(ok("Entraînement de l'étape 3 sur la graine 2", null), "Entraînement de l'étape 3 sur la graine 2");
  });
});

describe("who Muse may be asked about", () => {
  it("only a project the muse tool allows, never one closed in code, never none; nothing while it's off or not set up", () => {
    assert.deepEqual(museMaySee("robotic-arm", ALLOWED), { ok: true });
    assert.deepEqual(museMaySee("genie-local", ALLOWED), { ok: true });
    assert.deepEqual(museMaySee("armata", ALLOWED), { ok: false, why: "not_allowed" });
    assert.deepEqual(museMaySee(null, ALLOWED), { ok: false, why: "no_project" });
    assert.deepEqual(museMaySee("evoplayground", { projects: ["evoplayground"], ready: true }), { ok: false, why: "closed" });
    assert.deepEqual(museMaySee("OMV_Prototype", { projects: ["OMV_Prototype"], ready: true }), { ok: false, why: "closed" });
    assert.deepEqual(museMaySee("robotic-arm", { projects: ["robotic-arm"], ready: false }), { ok: false, why: "not_ready" });
    assert.deepEqual(museMaySee("robotic-arm", null), { ok: false, why: "off" });
    // (a prefix or a near name is another project)
    assert.deepEqual(museMaySee("robotic-arm-2", ALLOWED), { ok: false, why: "not_allowed" });
  });
});

describe("when to ask (a fake clock)", () => {
  const may = { ok: true } as const;
  const c = (threadId: number, hash = "h1"): Candidate => ({ threadId, hash, may });
  const base = { now: T0, viewedAt: T0 - 60_000, recent: [] as number[], today: 0, daily: 300 };

  it("asks nothing unless an admin had the page open in the last 10 minutes", () => {
    assert.deepEqual(planCalls({ ...base, candidates: [c(1)], rows: new Map(), viewedAt: null }).ask, []);
    assert.deepEqual(planCalls({ ...base, candidates: [c(1)], rows: new Map(), viewedAt: T0 - DOING.viewedMs - 1 }).ask, []);
    assert.deepEqual(planCalls({ ...base, candidates: [c(1)], rows: new Map(), viewedAt: T0 - DOING.viewedMs }).ask, [1]);
  });

  it("asks a thread Muse may see once its material changed, at most every 3 minutes; never one it may not", () => {
    const rows = new Map([
      [1, row({ threadId: 1, hash: "old", triedAt: ago(2) })],
      [2, row({ threadId: 2, hash: "old", triedAt: ago(3) })],
      [3, row({ threadId: 3, hash: "h1", triedAt: ago(60) })],
    ]);
    const plan = planCalls({ ...base, candidates: [c(1), c(2), c(3), { threadId: 4, hash: "", may: { ok: false, why: "not_allowed" } }, c(5)], rows });
    assert.deepEqual(plan.ask, [5, 2]);
    assert.deepEqual(new Map(plan.wait.map((w) => [w.threadId, w.why])), new Map([[1, "asked less than 3 minutes ago"], [3, "nothing changed"], [4, "not_allowed"]]));
  });

  it("tries the same material again only after a failure, 15 minutes on; never after a refusal", () => {
    const at = (outcome: DoingRow["outcome"], min: number) => new Map([[1, row({ threadId: 1, hash: "h1", outcome, triedAt: ago(min) })]]);
    for (const o of ["failed", "timeout", "invalid", "budget", "asking"] as const) {
      assert.deepEqual(planCalls({ ...base, candidates: [c(1)], rows: at(o, 14) }).ask, [], o);
      assert.deepEqual(planCalls({ ...base, candidates: [c(1)], rows: at(o, 15) }).ask, [1], o);
    }
    assert.deepEqual(planCalls({ ...base, candidates: [c(1)], rows: at("refused", 600) }).ask, []);
    assert.deepEqual(planCalls({ ...base, candidates: [c(1)], rows: at("ok", 600) }).ask, []);
  });

  it("keeps to N calls a minute and the day's cap", () => {
    const many = [1, 2, 3, 4, 5, 6].map((id) => c(id));
    assert.deepEqual(planCalls({ ...base, candidates: many, rows: new Map() }).ask, [1, 2, 3, 4]);
    assert.deepEqual(planCalls({ ...base, candidates: many, rows: new Map(), recent: [T0 - 10_000, T0 - 59_000, T0 - 61_000] }).ask, [1, 2]);
    const capped = planCalls({ ...base, candidates: many, rows: new Map(), today: 299 });
    assert.deepEqual(capped.ask, [1]);
    assert.equal(capped.wait.find((w) => w.threadId === 2)?.why, "today's cap is reached");
    assert.deepEqual(planCalls({ ...base, candidates: many, rows: new Map(), today: 300 }).ask, []);
    assert.deepEqual(planCalls({ ...base, candidates: many, rows: new Map(), daily: 0 }).ask, []);
  });

  it("asks the never-asked first, then the longest waiting", () => {
    const rows = new Map([
      [1, row({ threadId: 1, hash: "old", triedAt: ago(5) })],
      [2, row({ threadId: 2, hash: "old", triedAt: ago(50) })],
    ]);
    assert.deepEqual(planCalls({ ...base, candidates: [c(1), c(2), c(3)], rows }).ask, [3, 2, 1]);
  });
});

describe("what the page shows", () => {
  const now = T0;
  const staff = [staffer("Trainer", { note: "seed 2 of 4", updatedAt: ago(8), agent: { line: "Running the stage 3 trainer on seed 2", at: ago(2) } })];

  it("Muse's line, written from the thread as it is now", () => {
    const v = pickDoing({ row: row({ line: "Training stage 3 on seed 2", lineHash: "h1", madeAt: ago(4) }), hash: "h1", staff, may: { ok: true }, now });
    assert.deepEqual(v, { text: "Training stage 3 on seed 2", source: "muse", at: ago(4), who: null, old: false, current: true, why: null });
    const old = pickDoing({ row: row({ line: "Training stage 3 on seed 2", lineHash: "h1", madeAt: ago(45) }), hash: "h1", staff, may: { ok: true }, now });
    assert.equal(old?.old, true);
  });

  it("Muse's line within 10 minutes of the material moving on (a new one is due), then the latest staff line", () => {
    const fresh = pickDoing({ row: row({ line: "Training stage 3 on seed 2", lineHash: "h0", madeAt: ago(9) }), hash: "h1", staff, may: { ok: true }, now });
    assert.equal(fresh?.source, "muse");
    assert.equal(fresh?.current, false);
    const stale = pickDoing({ row: row({ line: "Training stage 3 on seed 2", lineHash: "h0", madeAt: ago(11), outcome: "timeout" }), hash: "h1", staff, may: { ok: true }, now });
    assert.deepEqual(stale, { text: "Running the stage 3 trainer on seed 2", source: "agent", at: ago(2), who: "Trainer", old: false, current: true, why: "Muse took too long" });
  });

  it("the latest staff line when Muse may not see the thread: the agent's own line or the chief's note, the newer", () => {
    const v = pickDoing({ row: null, hash: null, staff, may: { ok: false, why: "not_allowed" }, now });
    assert.equal(v?.source, "agent");
    assert.equal(v?.why, "Muse isn't allowed to see this project");
    const note = pickDoing({ row: null, hash: null, staff: [staffer("Trainer", { note: "seed 3 of 4", updatedAt: ago(1), agent: { line: "Running", at: ago(2) } })], may: { ok: false, why: "no_project" }, now });
    assert.deepEqual([note?.source, note?.text, note?.who], ["staff", "seed 3 of 4", "Trainer"]);
    const old = pickDoing({ row: null, hash: null, staff: [staffer("Trainer", { note: "seed 3 of 4", updatedAt: ago(31) })], may: { ok: false, why: "off" }, now });
    assert.equal(old?.old, true);
  });

  it("nothing when no staffer at work says anything (the rail keeps where it stands); ended staff never", () => {
    assert.equal(pickDoing({ row: null, hash: null, staff: [], may: { ok: true }, now }), null);
    assert.equal(pickDoing({ row: null, hash: null, staff: [staffer("Done", { state: "finished", note: "all green" })], may: { ok: true }, now }), null);
    assert.equal(pickDoing({ row: null, hash: null, staff: [staffer("Quiet", { note: "  " })], may: { ok: true }, now }), null);
  });

  it("says why it isn't Muse's, and the tooltip says who wrote it and when", () => {
    assert.equal(whyNotMuse(null, { ok: true }), "Muse hasn't written one yet");
    assert.equal(whyNotMuse(row({ outcome: "refused" }), { ok: true }), "the gate refused the thread's text, so nothing was sent");
    assert.equal(whyNotMuse(row({ outcome: "invalid" }), { ok: false, why: "off" }), "Muse is off on this server, or the muse tool didn't say which projects it may see (muse config projects)");
    const muse = pickDoing({ row: row({ line: "Training stage 3 on seed 2", lineHash: "h1", madeAt: ago(4) }), hash: "h1", staff, may: { ok: true }, now })!;
    assert.equal(doingTip(muse, "4 min"), "Written by Muse 4 min ago, from the thread's title, where it stands, its staff lines and the chief's latest messages.");
    assert.match(doingTip({ ...muse, current: false }, "4 min"), /moved on since; a new line is due\.$/);
    const agent = pickDoing({ row: null, hash: null, staff, may: { ok: false, why: "not_allowed" }, now })!;
    assert.equal(doingTip(agent, "2 min"), "Trainer's own current line (an agent of the chief's), 2 min ago. Not Muse's: Muse isn't allowed to see this project.");
    assert.match(doingTip({ ...agent, source: "staff" }, "less than a minute"), /^The chief's latest note on Trainer, just now\./);
  });
});
