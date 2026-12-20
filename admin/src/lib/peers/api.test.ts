// The /api/peer handlers (api.ts) on a store in memory: who gets 401, 404, 413, 429 and 503, that a cookie is never a
// key and no answer sets one. The database's side (idempotency, limits, one thread per key) is store.test.ts's.
import { strict as assert } from "node:assert";
import { beforeEach, describe, it } from "node:test";

import { RateLimiter } from "../portal/core";
import { peerApi, type PeerApiStore } from "./api";
import { keyHash, newKey } from "./core";
import { PeerNotReady, type PeerKey, type PeerMessage, type PostResult } from "./store";

const BASE = "http://localhost/api/peer";

function keyRow(id: number, name: string, over: Partial<PeerKey> = {}): { key: string; row: PeerKey } {
  const k = newKey();
  return {
    key: k.key,
    row: { id, publicId: k.publicId, keyHash: k.hash, name, note: "the owner's own note", scopes: [], createdBy: "t", createdAt: new Date("2026-12-18T10:00:00Z"), expiresAt: null, revokedAt: null, lastUsedAt: null, paused: false, nudgedAt: null, nudgeError: null, allowedFrom: [], frontierGrant: null, ...over },
  };
}

class FakeStore implements PeerApiStore {
  keys: PeerKey[] = [];
  messages: PeerMessage[] = [];
  limited: number | null = null;
  notReady = false;
  touched: number[] = [];
  async keyByPublicId(publicId: string) {
    if (this.notReady) throw new PeerNotReady();
    return this.keys.find((k) => k.publicId === publicId) ?? null;
  }
  async touchKey(id: number) {
    this.touched.push(id);
  }
  async postPeerMessage(keyId: number, body: string, idem: string | null): Promise<PostResult> {
    const had = idem ? this.messages.find((m) => m.keyId === keyId && m.idempotencyKey === idem) : undefined;
    if (had) return { kind: "repeated", message: had };
    if (this.limited !== null) return { kind: "limited", retryAfter: this.limited };
    const m: PeerMessage = { id: this.messages.length + 1, keyId, author: "peer", body, idempotencyKey: idem, deliveredAt: null, readAt: null, createdAt: new Date() };
    this.messages.push(m);
    return { kind: "posted", message: m };
  }
  async peerThread(keyId: number, after?: number) {
    return this.messages.filter((m) => m.keyId === keyId && (after === undefined || m.id > after));
  }
}

let store: FakeStore;
let api: ReturnType<typeof peerApi>;
let posted = 0;
let logs: string[] = [];
let ana: { key: string; row: PeerKey };
let bo: { key: string; row: PeerKey };

const req = (path: string, init: RequestInit & { key?: string; ip?: string } = {}) => {
  const headers = new Headers(init.headers);
  if (init.key) headers.set("x-api-key", init.key);
  headers.set("x-real-ip", init.ip ?? "203.0.113.7");
  return new Request(`${BASE}${path}`, { ...init, headers });
};
const post = (body: unknown, key = ana.key, extra: RequestInit = {}) =>
  api.post(req("/messages", { method: "POST", key, body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json" }, ...extra }));

beforeEach(() => {
  store = new FakeStore();
  ana = keyRow(1, "ana-agent");
  bo = keyRow(2, "bo-agent");
  store.keys.push(ana.row, bo.row);
  posted = 0;
  logs = [];
  api = peerApi({ store, limiters: { reads: new RateLimiter(), badAuth: new RateLimiter() }, basePath: "/admin", posted: () => posted++, log: (l) => logs.push(l) });
});

const noCookie = (res: Response) => assert.equal(res.headers.get("set-cookie"), null);

describe("/api/peer: who may ask", () => {
  it("401 without a key, with a cookie only, a key of another shape, an unknown one; the same error shape each time", async () => {
    const cases = [
      req(""),
      req("", { headers: { cookie: "admin_session=signed.session.value" } }),
      req("", { key: "spk_nope" }),
      req("", { key: newKey().key }),
      req("", { headers: { authorization: `Basic ${ana.key}` } }),
    ];
    for (const r of cases) {
      const res = await api.about(r);
      assert.equal(res.status, 401);
      const body = await res.json();
      assert.equal(body.error.code, "unauthorized");
      assert.equal(typeof body.error.message, "string");
      noCookie(res);
      assert.equal(res.headers.get("access-control-allow-origin"), null);
    }
  });

  it("takes the key in X-Api-Key or as a Bearer, and says who it is (never the owner's note)", async () => {
    for (const r of [req("", { key: ana.key }), req("", { headers: { authorization: `Bearer ${ana.key}` } })]) {
      const res = await api.about(r);
      assert.equal(res.status, 200);
      noCookie(res);
      assert.equal(res.headers.get("cache-control"), "no-store");
      const body = await res.json();
      assert.equal(body.peer.name, "ana-agent");
      assert.ok(!JSON.stringify(body).includes("own note"));
    }
    assert.deepEqual(store.touched, [1, 1]);
  });

  it("refuses a key whose hash doesn't match the row its id finds", async () => {
    const forged = ana.key.slice(0, 14) + "A".repeat(43);
    assert.equal((await api.about(req("", { key: forged }))).status, 401);
  });

  it("revoked and expired keys are 401 like unknown ones; a paused one says so", async () => {
    const gone = keyRow(3, "gone", { revokedAt: new Date() });
    const old = keyRow(4, "old", { expiresAt: new Date(Date.now() - 1000) });
    const held = keyRow(5, "held", { paused: true });
    store.keys.push(gone.row, old.row, held.row);
    assert.equal((await (await api.about(req("", { key: gone.key }))).json()).error.code, "unauthorized");
    assert.equal((await (await api.about(req("", { key: old.key }))).json()).error.code, "unauthorized");
    const res = await api.about(req("", { key: held.key }));
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, "key_paused");
  });

  it("an address past 10 failed attempts in 15 minutes gets 429 with Retry-After; others, and working keys, go on", async () => {
    for (let i = 0; i < 10; i++) assert.equal((await api.about(req("", { key: newKey().key, ip: "198.51.100.1" }))).status, 401);
    const res = await api.about(req("", { key: newKey().key, ip: "198.51.100.1" }));
    assert.equal(res.status, 429);
    const wait = Number(res.headers.get("retry-after"));
    assert.ok(wait > 800 && wait <= 900, String(wait));
    assert.equal((await api.about(req("", { ip: "198.51.100.2" }))).status, 401);
    assert.equal((await api.about(req("", { key: ana.key, ip: "198.51.100.1" }))).status, 200);
    // (a paused key is ours: it doesn't count)
    const held = keyRow(6, "held", { paused: true });
    store.keys.push(held.row);
    for (let i = 0; i < 12; i++) assert.equal((await api.about(req("", { key: held.key, ip: "198.51.100.3" }))).status, 401);
  });

  it("anything else under /api/peer: 401 without a key, 404 with one", async () => {
    assert.equal((await api.notFound(req("/nope"))).status, 401);
    const res = await api.notFound(req("/nope", { key: ana.key, method: "DELETE" }));
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error.code, "not_found");
  });

  it("503 'not ready' before the migration", async () => {
    store.notReady = true;
    const res = await api.about(req("", { key: ana.key }));
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, "not_ready");
  });
});

describe("/api/peer/messages", () => {
  it("201 with the message; the same idempotency key again is the first one (200), told once", async () => {
    const res = await post({ body: "hello", idempotencyKey: "m-1" });
    assert.equal(res.status, 201);
    noCookie(res);
    const { message } = await res.json();
    assert.deepEqual({ ...message, createdAt: "-" }, { id: 1, author: "peer", body: "hello", createdAt: "-", delivered: false, read: false });
    const again = await post({ body: "hello again", idempotencyKey: "m-1" });
    assert.equal(again.status, 200);
    assert.equal((await again.json()).message.id, 1);
    assert.equal(posted, 1);
    assert.equal(store.messages.length, 1);
  });

  it("400 for what isn't the JSON asked for", async () => {
    for (const b of ["not json", "[]", JSON.stringify({ body: 3 }), JSON.stringify({ body: " " }), JSON.stringify({ body: "x", idempotencyKey: "a b" })]) {
      const res = await post(b);
      assert.equal(res.status, 400, b);
      assert.equal((await res.json()).error.code, "bad_request");
    }
  });

  it("413 past 16 KB (said or streamed) and past 4000 characters", async () => {
    assert.equal((await post({ body: "x".repeat(4001) })).status, 413);
    assert.equal((await post({ body: "x".repeat(17_000) })).status, 413);
    // a body with no Content-Length, streamed past the cap
    const chunks = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 20; i++) c.enqueue(new TextEncoder().encode("x".repeat(1024)));
        c.close();
      },
    });
    const streamed = await api.post(new Request(`${BASE}/messages`, { method: "POST", body: chunks, headers: { "x-api-key": ana.key }, duplex: "half" } as RequestInit));
    assert.equal(streamed.status, 413);
    assert.equal((await streamed.json()).error.code, "too_large");
    assert.equal(store.messages.length, 0);
  });

  it("429 with Retry-After when the store says the key is past its limits", async () => {
    store.limited = 600;
    const res = await post({ body: "one more" });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), "600");
    assert.equal(posted, 0);
  });

  it("the thread is the key's own, after ?after, and 400 for a bad after", async () => {
    await post({ body: "from ana" });
    await post({ body: "from bo" }, bo.key);
    await post({ body: "ana again" });
    const all = await (await api.thread(req("/messages", { key: ana.key }))).json();
    assert.deepEqual(
      all.messages.map((m: { body: string }) => m.body),
      ["from ana", "ana again"],
    );
    const after = await (await api.thread(req("/messages?after=1", { key: ana.key }))).json();
    assert.deepEqual(
      after.messages.map((m: { id: number }) => m.id),
      [3],
    );
    assert.equal((await api.thread(req("/messages?after=x", { key: ana.key }))).status, 400);
  });

  it("60 reads a minute per key, then 429 with Retry-After; another key reads on", async () => {
    for (let i = 0; i < 60; i++) assert.equal((await api.thread(req("/messages", { key: ana.key }))).status, 200);
    const res = await api.about(req("", { key: ana.key }));
    assert.equal(res.status, 429);
    // (the rest of the minute since the first call: under a loaded machine the 120 calls before it take seconds)
    const wait = Number(res.headers.get("retry-after"));
    assert.ok(wait >= 30 && wait <= 60, `retry-after ${wait}`);
    assert.equal((await api.thread(req("/messages", { key: bo.key }))).status, 200);
  });

  it("a hash of the key, never the key, is what's compared", () => {
    assert.equal(ana.row.keyHash, keyHash(ana.key));
    assert.ok(!JSON.stringify(ana.row).includes(ana.key));
  });
});

describe("/api/peer: a key kept to some addresses", () => {
  const kept = (allowedFrom: string[]) => {
    const k = keyRow(7, "kept-agent", { allowedFrom });
    store.keys.push(k.row);
    return k;
  };
  // the address is X-Real-IP's, as this box's nginx sets it (req() sets it; x-forwarded-for is what a client may write)
  const from = (k: { key: string }, ip: string | null, headers: Record<string, string> = {}) => {
    const h = new Headers({ "x-api-key": k.key, ...headers });
    if (ip !== null) h.set("x-real-ip", ip);
    return new Request(BASE, { headers: h });
  };

  it("an empty list allows any address, as before; GET /api/peer says so and where the request was seen from", async () => {
    const res = await api.about(req("", { key: ana.key, ip: "198.51.100.77" }));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.allowedFrom, "any address");
    assert.equal(body.seenFrom, "198.51.100.77");
  });

  it("from an allowed address: answered on every endpoint; GET /api/peer lists the key's own addresses", async () => {
    const k = kept(["73.159.40.48"]);
    const res = await api.about(from(k, "73.159.40.48"));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.allowedFrom, ["73.159.40.48"]);
    assert.equal(body.seenFrom, "73.159.40.48");
    assert.equal((await api.thread(from(k, "73.159.40.48"))).status, 200);
    assert.equal((await api.post(new Request(`${BASE}/messages`, { method: "POST", headers: { "x-api-key": k.key, "x-real-ip": "73.159.40.48" }, body: JSON.stringify({ body: "hi" }) }))).status, 201);
    assert.equal(logs.length, 0);
  });

  it("from elsewhere: 403 address_not_allowed saying the address seen, one log line, nothing done; counted as a failure for that address", async () => {
    const k = kept(["73.159.40.48"]);
    const res = await api.post(new Request(`${BASE}/messages`, { method: "POST", headers: { "x-api-key": k.key, "x-real-ip": "198.51.100.9" }, body: JSON.stringify({ body: "hi" }) }));
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.error.code, "address_not_allowed");
    assert.match(body.error.message, /198\.51\.100\.9/);
    assert.equal(store.messages.length, 0);
    assert.deepEqual(store.touched, []);
    assert.deepEqual(logs, ["[peers] key=kept-agent refused: from 198.51.100.9, not one of its allowed addresses"]);
    for (let i = 0; i < 9; i++) assert.equal((await api.about(from(k, "198.51.100.9"))).status, 403);
    const over = await api.about(from(k, "198.51.100.9"));
    assert.equal(over.status, 429);
    assert.ok(Number(over.headers.get("retry-after")) > 800);
    assert.equal(logs.length, 10, "a 429 isn't logged again");
    // (the allowed address goes on)
    assert.equal((await api.about(from(k, "73.159.40.48"))).status, 200);
    assert.equal((await api.notFound(from(k, "198.51.100.10"))).status, 403);
  });

  it("ranges, IPv6 and IPv4 mapped into IPv6", async () => {
    const k = kept(["203.0.113.0/24", "2001:db8:aa::/48", "2001:db8::7"]);
    for (const ip of ["203.0.113.1", "203.0.113.254", "::ffff:203.0.113.9", "2001:db8:aa:1::5", "2001:DB8:0:0:0:0:0:7"]) assert.equal((await api.about(from(k, ip))).status, 200, ip);
    for (const ip of ["203.0.114.1", "2001:db8:ab::1", "2001:db8::8", "::1"]) assert.equal((await api.about(from(k, ip))).status, 403, ip);
  });

  it("only X-Real-IP counts: an X-Forwarded-For a client wrote is never read, and with no address seen a kept key is refused", async () => {
    const k = kept(["73.159.40.48"]);
    // a client's own X-Forwarded-For goes first in the header nginx passes on: ignored
    assert.equal((await api.about(from(k, "198.51.100.9", { "x-forwarded-for": "73.159.40.48, 198.51.100.9" }))).status, 403);
    assert.equal((await api.about(from(k, null, { "x-forwarded-for": "73.159.40.48" }))).status, 403);
    assert.equal((await api.about(from(k, "not-an-address"))).status, 403);
    assert.match(logs[1], /from an unknown address/);
    // and the right one, whatever a client put before it
    assert.equal((await api.about(from(k, "73.159.40.48", { "x-forwarded-for": "10.9.9.9" }))).status, 200);
  });

  it("a paused key kept elsewhere says nothing of its pause to a stranger's address", async () => {
    const k = keyRow(8, "kept-paused", { allowedFrom: ["73.159.40.48"], paused: true });
    store.keys.push(k.row);
    assert.equal((await (await api.about(from(k, "198.51.100.9"))).json()).error.code, "address_not_allowed");
    assert.equal((await (await api.about(from(k, "73.159.40.48"))).json()).error.code, "key_paused");
  });
});
