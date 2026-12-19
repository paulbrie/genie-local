// The hub's handshake (server/browser-bridge.mjs) on a throwaway Postgres: BROWSERS_TEST_DATABASE_URL, migrated (all
// of drizzle/). Skipped without it. Never point it at a database that matters: the tests delete every pairing they
// find. Each socket is a stand-in for the `ws` one (send, close with a reason of 123 bytes at most, its events), so
// this runs the hub's own code from the first frame to the close: a client sending no `proto` (every app and
// extension installed before it), one sending 1, and, with REMOTE_CONTROL_TEST_MIN_PROTO=2, a client too old.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { after, before, beforeEach, describe, it } from "node:test";

import { Pool } from "pg";

const URL = process.env.BROWSERS_TEST_DATABASE_URL;

type Frame = { t: string; [k: string]: unknown };
type Hub = {
  createPairCode(createdBy: string | null): { code: string; expiresAt: number };
  connected(): { id: number; proto: number; info: Record<string, unknown> }[];
  protocol(): { proto: number; minProto: number };
  events(id: number, after?: number, waitMs?: number): Promise<{ seq: number; events: { kind: string; data?: Record<string, unknown> }[] }>;
  disconnect(id: number): boolean;
};

/** A stand-in for a `ws` socket on the hub's side: what the hub sends, and how it closed. */
class FakeSocket extends EventEmitter {
  readyState = 1;
  frames: Frame[] = [];
  closed: { code: number; reason: string } | null = null;
  send(s: string) {
    this.frames.push(JSON.parse(s));
  }
  close(code: number, reason = "") {
    // as ws does: a close frame's reason holds 123 bytes
    if (Buffer.byteLength(reason) > 123) throw new RangeError("The message must not be greater than 123 bytes");
    if (this.closed) return;
    this.closed = { code, reason };
    this.readyState = 3;
    setImmediate(() => this.emit("close", code, Buffer.from(reason)));
  }
  /** The client's frame, as the socket hands it to the hub. */
  say(msg: Record<string, unknown>) {
    this.emit("message", Buffer.from(JSON.stringify(msg)));
  }
}

async function until<T>(get: () => T | null | undefined | false, what: string, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = get();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const frame = (ws: FakeSocket, t: string) => until(() => ws.frames.find((f) => f.t === t), `a ${t} frame`);
const closed = (ws: FakeSocket) => until(() => ws.closed, "the close");

describe("the hub's handshake", { skip: !URL && "no BROWSERS_TEST_DATABASE_URL" }, () => {
  let pool: Pool;
  let hub: Hub;
  let connect: (ws: FakeSocket, ip: string) => void;
  let ipN = 0;
  const open: FakeSocket[] = [];
  /** A client's socket from an address of its own (claim tries are counted per address). */
  const socket = (ip = `198.51.100.${++ipN}`) => {
    const ws = new FakeSocket();
    open.push(ws);
    connect(ws, ip);
    return ws;
  };
  const row = async (id: number) => (await pool.query("select info, revoked_at from browser_links where id = $1", [id])).rows[0];

  /** Pair a computer the old way (no proto, as every app before 0.3.1): its id and token. */
  async function pairOld(name = "Old Mac") {
    const { code } = hub.createPairCode("test");
    const ws = socket();
    ws.say({ t: "claim", kind: "desktop", code, name, info: { version: "0.3.0", os: "macOS aarch64", hostname: "mac", user: "ana" } });
    const p = await frame(ws, "paired");
    ws.close(1000);
    return { id: p.id as number, token: p.token as string, paired: p };
  }

  before(async () => {
    process.env.DATABASE_URL = URL;
    delete process.env.REMOTE_CONTROL_TEST_MIN_PROTO;
    pool = new Pool({ connectionString: URL, max: 1 });
    // a variable, so TypeScript doesn't look for the plain JS module's types
    const path = "../../../server/browser-bridge.mjs";
    const mod = await import(path);
    connect = mod.handleBrowserConnection;
    hub = (globalThis as { __browserBridge?: Hub }).__browserBridge!;
  });
  beforeEach(async () => {
    delete process.env.REMOTE_CONTROL_TEST_MIN_PROTO;
    for (const ws of open.splice(0)) ws.close(1000);
    await pool.query("delete from browser_links");
  });
  after(async () => {
    delete process.env.REMOTE_CONTROL_TEST_MIN_PROTO;
    for (const ws of open.splice(0)) ws.close(1000);
    await pool.query("delete from browser_links");
    await pool.end();
  });

  it("pairs and welcomes a client that sends no proto, as protocol 1, and says what it speaks", async () => {
    assert.deepEqual(hub.protocol(), { proto: 1, minProto: 1 });
    const { id, token, paired } = await pairOld();
    assert.equal(paired.proto, 1);
    assert.equal(paired.minProto, 1);
    assert.equal((await row(id)).info.proto, 1);
    assert.equal((await row(id)).info.version, "0.3.0");

    const ws = socket();
    ws.say({ t: "hello", token, info: { version: "0.3.0", os: "macOS aarch64" } });
    const w = await frame(ws, "welcome");
    assert.deepEqual(w, { t: "welcome", id, name: "Old Mac", proto: 1, minProto: 1 });
    assert.equal(hub.connected().find((b) => b.id === id)?.proto, 1);
    ws.say({ t: "ping" });
    await frame(ws, "pong");
    assert.equal(ws.closed, null);
  });

  it("keeps the proto a client sends, with its info", async () => {
    const { id, token } = await pairOld();
    const ws = socket();
    ws.say({ t: "hello", token, proto: 1, info: { version: "0.3.1" } });
    const w = await frame(ws, "welcome");
    assert.equal(w.proto, 1);
    assert.equal(w.minProto, 1);
    // the info is written without waiting for it: look until it is there
    for (let i = 0; i < 50 && (await row(id)).info.version !== "0.3.1"; i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual((await row(id)).info, { version: "0.3.1", proto: 1 });
  });

  it("refuses a client below the minimum with 4426, never 4401, and keeps its pairing", async () => {
    const { id, token } = await pairOld();
    process.env.REMOTE_CONTROL_TEST_MIN_PROTO = "2";
    assert.deepEqual(hub.protocol(), { proto: 1, minProto: 2 });

    for (const hello of [{ t: "hello", token, info: { version: "0.3.0" } }, { t: "hello", token, proto: 1, info: { version: "0.3.1" } }]) {
      const ws = socket();
      ws.say(hello);
      const c = await closed(ws);
      assert.equal(c.code, 4426);
      assert.notEqual(c.code, 4401);
      assert.match(c.reason, /^Spiridush Desktop is too old/);
      const r = ws.frames.find((f) => f.t === "refused");
      assert.deepEqual(r, { t: "refused", reason: c.reason, code: 4426, proto: 1, minProto: 2 });
      assert.equal(ws.frames.some((f) => f.t === "welcome"), false);
    }
    // not revoked, not connected, its info says the protocol it spoke, and its events say why
    const after = await row(id);
    assert.equal(after.revoked_at, null);
    assert.equal(after.info.proto, 1);
    assert.equal(hub.connected().some((b) => b.id === id), false);
    const ev = await hub.events(id);
    assert.ok(ev.events.some((e) => e.kind === "outdated" && e.data?.minProto === 2 && e.data?.proto === 1));

    // the same token from an updated app is welcomed
    const ws = socket();
    ws.say({ t: "hello", token, proto: 2, info: { version: "0.4.0" } });
    const w = await frame(ws, "welcome");
    assert.deepEqual(w, { t: "welcome", id, name: "Old Mac", proto: 1, minProto: 2 });
  });

  it("still closes an unknown token with 4401 when the minimum is raised: it can never work", async () => {
    process.env.REMOTE_CONTROL_TEST_MIN_PROTO = "2";
    const ws = socket();
    ws.say({ t: "hello", token: "x".repeat(43), info: {} });
    assert.equal((await closed(ws)).code, 4401);
  });

  it("refuses a too-old claim before its code: the code isn't spent and no wrong try is counted", async () => {
    process.env.REMOTE_CONTROL_TEST_MIN_PROTO = "2";
    const { code } = hub.createPairCode("test");
    const ip = "203.0.113.7";
    // more refusals than the 10 wrong tries an address gets
    for (let i = 0; i < 12; i++) {
      const ws = socket(ip);
      ws.say({ t: "claim", kind: i % 2 ? "chrome" : "desktop", code, name: "Too old", info: {} });
      const c = await closed(ws);
      assert.equal(c.code, 4426);
      assert.match(c.reason, i % 2 ? /^Spiridush Bridge is too old/ : /^Spiridush Desktop is too old/);
    }
    assert.equal((await pool.query("select count(*)::int as n from browser_links")).rows[0].n, 0);
    // updated, the same code pairs from the same address
    const ws = socket(ip);
    ws.say({ t: "claim", kind: "desktop", code, name: "New Mac", proto: 2, info: { version: "0.4.0" } });
    const p = await frame(ws, "paired");
    assert.equal(p.name, "New Mac");
    assert.equal(p.proto, 1);
    assert.equal(p.minProto, 2);
    assert.equal((await row(p.id as number)).info.proto, 2);
  });

  it("goes back to serving everyone once the minimum is 1 again", async () => {
    const { token } = await pairOld();
    process.env.REMOTE_CONTROL_TEST_MIN_PROTO = "2";
    const refused = socket();
    refused.say({ t: "hello", token, info: {} });
    assert.equal((await closed(refused)).code, 4426);
    delete process.env.REMOTE_CONTROL_TEST_MIN_PROTO;
    const ws = socket();
    ws.say({ t: "hello", token, info: {} });
    assert.equal((await frame(ws, "welcome")).minProto, 1);
  });
});
