// The /api/chief handlers (api.ts) on a store in memory: who may answer (an admin; a member gets 403 and nothing is
// recorded), the batch rule on the server, first answer wins, the page's data. The database's side is store.test.ts's.
import { strict as assert } from "node:assert";
import { beforeEach, describe, it } from "node:test";

import { chiefApi, chiefProblem, NOT_ADMIN, type ChiefApiStore, type PageData, type Viewer } from "./api";
import type { DecisionKind } from "./core";
import { ChiefNotReady, type AnswerResult, type Decision, type DecisionEvent, type Who } from "./store";

const T0 = new Date("2026-12-18T16:00:00Z");

function decision(number: number, kind: DecisionKind, over: Partial<Decision> = {}): Decision {
  return {
    number,
    dedupeKey: `${kind}|x|${number}`,
    kind,
    title: `Decision number ${number}, of kind ${kind}, for the tests`,
    context: null,
    ifYes: null,
    ifNo: null,
    checked: null,
    notChecked: null,
    risk: null,
    waitingOn: null,
    project: null,
    ticket: null,
    subject: null,
    options: [],
    state: "open",
    snoozedUntil: null,
    askedAt: T0,
    lastAskedAt: T0,
    timesAsked: 1,
    askedBy: "cli:genie",
    answerOption: null,
    answerComment: null,
    answeredByUserId: null,
    answeredByName: null,
    answeredBySubject: null,
    answeredAt: null,
    closedAt: null,
    withdrawnWhy: null,
    updatedAt: T0,
    threadId: null,
    ...over,
  };
}

class FakeStore implements ChiefApiStore {
  decisions: Decision[] = [];
  events: DecisionEvent[] = [];
  notReady = false;
  private check() {
    if (this.notReady) throw new ChiefNotReady();
  }
  private event(number: number, type: DecisionEvent["type"], who: Who, over: Partial<DecisionEvent> = {}) {
    this.events.push({ id: this.events.length + 1, number, type, option: null, body: null, outcome: null, ref: null, until: null, bySubject: who.subject, byUserId: who.userId, byName: who.name, toldAt: null, ackedAt: null, createdAt: new Date(), ...over });
  }
  async pageDecisions() {
    this.check();
    return this.decisions;
  }
  async eventsOf(numbers: number[]) {
    return this.events.filter((e) => numbers.includes(e.number));
  }
  async recentOutcomes() {
    return [];
  }
  async countWaiting() {
    this.check();
    return this.decisions.filter((d) => d.state === "open").length;
  }
  async getDecision(n: number) {
    this.check();
    return this.decisions.find((d) => d.number === n) ?? null;
  }
  async answerDecision(n: number, a: { option: string; comment?: string | null }, who: Who): Promise<AnswerResult> {
    const d = this.decisions.find((x) => x.number === n);
    if (!d || d.state !== "open") return { ok: false, decision: d ?? null };
    Object.assign(d, { state: "answered", answerOption: a.option, answerComment: a.comment ?? null, answeredByName: who.name, answeredBySubject: who.subject, answeredByUserId: who.userId, answeredAt: new Date() });
    this.event(n, "answer", who, { option: a.option, body: a.comment ?? null });
    return { ok: true, decision: d };
  }
  async askAbout(n: number, q: string, who: Who): Promise<AnswerResult> {
    const d = this.decisions.find((x) => x.number === n);
    if (!d || d.state !== "open") return { ok: false, decision: d ?? null };
    this.event(n, "question", who, { body: q });
    return { ok: true, decision: d };
  }
  async snooze(n: number, until: Date, who: Who): Promise<AnswerResult> {
    const d = this.decisions.find((x) => x.number === n);
    if (!d || d.state !== "open") return { ok: false, decision: d ?? null };
    d.snoozedUntil = until;
    this.event(n, "later", who, { until });
    return { ok: true, decision: d };
  }
  async deliveryState() {
    return { nudgedAt: null, error: null, errorSince: null };
  }
}

const PAUL: Viewer = { subject: "user:paul@example.com", userId: 1, name: "Paul", admin: true };
const MARA: Viewer = { subject: "user:mara@example.com", userId: 2, name: "Mara", admin: true };
const IOANA: Viewer = { subject: "user:ioana@example.com", userId: 3, name: "Ioana", admin: false };

let store: FakeStore;
let viewer: Viewer | null;
let kicked = 0;
const api = () =>
  chiefApi({
    store,
    who: async () => viewer,
    chief: async () => ({ name: "Chief of Staff", status: "claude-working" }),
    answered: () => kicked++,
    now: () => new Date("2026-12-18T17:00:00Z"),
  });
const send = async (body: unknown) => {
  const res = await api().answer(new Request("http://localhost/api/chief/answers", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
  return { status: res.status, json: (await res.json()) as { results?: { number: number; ok: boolean; message?: string; conflict?: boolean }[]; error?: string } };
};

beforeEach(() => {
  store = new FakeStore();
  store.decisions = [decision(41, "push"), decision(42, "deploy"), decision(43, "other", { options: ["Short", "With phone"] }), decision(44, "start_worker")];
  viewer = PAUL;
  kicked = 0;
});

describe("chief api: who may answer", () => {
  it("nobody signed in: 401 everywhere", async () => {
    viewer = null;
    assert.equal((await send({ via: "card", items: [{ number: 41, act: "answer", option: "Yes" }] })).status, 401);
    assert.equal((await api().page(new Request("http://localhost/api/chief"))).status, 401);
    assert.equal((await api().count(new Request("http://localhost/api/chief/count"))).status, 401);
  });

  it("a member sees the page and the count, and can't answer, ask or put off: 403, nothing recorded, the chief not told", async () => {
    viewer = IOANA;
    const page = (await (await api().page(new Request("http://localhost/api/chief"))).json()) as PageData;
    assert.equal(page.ready, true);
    assert.deepEqual(page.me, { name: "Ioana", admin: false });
    for (const items of [[{ number: 41, act: "answer", option: "Yes" }], [{ number: 41, act: "ask", comment: "why?" }], [{ number: 41, act: "later", later: "1h" }]]) {
      const r = await send({ via: "card", items });
      assert.equal(r.status, 403);
      assert.equal(r.json.error, NOT_ADMIN);
    }
    assert.equal(store.events.length, 0);
    assert.equal(store.decisions[0].state, "open");
    assert.equal(kicked, 0);
    // the count says a member is one (the browser tab counts only the chief's answers for them)
    const count = (await (await api().count(new Request("http://localhost/api/chief/count"))).json()) as { waiting: number; answers: number; admin: boolean };
    assert.deepEqual([count.answers, count.admin], [0, false]);
    assert.ok(count.waiting >= 1);
  });

  it("an admin answers: recorded with their name, the chief told", async () => {
    const r = await send({ via: "card", items: [{ number: 41, act: "answer", option: "Yes", comment: "squash it" }] });
    assert.deepEqual(r.json.results, [{ number: 41, ok: true }]);
    assert.equal(store.decisions[0].answeredByName, "Paul");
    assert.equal(store.decisions[0].answerComment, "squash it");
    assert.equal(kicked, 1);
  });
});

describe("chief api: the rules on the server", () => {
  it("a batch leaves a one-by-one kind's answer out, says so, and answers the rest", async () => {
    const r = await send({ via: "batch", items: [41, 42, 44].map((number) => ({ number, act: "answer", option: "Yes" })) });
    assert.deepEqual(r.json.results, [
      { number: 41, ok: true },
      { number: 42, ok: false, message: "D-42 is a deploy: answered one by one, on its card" },
      { number: 44, ok: true },
    ]);
    assert.equal(store.decisions[1].state, "open");
  });

  it("the same deploy on its card is answered", async () => {
    assert.deepEqual((await send({ via: "card", items: [{ number: 42, act: "answer", option: "Yes" }] })).json.results, [{ number: 42, ok: true }]);
  });

  it("first answer wins: the second admin is told who answered and what, theirs isn't recorded", async () => {
    await send({ via: "card", items: [{ number: 41, act: "answer", option: "No" }] });
    viewer = MARA;
    const r = await send({ via: "card", items: [{ number: 41, act: "answer", option: "Yes" }] });
    assert.deepEqual(r.json.results, [{ number: 41, ok: false, conflict: true, message: "Paul answered D-41 first (No); yours wasn't recorded" }]);
    assert.equal(store.decisions[0].answerOption, "No");
    assert.equal(store.events.filter((e) => e.type === "answer").length, 1);
  });

  it("refuses what isn't an answer: a card of two, Yes to all saying No, a choice's unknown option, a question without words", async () => {
    assert.equal((await send({ via: "card", items: [41, 44].map((number) => ({ number, act: "answer", option: "Yes" })) })).status, 400);
    assert.equal((await send({ via: "all", items: [{ number: 41, act: "answer", option: "No" }] })).status, 400);
    assert.equal((await send({ via: "card", items: [{ number: 41, act: "ask" }] })).status, 400);
    assert.match((await send({ via: "card", items: [{ number: 43, act: "answer", option: "Yes" }] })).json.results![0].message!, /isn't one of D-43's options/);
    assert.equal((await send({ via: "card", items: [{ number: 43, act: "answer", option: "With phone" }] })).json.results![0].ok, true);
    assert.equal(store.decisions[0].state, "open");
  });

  it("Yes to all never takes a choice or a one-by-one kind", async () => {
    const r = await send({ via: "all", items: [41, 42, 43, 44].map((number) => ({ number, act: "answer", option: "Yes" })) });
    assert.deepEqual(
      r.json.results!.map((x) => [x.number, x.ok]),
      [
        [41, true],
        [42, false],
        [43, false],
        [44, true],
      ],
    );
  });

  it("asking keeps it open and tells the chief; later puts it off and doesn't", async () => {
    await send({ via: "batch", items: [{ number: 42, act: "ask", comment: "why the 4 minutes?" }] });
    assert.equal(kicked, 1);
    await send({ via: "batch", items: [{ number: 41, act: "later", later: "4h" }] });
    assert.equal(kicked, 1);
    assert.equal(store.decisions[0].snoozedUntil?.toISOString(), "2026-12-18T21:00:00.000Z");
    assert.equal(store.decisions[1].state, "open");
    const page = (await (await api().page(new Request("http://localhost/api/chief"))).json()) as Extract<PageData, { ready: true }>;
    assert.equal(page.decisions.find((d) => d.number === 41)!.state, "snoozed");
    assert.equal(page.decisions.find((d) => d.number === 42)!.questionsWaiting, 1);
    assert.equal(page.delivery.waiting, 1);
  });

  it("before the migration: the page says so, the count is 0, an answer is 503", async () => {
    store.notReady = true;
    const page = (await (await api().page(new Request("http://localhost/api/chief"))).json()) as PageData;
    assert.equal(page.ready, false);
    assert.deepEqual(await (await api().count(new Request("http://localhost/api/chief/count"))).json(), { waiting: 0, answers: 0, admin: true, ready: false });
    assert.equal((await send({ via: "card", items: [{ number: 41, act: "answer", option: "Yes" }] })).status, 503);
  });
});

describe("chief api: what stands between an answer and the chief", () => {
  const ok = { nudgedAt: null, error: null, errorSince: null };
  it("says it in words", () => {
    assert.match(chiefProblem({ name: null, status: null }, ok)!, /no Chief of Staff terminal/);
    assert.match(chiefProblem({ name: "cos", status: "idle" }, ok)!, /Claude isn't running/);
    assert.match(chiefProblem({ name: "cos", status: "claude-input" }, ok)!, /shows a prompt/);
    assert.match(chiefProblem({ name: "cos", status: "claude-idle" }, { ...ok, error: "typing failed" })!, /typing failed/);
    assert.equal(chiefProblem({ name: "cos", status: "claude-working" }, ok), null);
  });
});
