import assert from "node:assert/strict";
import { test } from "node:test";

import { DAY_MS, compactLeft, loginLabel, loginState, parseEarliest, readStatus, recheckMs, type LoginReading } from "./claude-login-core";

const NOW = Date.parse("2026-12-16T12:00:00Z");
const at = (days: number) => new Date(NOW + days * DAY_MS).toISOString();
const dated = (days: number, earliest: string | null = null): LoginReading => ({ kind: "dated", expiresAt: at(days), earliestAt: earliest, method: "claude.ai" });

test("readStatus keeps only the method and the dates", () => {
  const r = readStatus(
    JSON.stringify({ loggedIn: true, authMethod: "claude.ai", loginExpiresAt: "2026-12-23T20:46:29.629Z", email: "a@b.c", orgId: "x", subscriptionType: "max" }),
  );
  assert.deepEqual(r, { kind: "dated", expiresAt: "2026-12-23T20:46:29.629Z", earliestAt: null, method: "claude.ai" });
  assert.ok(!JSON.stringify(r).includes("a@b.c"));
});

test("readStatus: signed out, broken, no date, an API key, a bad date", () => {
  assert.deepEqual(readStatus('{"loggedIn":false}'), { kind: "signed-out" });
  assert.deepEqual(readStatus("not json"), { kind: "unknown", reason: "command-failed" });
  assert.deepEqual(readStatus(null), { kind: "unknown", reason: "command-failed" });
  assert.deepEqual(readStatus("[]"), { kind: "unknown", reason: "command-failed" });
  assert.deepEqual(readStatus('{"loggedIn":"yes"}'), { kind: "unknown", reason: "command-failed" });
  assert.deepEqual(readStatus('{"loggedIn":true,"authMethod":"claude.ai"}'), { kind: "unknown", reason: "no-date" });
  assert.deepEqual(readStatus('{"loggedIn":true,"authMethod":"api_key"}'), { kind: "unknown", reason: "api-key" });
  assert.deepEqual(readStatus('{"loggedIn":true,"loginExpiresAt":"soon"}'), { kind: "unknown", reason: "bad-date" });
  assert.deepEqual(readStatus('{"loggedIn":true,"loginExpiresAt":5}'), { kind: "unknown", reason: "bad-date" });
});

test("an odd authMethod is not passed on", () => {
  const r = readStatus('{"loggedIn":true,"authMethod":"<script>","loginExpiresAt":"2026-12-23T00:00:00Z"}');
  assert.equal(r.kind === "dated" && r.method, null);
});

test("the earlier day comes from the text form, only when earlier than the date given", () => {
  const t = "Login method: X\nSign-in ends: between 2026-12-20 and 2026-12-23 (2026-12-23T20:46:29.629Z)\n";
  assert.equal(parseEarliest(t, "2026-12-23T20:46:29.629Z"), "2026-12-20T00:00:00.000Z");
  assert.equal(parseEarliest(t, "2026-12-19T00:00:00Z"), null);
  assert.equal(parseEarliest("Sign-in ends: 2026-12-23", "2026-12-23T00:00:00Z"), null);
  assert.equal(parseEarliest(null, "2026-12-23T00:00:00Z"), null);
  const r = readStatus('{"loggedIn":true,"loginExpiresAt":"2026-12-23T20:46:29.629Z"}', t);
  assert.equal(r.kind === "dated" && r.earliestAt, "2026-12-20T00:00:00.000Z");
});

test("loginState: fine, soon at 7 days, urgent at 2, expired", () => {
  assert.equal(loginState(dated(30), NOW), "fine");
  assert.equal(loginState(dated(7.5), NOW), "fine");
  assert.equal(loginState(dated(7), NOW), "soon");
  assert.equal(loginState(dated(2.5), NOW), "soon");
  assert.equal(loginState(dated(2), NOW), "urgent");
  assert.equal(loginState(dated(0.1), NOW), "urgent");
  assert.equal(loginState(dated(-0.001), NOW), "expired");
  assert.equal(loginState(dated(0), NOW), "expired");
});

test("an earlier day, once near, makes it urgent before the date given", () => {
  assert.equal(loginState(dated(5, at(1)), NOW), "urgent");
  assert.equal(loginState(dated(5, at(3)), NOW), "soon");
  assert.equal(loginState(dated(5, at(-1)), NOW), "urgent");
});

test("other readings", () => {
  assert.equal(loginState({ kind: "signed-out" }, NOW), "signed-out");
  assert.equal(loginState({ kind: "unknown", reason: "no-date" }, NOW), "unknown");
});

test("compactLeft", () => {
  assert.equal(compactLeft(7.9 * DAY_MS), "7 d");
  assert.equal(compactLeft(2 * DAY_MS), "2 d");
  assert.equal(compactLeft(47 * 3_600_000), "47 h");
  assert.equal(compactLeft(20 * 60_000), "20 min");
  assert.equal(compactLeft(10_000), "1 min");
  assert.equal(compactLeft(0), "now");
});

test("loginLabel", () => {
  assert.deepEqual(loginLabel(dated(7.2), NOW), { state: "fine", text: "7 d", long: "Claude login ends in 7 d" });
  assert.equal(loginLabel(dated(-1), NOW).text, "expired");
  assert.equal(loginLabel({ kind: "signed-out" }, NOW).text, "signed out");
  assert.equal(loginLabel({ kind: "unknown", reason: "command-failed" }, NOW).state, "unknown");
});

test("recheckMs: long when far, short when near, past or failed", () => {
  assert.equal(recheckMs(dated(30), NOW), 30 * 60_000);
  assert.equal(recheckMs(dated(5), NOW), 10 * 60_000);
  assert.equal(recheckMs(dated(1), NOW), 5 * 60_000);
  assert.equal(recheckMs(dated(-1), NOW), 5 * 60_000);
  assert.equal(recheckMs({ kind: "signed-out" }, NOW), 5 * 60_000);
  assert.equal(recheckMs({ kind: "unknown", reason: "command-failed" }, NOW), 2 * 60_000);
});
