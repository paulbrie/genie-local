import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CLOSE_REASON_BYTES,
  linkInfo,
  MIN_PROTO,
  minProtoOf,
  PROTO,
  protocolFields,
  protoNotice,
  protoOf,
  TOO_OLD,
  tooOld,
  versionLine,
} from "./proto-core.mjs";

describe("the Remote Control protocol's version", () => {
  it("serves every client ever installed, today", () => {
    assert.equal(PROTO, 1);
    assert.equal(MIN_PROTO, 1);
    assert.equal(TOO_OLD, 4426);
    assert.notEqual(TOO_OLD, 4401);
  });

  it("reads a claim or hello without proto as 1", () => {
    assert.equal(protoOf({ t: "hello", token: "x" }), 1);
    assert.equal(protoOf({ t: "claim", kind: "desktop", code: "ABCD-2345", proto: 1 }), 1);
    assert.equal(protoOf({ proto: 2 }), 2);
    assert.equal(protoOf({ proto: 999 }), 999);
    for (const bad of [0, -1, 1.5, 1000, "2", null, true, {}, [], NaN, Infinity]) {
      assert.equal(protoOf({ proto: bad }), 1, JSON.stringify(bad));
    }
    assert.equal(protoOf(null), 1);
    assert.equal(protoOf("hello"), 1);
  });

  it("keeps the client's info small, with the protocol it spoke", () => {
    const desktop = linkInfo({ t: "hello", proto: 1, info: { version: "0.3.1", os: "macOS aarch64", hostname: "mac", user: "ana", extra: "dropped" } });
    assert.deepEqual(JSON.parse(JSON.stringify(desktop)), { version: "0.3.1", os: "macOS aarch64", hostname: "mac", user: "ana", proto: 1 });
    // a client from before the field: stored as 1
    assert.equal(linkInfo({ t: "hello", info: { userAgent: "Chrome", version: "0.2.1" } }).proto, 1);
    assert.equal(linkInfo({ info: "not an object" }).proto, 1);
    assert.equal(linkInfo({ info: { version: "x".repeat(99) } }).version?.length, 30);
    assert.equal(linkInfo({ info: { userAgent: "u".repeat(999) } }).userAgent?.length, 300);
    assert.equal(linkInfo({ proto: 3, info: {} }).proto, 3);
  });

  it("answers paired and welcome with what it speaks and the oldest it serves", () => {
    assert.deepEqual(protocolFields(1), { proto: 1, minProto: 1 });
    assert.deepEqual(protocolFields(2), { proto: PROTO, minProto: 2 });
  });

  it("refuses nobody while the minimum is 1", () => {
    for (const kind of ["desktop", "chrome"]) {
      assert.equal(tooOld(kind, 1, MIN_PROTO), null);
      assert.equal(tooOld(kind, protoOf({}), MIN_PROTO), null);
    }
  });

  it("refuses a client below the minimum with 4426, never 4401, in a reason a close frame can carry", () => {
    for (const kind of ["desktop", "chrome", "anything"]) {
      const r = tooOld(kind, 1, 2);
      assert.ok(r);
      assert.equal(r.code, 4426);
      assert.notEqual(r.code, 4401);
      assert.ok(Buffer.byteLength(r.reason) <= CLOSE_REASON_BYTES, `${Buffer.byteLength(r.reason)} bytes: ${r.reason}`);
      assert.match(r.reason, /too old/);
      assert.match(r.reason, /keeps its pairing/);
      assert.deepEqual(r.frame, { code: 4426, proto: PROTO, minProto: 2 });
    }
    assert.match(tooOld("desktop", 1, 2)!.reason, /^Spiridush Desktop/);
    assert.match(tooOld("chrome", 1, 2)!.reason, /^Spiridush Bridge/);
    assert.equal(tooOld("desktop", 2, 2), null);
    assert.equal(tooOld("desktop", 3, 2), null);
  });

  it("takes the test minimum only outside production", () => {
    assert.equal(minProtoOf({}), MIN_PROTO);
    assert.equal(minProtoOf(undefined), MIN_PROTO);
    assert.equal(minProtoOf({ REMOTE_CONTROL_TEST_MIN_PROTO: "2" }), 2);
    assert.equal(minProtoOf({ REMOTE_CONTROL_TEST_MIN_PROTO: "2", NODE_ENV: "development" }), 2);
    assert.equal(minProtoOf({ REMOTE_CONTROL_TEST_MIN_PROTO: "2", NODE_ENV: "production" }), MIN_PROTO);
    for (const bad of ["", "0", "-1", "1.5", "two", "1000"]) assert.equal(minProtoOf({ REMOTE_CONTROL_TEST_MIN_PROTO: bad }), MIN_PROTO, bad);
  });

  it("says a pairing's app version and protocol in a few words", () => {
    assert.equal(versionLine("desktop", "0.3.1", 1), "app 0.3.1 · protocol 1");
    assert.equal(versionLine("chrome", "0.2.2", 1), "extension 0.2.2 · protocol 1");
    assert.equal(versionLine("desktop", undefined, undefined), "protocol 1");
    assert.equal(versionLine("desktop", "", 0), "protocol 1");
  });

  it("tells the page when a pairing must be updated, and when a newer one is only available", () => {
    assert.equal(protoNotice("desktop", "0.3.0", 1, { proto: 1, minProto: 1 }), null);
    assert.equal(protoNotice("desktop", "0.3.0", 1, null), null);
    const out = protoNotice("desktop", "0.3.0", 1, { proto: 2, minProto: 2 });
    assert.equal(out?.level, "outdated");
    assert.equal(out?.title, "Update Spiridush Desktop");
    assert.match(out!.text, /version 0\.3\.0 speaks protocol 1 and this server needs 2 or later/);
    assert.match(out!.text, /keeps its pairing/);
    const ext = protoNotice("chrome", undefined, undefined, { proto: 2, minProto: 2 });
    assert.equal(ext?.level, "outdated");
    assert.match(ext!.title, /extension/);
    assert.match(ext!.text, /this copy speaks protocol 1/);
    const older = protoNotice("desktop", "0.3.1", 1, { proto: 2, minProto: 1 });
    assert.equal(older?.level, "older");
    assert.match(older!.text, /still works/);
    assert.equal(protoNotice("desktop", "0.4.0", 2, { proto: 2, minProto: 2 }), null);
  });
});
