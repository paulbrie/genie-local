import assert from "node:assert/strict";
import { test } from "node:test";

import { groupFailures, loginEvent, normalizeIP, parseLine, validIP } from "./access-audit-core";

const EXPANDED = "2001:0DB8:0000:0000:0000:FF00:0042:8329";
const COMPRESSED = "2001:db8::ff00:42:8329";

test("normalizeIP normalizes IPv6 via URL hostname and strips brackets", () => {
  assert.equal(normalizeIP(EXPANDED), COMPRESSED);
  assert.equal(normalizeIP(COMPRESSED), COMPRESSED);
  assert.equal(normalizeIP(`[${EXPANDED}]`), COMPRESSED);
  assert.equal(normalizeIP("::1"), "::1");
  assert.equal(normalizeIP("FE80::1"), "fe80::1");
  assert.equal(normalizeIP("::ffff:192.0.2.1"), "::ffff:c000:201");
  assert.equal(normalizeIP("192.0.2.1"), "192.0.2.1");
});

test("normalizeIP leaves malformed addresses unchanged and validIP rejects them", () => {
  for (const bad of ["", "not-an-ip", "[192.0.2.1]", "999.0.2.1", "2001:db8:::1", "fe80::1%eth0", "[2001:db8::1", "2001:db8::1]"]) {
    assert.equal(normalizeIP(bad), bad);
    assert.equal(validIP(bad), false);
  }
  assert.equal(validIP("192.0.2.1"), true);
  assert.equal(validIP(COMPRESSED), true);
});

test("loginEvent normalizes IPv6 and rejects malformed IPs", () => {
  const event = loginEvent({ event: "login", ok: false, ip: EXPANDED, at: new Date("2026-12-21T12:00:00Z"), reason: "wrong_password" });
  assert.equal(event?.ip, COMPRESSED);
  assert.equal(loginEvent({ event: "login", ok: false, ip: "999.0.2.1", at: new Date(), reason: null }), null);
  assert.equal(loginEvent({ event: "login", ok: false, ip: "fe80::1%eth0", at: new Date(), reason: null }), null);
});

test("web and firewall events normalize IPv6", () => {
  const web = parseLine("Web", `${EXPANDED} - - [21/Dec/2026:12:00:00 +0000] "GET /api/secret?token=hidden HTTP/1.1" 401 12 "https://example.test/" "SyntheticAgent/1.0"`);
  assert.equal(web?.ip, COMPRESSED);
  assert.equal(web?.destination, "API");
  const firewall = parseLine("Firewall", `2026-12-21T12:00:00Z host kernel: [12345.6] [UFW BLOCK] IN=eth0 OUT= SRC=${EXPANDED} DST=192.0.2.10 PROTO=TCP DPT=22`);
  assert.equal(firewall?.ip, COMPRESSED);
  assert.equal(parseLine("Web", `999.0.2.1 - - [21/Dec/2026:12:00:00 +0000] "GET / HTTP/1.1" 403 12 "-" "-"`), null);
  assert.equal(parseLine("Firewall", `2026-12-21T12:00:00Z host kernel: [UFW BLOCK] IN=eth0 OUT= SRC=fe80::1%eth0 DST=192.0.2.10 PROTO=TCP DPT=22`), null);
});

test("SSH recognizes keyboard-interactive/pam and sshd-session, preserving existing methods", () => {
  const failed = parseLine("SSH", `2026-12-21T12:00:00Z host sshd-session[42]: Failed keyboard-interactive/pam for invalid user synthetic-user from ${EXPANDED} port 22 ssh2`);
  assert.deepEqual(failed, { service: "SSH", ip: COMPRESSED, destination: "SSH", reason: "Keyboard-interactive", at: Date.parse("2026-12-21T12:00:00Z"), ok: false });
  const accepted = parseLine("SSH", `2026-12-21T12:01:00Z host sshd[43]: Accepted keyboard-interactive/pam for synthetic-user from 192.0.2.1 port 22 ssh2`);
  assert.equal(accepted?.ok, true);
  assert.equal(accepted?.reason, "Keyboard-interactive");
  assert.equal(parseLine("SSH", `2026-12-21T12:02:00Z host sshd-session[44]: Failed pam for synthetic-user from 192.0.2.2 port 22 ssh2`)?.reason, "PAM");
  assert.equal(parseLine("SSH", `2026-12-21T12:03:00Z host sshd-session[45]: Accepted keyboard-interactive for synthetic-user from 192.0.2.3 port 22 ssh2`)?.ok, true);
  assert.equal(parseLine("SSH", `2026-12-21T12:04:00Z host sshd[46]: Failed password for invalid user synthetic-user from 192.0.2.4 port 22 ssh2`)?.reason, "Password");
  assert.equal(parseLine("SSH", `2026-12-21T12:05:00Z host sshd[47]: Accepted publickey for synthetic-user from 192.0.2.5 port 22 ssh2`)?.reason, "Public key");
  assert.equal(parseLine("SSH", `2026-12-21T12:06:00Z host sshd-session[48]: Failed keyboard-interactive/pam for synthetic-user from 999.0.2.1 port 22 ssh2`), null);
});

test("later success matches across IPv6 representations", () => {
  const failure = parseLine("SSH", `2026-12-21T12:00:00Z host sshd[42]: Failed keyboard-interactive/pam for synthetic-user from ${EXPANDED} port 22 ssh2`);
  const success = parseLine("SSH", `2026-12-21T12:01:00Z host sshd-session[43]: Accepted keyboard-interactive/pam for synthetic-user from ${COMPRESSED} port 22 ssh2`);
  assert.ok(failure && success);
  const [group] = groupFailures([failure, success]);
  assert.equal(group.laterSuccess, true);
  assert.equal(group.ip, COMPRESSED);
  const earlier = parseLine("SSH", `2026-12-21T11:59:00Z host sshd[41]: Accepted password for synthetic-user from ${COMPRESSED} port 22 ssh2`);
  assert.ok(earlier);
  assert.equal(groupFailures([failure, earlier])[0].laterSuccess, false);
});

test("events do not retain usernames, query secrets, referers or user agents", () => {
  const ssh = parseLine("SSH", `2026-12-21T12:00:00Z host sshd[42]: Failed keyboard-interactive/pam for invalid user hunter2-secret from 192.0.2.1 port 22 ssh2`);
  const web = parseLine("Web", `192.0.2.1 - - [21/Dec/2026:12:00:00 +0000] "GET /login?next=secret-token HTTP/1.1" 403 12 "https://referer-secret.test/" "Agent-secret/1.0"`);
  const rendered = JSON.stringify([ssh, web]);
  for (const secret of ["hunter2-secret", "secret-token", "referer-secret", "Agent-secret"]) assert.ok(!rendered.includes(secret), secret);
});
