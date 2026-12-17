import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ACT_OFF, type ActMode, type WorkPlan } from "./act-core";
import { MAIL_LIMITS, type Person } from "./core";
import { InboxError, MailPoller, MAX_PAGES, PAGE_LIMIT, type InboxCaller, type PollerStore } from "./poller";
import type { NewMailRequest } from "./store";

const BOX = "lumen-3@mail.example";
const verified = (from: string) => ({ v: 1, verified: true, code: "verified", reason: `signed by ${from.split("@")[1]} and sent to this address`, domain: from.split("@")[1], automatic: false, from, signature: "x", signed: ["from", "to"], recipients: 1, checkedAt: "" });

/**
 * A stand-in for the manager's mail_inbox, as knowledge/mail.md has it: mail in the order it became ready, a place
 * each (`i1.<n>`), start_now giving the place after which new mail comes, `more` while a page was full.
 */
class FakeManager {
  mail: Record<string, unknown>[] = [];
  calls: { after?: string; start_now?: boolean; limit?: number }[] = [];
  /** set to make the next calls fail */
  fail: InboxError | null = null;
  failTimes = 0;
  answer: unknown = undefined;

  add(n: number, make: (i: number) => Record<string, unknown>) {
    for (let i = 0; i < n; i++) this.mail.push(make(this.mail.length + 1));
  }

  inbox: InboxCaller = async (args) => {
    this.calls.push(args);
    if (this.fail && this.failTimes-- > 0) throw this.fail;
    if (this.answer !== undefined) return this.answer;
    if (args.start_now) return { mailbox: BOX, messages: [], next: `i1.${this.mail.length}`, more: false };
    const after = args.after ? Number(/^i1\.(\d+)$/.exec(args.after)![1]) : 0;
    const limit = Math.min(50, args.limit ?? 20);
    const page = this.mail.slice(after, after + limit);
    return { mailbox: BOX, messages: page, next: `i1.${after + page.length}`, more: after + page.length < this.mail.length };
  };
}

const mailFrom = (from: string, extra: Record<string, unknown> = {}) => (i: number) => ({
  id: `m-${i}`,
  thread_id: `t-${i}`,
  message_id: `<${i}@corp.example>`,
  received_at: new Date().toISOString(),
  from: { address: from, name: "" },
  envelope_to: BOX,
  to: [{ address: BOX, name: "" }],
  cc: [],
  subject: `Request ${i}`,
  text: `Please do thing ${i}.`,
  verdict: verified(from),
  attachments: [],
  ...extra,
});

const people: Person[] = [{ kind: "portal", id: 1, projectId: 1, name: "Ana", email: "ana@corp.example", role: "ticket", mailRole: "ticket", revoked: false }];

/** The store in memory, with the SQL's conditions: the lease, the cursor checked when saving, rows claimed by id. */
class MemoryStore implements PollerStore {
  s = { enabled: false, cursor: null as string | null, enabledAt: null as Date | null, leaseHolder: null as string | null, leaseUntil: 0, address: null as string | null, lastError: null as string | null };
  rows: NewMailRequest[] = [];
  work: { managerMessageId: string; plan: WorkPlan }[] = [];
  act: ActMode = ACT_OFF;
  asks = new Map<string, { requestId: number; fromAddress: string }>();
  dropped = 0;
  clock = Date.now();
  crashSaves = 0;
  purges = 0;

  switchOn(cursor: string | null = null) {
    Object.assign(this.s, { enabled: true, cursor, enabledAt: new Date(this.clock - 1000), leaseHolder: null, leaseUntil: 0 });
  }
  async settings() {
    return { ...this.s };
  }
  async mode() {
    return this.act;
  }
  async claimLease(holder: string) {
    if (!this.s.enabled) return null;
    if (this.s.leaseHolder && this.s.leaseHolder !== holder && this.s.leaseUntil > this.clock) return null;
    this.s.leaseHolder = holder;
    this.s.leaseUntil = this.clock + 90_000;
    return { cursor: this.s.cursor, enabledAt: this.s.enabledAt };
  }
  private mine(holder: string) {
    return this.s.enabled && this.s.leaseHolder === holder;
  }
  async startCursor(holder: string, next: string, mailbox: string) {
    if (!this.mine(holder) || this.s.cursor !== null) return false;
    Object.assign(this.s, { cursor: next, address: mailbox, lastError: null });
    return true;
  }
  async context() {
    return {
      people,
      projects: [
        { id: 1, slug: "shop" },
        { id: 2, slug: "web" },
      ],
      threadTickets: new Map(),
      threadAsks: this.asks,
      per: new Map(),
      serverHour: 0,
      strangersToday: this.rows.filter((r) => r.kind !== "person" && r.kind !== "unproven").length,
    };
  }
  async savePage(holder: string, page: { prev: string; next: string; mailbox: string; rows: NewMailRequest[]; strangersDropped: number; work?: { managerMessageId: string; plan: WorkPlan }[] }) {
    if (this.crashSaves > 0) {
      this.crashSaves--;
      throw new Error("the process died here");
    }
    if (!this.mine(holder) || this.s.cursor !== page.prev) return { saved: false, inserted: 0 };
    let inserted = 0;
    for (const r of page.rows) {
      if (this.rows.some((x) => x.managerMessageId === r.managerMessageId)) continue;
      if (r.kind === "person" && r.messageId && this.rows.some((x) => x.kind === "person" && x.messageId === r.messageId)) continue;
      this.rows.push(r);
      inserted++;
      this.work.push(...(page.work ?? []).filter((w) => w.managerMessageId === r.managerMessageId));
    }
    this.dropped += page.strangersDropped;
    Object.assign(this.s, { cursor: page.next, address: page.mailbox, lastError: null, leaseUntil: this.clock + 90_000 });
    return { saved: true, inserted };
  }
  async noteError(holder: string, words: string) {
    if (this.mine(holder)) this.s.lastError = words;
  }
  async purge() {
    this.purges++;
  }
}

function setup(holder = "a") {
  const manager = new FakeManager();
  const store = new MemoryStore();
  const poller = new MailPoller({ store, inbox: manager.inbox, holder, now: () => new Date(store.clock) });
  return { manager, store, poller };
}

describe("the reader", () => {
  it("makes no call to the manager while off", async () => {
    const { manager, store, poller } = setup();
    manager.add(3, mailFrom("ana@corp.example"));
    for (let i = 0; i < 3; i++) assert.equal((await poller.tick()).status, "off");
    assert.equal(manager.calls.length, 0);
    assert.equal(store.rows.length, 0);
    assert.equal(poller.delayAfter({ status: "off" }), 60_000);
  });

  it("nor with MAIL_REQUESTS=off, whatever the database says", async () => {
    const manager = new FakeManager();
    const store = new MemoryStore();
    store.switchOn();
    const poller = new MailPoller({ store, inbox: manager.inbox, holder: "a", envOff: () => true });
    assert.equal((await poller.tick()).status, "env_off");
    assert.equal(manager.calls.length, 0);
  });

  it("switched on, starts from now: mail already there is never read in", async () => {
    const { manager, store, poller } = setup();
    manager.add(5, mailFrom("ana@corp.example"));
    store.switchOn(null);
    const r = await poller.tick();
    assert.deepEqual(r, { status: "started", next: "i1.5" });
    assert.deepEqual(manager.calls, [{ start_now: true }]);
    manager.add(1, mailFrom("ana@corp.example"));
    const r2 = await poller.tick();
    assert.equal(r2.status, "ok");
    assert.deepEqual(store.rows.map((x) => x.managerMessageId), ["m-6"]);
    assert.equal(store.rows[0].state, "filed");
    assert.equal(store.rows[0].trial, true, "logged only");
  });

  it("reads page after page, a few at most each round", async () => {
    const { manager, store, poller } = setup();
    store.switchOn("i1.0");
    manager.add(PAGE_LIMIT * MAX_PAGES + 10, mailFrom("x@stranger.example"));
    const r = await poller.tick();
    assert.deepEqual(r, { status: "ok", pages: MAX_PAGES, logged: PAGE_LIMIT * MAX_PAGES, more: true });
    assert.equal(poller.delayAfter(r), 5_000, "more waiting: soon again");
    assert.ok(manager.calls.every((c) => c.limit === PAGE_LIMIT));
    const r2 = await poller.tick();
    assert.deepEqual(r2, { status: "ok", pages: 1, logged: 10, more: false });
    assert.equal(store.rows.length, PAGE_LIMIT * MAX_PAGES + 10);
    assert.equal(store.s.cursor, `i1.${PAGE_LIMIT * MAX_PAGES + 10}`);
    assert.equal(poller.delayAfter(r2), 60_000);
  });

  it("says an older manager needs an update, and backs off", async () => {
    const { manager, store, poller } = setup();
    store.switchOn("i1.0");
    manager.fail = new InboxError("unknown_tool");
    manager.failTimes = 99;
    const r = await poller.tick();
    assert.equal(r.status, "error");
    assert.equal(store.s.lastError, "Genie needs an update first: its manager doesn't know mail_inbox yet.");
    assert.equal(poller.delayAfter(r), 120_000);
    // within the backoff: no call
    store.clock += 60_000;
    assert.equal((await poller.tick()).status, "backoff");
    assert.equal(manager.calls.length, 1);
    store.clock += 61_000;
    const again = await poller.tick();
    assert.equal(again.status, "error");
    assert.equal(manager.calls.length, 2);
    assert.equal(poller.delayAfter(again), 240_000, "doubling");
  });

  it("an error or a timeout is noted in words and cleared by the next good read", async () => {
    const { manager, store, poller } = setup();
    store.switchOn("i1.0");
    manager.add(2, mailFrom("ana@corp.example"));
    manager.fail = new InboxError("timeout");
    manager.failTimes = 1;
    const r = await poller.tick();
    assert.equal(r.status, "error");
    assert.equal(store.s.lastError, "Genie didn't answer in time.");
    store.clock += 125_000;
    manager.fail = new InboxError("http", "HTTP 502");
    manager.failTimes = 1;
    await poller.tick();
    assert.equal(store.s.lastError, "Genie answered with an error (HTTP 502).");
    store.clock += 300_000;
    const ok = await poller.tick();
    assert.equal(ok.status, "ok");
    assert.equal(store.s.lastError, null);
    assert.equal(store.rows.length, 2);
  });

  it("an answer that isn't an inbox page is an error, and nothing moves", async () => {
    const { manager, store, poller } = setup();
    store.switchOn("i1.0");
    manager.answer = { content: "nonsense" };
    const r = await poller.tick();
    assert.equal(r.status, "error");
    assert.equal(store.s.lastError, "Genie's answer couldn't be read.");
    assert.equal(store.s.cursor, "i1.0");
  });

  it("a crash between fetching and saving loses nothing and logs nothing twice", async () => {
    const { manager, store, poller } = setup();
    store.switchOn("i1.0");
    manager.add(3, mailFrom("ana@corp.example"));
    store.crashSaves = 1;
    const r = await poller.tick();
    assert.equal(r.status, "error");
    assert.equal(store.s.cursor, "i1.0", "the cursor didn't move");
    store.clock += 125_000;
    assert.equal((await poller.tick()).status, "ok");
    assert.deepEqual(store.rows.map((x) => x.managerMessageId), ["m-1", "m-2", "m-3"]);
    // the same page again (a lease taken over mid-way would do this): nothing new
    store.s.cursor = "i1.0";
    await poller.tick();
    assert.equal(store.rows.length, 3);
  });

  it("logs the same mail once, whichever copy comes first", async () => {
    const { manager, store, poller } = setup();
    store.switchOn("i1.0");
    manager.add(1, mailFrom("ana@corp.example"));
    // a second copy (another address of the server, a +tag): same Message-ID, another manager id
    manager.add(1, (i) => ({ ...mailFrom("ana@corp.example")(i), message_id: "<1@corp.example>", envelope_to: "lumen-3+shop@mail.example" }));
    await poller.tick();
    assert.equal(store.rows.length, 1);
  });

  it("only one of two readers reads, and the other takes over once the lease runs out", async () => {
    const manager = new FakeManager();
    const store = new MemoryStore();
    store.switchOn("i1.0");
    manager.add(2, mailFrom("ana@corp.example"));
    const a = new MailPoller({ store, inbox: manager.inbox, holder: "prod", now: () => new Date(store.clock) });
    const b = new MailPoller({ store, inbox: manager.inbox, holder: "dev", now: () => new Date(store.clock) });
    const [ra, rb] = await Promise.all([a.tick(), b.tick()]);
    assert.deepEqual([ra.status, rb.status].sort(), ["busy", "ok"]);
    assert.equal(manager.calls.length, 1);
    assert.equal(store.rows.length, 2);
    const holder = store.s.leaseHolder;
    const other = holder === "prod" ? b : a;
    assert.equal((await other.tick()).status, "busy");
    store.clock += 91_000;
    manager.add(1, mailFrom("ana@corp.example"));
    assert.equal((await other.tick()).status, "ok");
    assert.notEqual(store.s.leaseHolder, holder);
    assert.equal(store.rows.length, 3);
  });

  it("a reader whose lease was taken saves nothing", async () => {
    const { manager, store, poller } = setup("prod");
    store.switchOn("i1.0");
    manager.add(1, mailFrom("ana@corp.example"));
    const inbox = manager.inbox;
    manager.inbox = async (args) => {
      const r = await inbox(args);
      // meanwhile: switched off
      store.s.enabled = false;
      return r;
    };
    const p = new MailPoller({ store, inbox: manager.inbox, holder: "prod", now: () => new Date(store.clock) });
    assert.equal((await p.tick()).status, "lost");
    assert.equal(store.rows.length, 0);
    void poller;
  });

  it("counts strangers past the day's cap instead of logging them", async () => {
    const { manager, store, poller } = setup();
    store.switchOn("i1.0");
    manager.add(MAIL_LIMITS.strangersPerDay + 5, mailFrom("x@stranger.example"));
    for (let i = 0; i < 3; i++) await poller.tick();
    assert.equal(store.rows.length, MAIL_LIMITS.strangersPerDay);
    assert.equal(store.dropped, 5);
    assert.ok(store.rows.every((r) => r.text === null && r.kind === "stranger"));
  });

  it("logs an unreadable message by its id, and goes on", async () => {
    const { manager, store, poller } = setup();
    store.switchOn("i1.0");
    manager.add(1, (i) => ({ id: `m-${i}`, received_at: "never" }));
    manager.add(1, mailFrom("ana@corp.example"));
    await poller.tick();
    assert.deepEqual(store.rows.map((r) => [r.managerMessageId, r.kind]), [["m-1", "unreadable"], ["m-2", "person"]]);
  });

  it("never runs two rounds at once in one process", async () => {
    const { manager, store, poller } = setup();
    store.switchOn("i1.0");
    manager.add(1, mailFrom("ana@corp.example"));
    const [r1, r2] = await Promise.all([poller.tick(), poller.tick()]);
    assert.deepEqual([r1.status, r2.status], ["ok", "busy"]);
    assert.equal(manager.calls.length, 1);
  });
});

describe("the reader, acting (step 4)", () => {
  const people2: Person[] = [
    ...people,
    { kind: "portal", id: 2, projectId: 2, name: "Ana", email: "ana@corp.example", role: "ticket", mailRole: "ticket", revoked: false },
    { kind: "portal", id: 3, projectId: 1, name: "Pat", email: "pat@corp.example", role: "ticket", mailRole: "ticket", revoked: false },
  ];
  it("acts on mail received since the switch, with its work saved alongside, then runs the worker under its lease", async () => {
    const { manager, store } = setup();
    store.switchOn("i1.0");
    store.act = { ready: true, act: true, actFrom: new Date(store.clock - 500), zone: null };
    const ctx = store.context.bind(store);
    store.context = async () => ({ ...(await ctx()), people: people2 });
    manager.add(1, mailFrom("pat@corp.example", { received_at: new Date(store.clock - 800).toISOString() }));
    manager.add(1, mailFrom("pat@corp.example", { received_at: new Date(store.clock).toISOString() }));
    manager.add(1, mailFrom("ana@corp.example", { received_at: new Date(store.clock).toISOString() }));
    manager.add(1, mailFrom("ana@corp.example", { received_at: new Date(store.clock).toISOString(), thread_id: "t-asked" }));
    store.asks.set("t-asked", { requestId: 41, fromAddress: "ana@corp.example" });
    const worked: string[] = [];
    const poller = new MailPoller({
      store,
      inbox: manager.inbox,
      holder: "a",
      now: () => new Date(store.clock),
      work: async (renew) => {
        worked.push(String(await renew()));
        return 2;
      },
    });
    const r = await poller.tick();
    assert.deepEqual(r, { status: "ok", pages: 1, logged: 4, more: false, worked: 2 });
    assert.deepEqual(worked, ["true"]);
    assert.deepEqual(
      store.rows.map((x) => [x.managerMessageId, x.state, x.reason, x.trial]),
      [
        ["m-1", "filed", "ticket", true],
        ["m-2", "working", "ticket", false],
        ["m-3", "working", "sort", false],
        ["m-4", "working", "answer_to_ask", false],
      ],
      "the one received before the switch only logged",
    );
    assert.deepEqual(
      store.work.map((w) => [w.managerMessageId, w.plan.step, w.plan.originalId]),
      [
        ["m-2", "file", null],
        ["m-3", "sort", null],
        ["m-4", "resolve", 41],
      ],
    );
  });
  it("only logging, a reply in an asked thread is just a mail, and no work runs", async () => {
    const { manager, store } = setup();
    store.switchOn("i1.0");
    store.asks.set("t-asked", { requestId: 41, fromAddress: "ana@corp.example" });
    manager.add(1, mailFrom("ana@corp.example", { thread_id: "t-asked" }));
    const poller = new MailPoller({ store, inbox: manager.inbox, holder: "a", now: () => new Date(store.clock), work: async () => assert.fail("no work while only logging") });
    assert.equal((await poller.tick()).status, "ok");
    assert.deepEqual(store.rows.map((x) => [x.state, x.reason, x.trial]), [["filed", "ticket", true]]);
    assert.equal(store.work.length, 0);
  });
});
