import test from "node:test"
import assert from "node:assert/strict"
import { groupFailures, loginEvent, parseLine, validIP } from "./access-audit-core"

const stamp = "2026-01-02T03:04:05.123456+00:00 host"
const ip = "192.0.2.1"
const ssh = `${stamp} sshd[42]: Failed password for invalid user secret from ${ip} port 54231 ssh2`
const web = `${ip} - secret [02/Jan/2026:05:04:05 +0200] "GET /api/secret?key=secret HTTP/1.1" 403 12 "-" "secret"`
const ufw = `${stamp} kernel: [123.456] [UFW BLOCK] IN=eth0 OUT= MAC=secret SRC=2001:db8::1 DST=${ip} PROTO=TCP DPT=22`

test("SSH and admin events discard identity and unknown reasons", () => {
  const failure = parseLine("SSH", ssh)
  assert.equal(failure?.reason, "Password")
  assert.equal(failure?.at, Date.parse("2026-01-02T03:04:05.123Z"))
  const accepted = parseLine("SSH", ssh.replace("Failed password", "Accepted publickey").replace("invalid user ", ""))
  assert.equal(accepted?.ok, true)
  assert.equal(accepted?.reason, "Public key")
  const row = { event: "login", ok: false, ip, at: new Date(), reason: "secret" }
  assert.equal(loginEvent(row)?.reason, "Login failed")
  assert.equal(loginEvent({ ...row, event: "logout" }), null)
  assert.doesNotMatch(JSON.stringify([failure, accepted, loginEvent(row)]), /secret/)
})

test("web denials normalize offsets and expose only path categories", () => {
  const event = parseLine("Web", web)
  assert.equal(event?.at, Date.parse("2026-01-02T03:04:05Z"))
  assert.equal(event?.destination, "API")
  assert.doesNotMatch(JSON.stringify(event), /secret/)
  assert.equal(parseLine("Web", web.replace("403", "401"))?.reason, "401 Unauthorized")
  assert.equal(parseLine("Web", web.replace("403", "200")), null)
  assert.equal(parseLine("Web", web.replace("/api/", "/private/"))?.destination, "Other path")
})

test("only inbound blocks with valid addresses and ports", () => {
  assert.equal(parseLine("Firewall", ufw)?.destination, "TCP 22")
  assert.equal(parseLine("Firewall", ufw.replace("OUT=", "OUT=eth1")), null)
  assert.equal(parseLine("Firewall", ufw.replace("DPT=22", "DPT=99999")), null)
  assert.equal(parseLine("SSH", ssh.replace(ip, "bad")), null)
  assert.equal(validIP("fe80::1%secret"), false)
})

test("success must follow the latest failure for the same service and IP", () => {
  const event = parseLine("SSH", ssh)
  assert.ok(event)
  const success = { ...event, ok: true, at: 3 }
  const events = [{ ...event, at: 2 }, { ...event, at: 1 }]
  const [group] = groupFailures([success, ...events])
  assert.equal(group.count, 2)
  assert.equal(group.at, 2)
  assert.equal(group.laterSuccess, true)
  for (const other of [{ ...success, at: 2 }, { ...success, ip: "::1" }, { ...success, service: "Admin" as const }]) {
    assert.equal(groupFailures([...events, other])[0].laterSuccess, false)
  }
  assert.equal(groupFailures([...events, { ...event, reason: "Public key" }]).length, 2)
})
