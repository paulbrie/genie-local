// The Frontier page's server side (frontier-admin.ts, frontier-certs.ts) in a throwaway folder: the pool written to
// inventory.json and read back, a hand-made inventory read as it was (the pool appears with no step), certificates
// generated here (openssl) and replaced from PEM (checked), a worker's request signed for it, workers checked over
// mutual TLS against stand-ins made from those very certificates, keys and grants through a store in memory; nobody
// but an admin gets anything, and no private key is in anything the page is given.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createPrivateKey } from "node:crypto";
import { promises as fs, readFileSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { addressAllowed, newKey } from "./core";
import { loadBridge, readConfig } from "./frontier";
import { bridgeProblems, emptyConfig, forgetChecks, frontierAdmin, type FrontierKeyStore } from "./frontier-admin";
import { certStates, checkReplacement, pemBlocks, workerSans } from "./frontier-certs";
import { checkFailure, FIRST_GRANT, grantAllowsCall, grantAllowsWorker, grantInput, parseConfig, parseGrant, workerInput } from "./frontier-core";
import { allowedList, type FrontierEventRow, type KeyChange, type NewFrontierKey } from "./frontier-store";
import type { KeyListing, PeerKey } from "./store";

let root: string;
let dir: string;
const ssl = (cwd: string, args: string[]) => execFileSync("openssl", args, { cwd, stdio: ["ignore", "ignore", "pipe"] });

/** A store in memory: what the page asked of the database. */
function memoryKeys() {
  const rows: KeyListing[] = [];
  const calls: string[] = [];
  let id = 0;
  const store: FrontierKeyStore = {
    state: async () => (calls.push("state"), { allowed: true, grants: true, events: true }),
    list: async () => (calls.push("list"), rows.map((r) => ({ ...r }))),
    create: async (input: NewFrontierKey) => {
      calls.push("create");
      if (rows.some((r) => r.name === input.name && !r.revokedAt)) throw new (await import("./store")).PeerError(`"${input.name}" has a live key already`);
      const k = newKey();
      const row: KeyListing = {
        id: ++id,
        publicId: k.publicId,
        keyHash: k.hash,
        name: input.name,
        note: input.note,
        scopes: ["frontier"],
        createdBy: input.by,
        createdAt: new Date(),
        expiresAt: input.expiresAt,
        revokedAt: null,
        lastUsedAt: null,
        paused: false,
        nudgedAt: null,
        nudgeError: null,
        allowedFrom: input.allowedFrom,
        frontierGrant: input.grant,
        messages: 0,
        pending: 0,
        unanswered: 0,
        lastAt: null,
      };
      rows.push(row);
      return { key: k.key, row };
    },
    change: async (kid: number, c: KeyChange) => {
      calls.push(`change:${c.kind}`);
      const r = rows.find((x) => x.id === kid && !x.revokedAt);
      if (!r) return null;
      if (c.kind === "pause") r.paused = true;
      if (c.kind === "resume") r.paused = false;
      if (c.kind === "revoke") r.revokedAt = new Date();
      if (c.kind === "scope") {
        r.scopes = c.on ? [...new Set([...r.scopes, "frontier"])] : r.scopes.filter((s) => s !== "frontier");
        if (c.on && r.frontierGrant === null) r.frontierGrant = c.grant ?? null;
      }
      if (c.kind === "allowed") r.allowedFrom = c.list;
      if (c.kind === "grant") r.frontierGrant = c.grant;
      return r as PeerKey;
    },
    events: async (): Promise<FrontierEventRow[]> => (calls.push("events"), [{ id: 1, at: new Date(), keyId: 1, keyName: "k", server: "w1", op: "open session", status: 201, code: null, ms: 12 }]),
  };
  return { store, rows, calls };
}

let mem = memoryKeys();
const logs: string[] = [];
const admin = (who: () => Promise<string> = async () => "owner@example.com") =>
  frontierAdmin({ who, dir: () => dir, keys: mem.store, log: (l) => logs.push(l), checkTimeoutMs: 1500 });

/** Every key file's own lines (its base64), to look for anywhere they mustn't be. */
async function keyLines(): Promise<string[]> {
  const out: string[] = [];
  for (const f of await fs.readdir(dir)) {
    if (!f.endsWith(".key")) continue;
    const text = await fs.readFile(path.join(dir, f), "utf8");
    out.push(...text.split("\n").filter((l) => l.length > 20 && !l.startsWith("-----")));
  }
  return out;
}

const seen: string[] = [];
/** Remember what the page was given, to check after that no private key is in it. */
const kept = <T>(v: T): T => (seen.push(JSON.stringify(v)), v);

before(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "frontier-admin-test-")));
});

after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  dir = path.join(root, `bridge-${Math.random().toString(36).slice(2, 8)}`);
  mem = memoryKeys();
  forgetChecks();
});

describe("the Frontier page: the pool", () => {
  it("empty: nothing set up, the bridge off, what's missing said; the first worker starts inventory.json (0600 in a 0700 folder), the bridge still off", async () => {
    const o = kept(await admin().overview());
    assert.equal(o.config.state, "none");
    assert.deepEqual(o.workers, []);
    assert.ok(o.certs.every((c) => !c.present));
    assert.equal(o.bridge.enabled, false);
    assert.ok(o.bridge.problems.includes("No worker is enabled."));
    assert.deepEqual(await admin().addWorker({ name: "w1", address: "10.0.0.12", note: "eu-west, 8 cores" }), { ok: true });
    assert.equal((await fs.stat(dir)).mode & 0o777, 0o700);
    assert.equal((await fs.stat(path.join(dir, "inventory.json"))).mode & 0o777, 0o600);
    const c = await readConfig(dir);
    assert.ok(c.state === "ok");
    assert.deepEqual(c.config.servers, [{ name: "w1", host: "10.0.0.12", ip: "10.0.0.12", port: 8443, enabled: true, note: "eu-west, 8 cores" }]);
    assert.equal(c.config.bridge.enabled, false);
    assert.equal(c.config.cert, path.join(dir, "bridge-client.pem"));
    // the bridge: off, so not configured for any agent
    await assert.rejects(loadBridge(dir), /switched off|certificate/);
  });

  it("checks what's typed: a name of a-z, 0-9 and -, unique, never renamed; an address and a TLS name; a port", async () => {
    const pool = [{ name: "w1", host: "w1", ip: "10.0.0.1", port: 8443, enabled: true, note: null }];
    for (const bad of [
      { name: "W1", address: "10.0.0.2" },
      { name: "-w", address: "10.0.0.2" },
      { name: "a".repeat(33), address: "10.0.0.2" },
      { name: "w1", address: "10.0.0.2" },
      { name: "w2", address: "" },
      { name: "w2", address: "http://10.0.0.2" },
      { name: "w2", address: "10.0.0.2:8443" },
      { name: "w2", address: "10.0.0.2", port: 0 },
      { name: "w2", address: "10.0.0.2", port: "x" },
      { name: "w2", address: "10.0.0.2", tlsName: "bad name" },
      { name: "w2", address: "10.0.0.2", enabled: "yes" },
    ]) {
      assert.ok("error" in workerInput(bad, pool), JSON.stringify(bad));
    }
    assert.ok("error" in workerInput({ name: "w9", address: "10.0.0.2" }, pool, "w1"), "a rename");
    assert.deepEqual(workerInput({ name: "w2", address: " [FD00::2] ", tlsName: "W2.Frontier.Internal", port: "9443", note: "a\nb\u0007 c" }, pool), {
      name: "w2",
      ip: "fd00::2",
      host: "w2.frontier.internal",
      port: 9443,
      note: "a b c",
      enabled: true,
    });
    assert.deepEqual(workerInput({ name: "w3", address: "worker-3.internal" }, pool), { name: "w3", ip: "worker-3.internal", host: "worker-3.internal", port: 8443, note: null, enabled: true });
  });

  it("edit, disable, remove: the file follows; a worker named twice or one not there is refused in words", async () => {
    const a = admin();
    assert.ok((await a.addWorker({ name: "w1", address: "10.0.0.1" })).ok);
    assert.ok((await a.addWorker({ name: "w2", address: "10.0.0.2" })).ok);
    assert.deepEqual(await a.addWorker({ name: "w2", address: "10.0.0.3" }), { ok: false, error: "The pool has a worker named w2 already." });
    assert.ok((await a.updateWorker("w2", { name: "w2", address: "10.0.0.9", tlsName: "w2.x", port: 9000, note: "moved" })).ok);
    assert.ok((await a.setWorkerEnabled("w1", false)).ok);
    let c = await readConfig(dir);
    assert.ok(c.state === "ok");
    assert.deepEqual(
      c.config.servers.map((s) => [s.name, s.ip, s.host, s.port, s.enabled, s.note]),
      [
        ["w1", "10.0.0.1", "10.0.0.1", 8443, false, null],
        ["w2", "10.0.0.9", "w2.x", 9000, true, "moved"],
      ],
    );
    assert.ok((await a.removeWorker("w1")).ok);
    assert.equal((await a.removeWorker("w1")).ok, false);
    assert.equal((await a.updateWorker("nope", { name: "nope", address: "10.0.0.1" })).ok, false);
    c = await readConfig(dir);
    assert.ok(c.state === "ok" && c.config.servers.length === 1);
    assert.ok(logs.some((l) => /^\[frontier\] owner@example.com: removed worker w1$/.test(l)));
  });

  it("an inventory made by hand before the page is the pool at once: read as it is, every worker enabled, the bridge on; never rewritten by a read; the first edit keeps it all", async () => {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const hand = {
      servers: { t2: { host: "t2.example.internal", ip: "10.1.0.2", port: 8443 }, t1: { host: "t1.example.internal", ip: "10.1.0.1", port: 8443 } },
      cert: path.join(dir, "bridge-client.pem"),
      key: path.join(dir, "bridge-client.key"),
      ca: path.join(dir, "server-ca.pem"),
      version: "sha256:abc",
    };
    const text = JSON.stringify(hand);
    await fs.writeFile(path.join(dir, "inventory.json"), text, { mode: 0o600 });
    const o = kept(await admin().overview());
    assert.equal(o.config.state, "ok");
    assert.deepEqual(
      o.workers.map((w) => [w.name, w.address, w.tlsName, w.port, w.enabled]),
      [
        ["t1", "10.1.0.1", "t1.example.internal", 8443, true],
        ["t2", "10.1.0.2", "t2.example.internal", 8443, true],
      ],
    );
    assert.equal(o.bridge.enabled, true);
    assert.equal(o.bridge.battleMinutes, 65);
    assert.equal(await fs.readFile(path.join(dir, "inventory.json"), "utf8"), text, "reading changes nothing");
    assert.ok((await admin().setWorkerEnabled("t2", false)).ok);
    const after_ = JSON.parse(await fs.readFile(path.join(dir, "inventory.json"), "utf8"));
    assert.deepEqual(after_.servers.t1, { host: "t1.example.internal", ip: "10.1.0.1", port: 8443, enabled: true });
    assert.equal(after_.servers.t2.enabled, false);
    assert.equal(after_.version, "sha256:abc");
    assert.deepEqual(after_.bridge, { enabled: true, battleMinutes: 65 });
    // (kept beside it, as any file the page replaces)
    assert.ok((await fs.readdir(dir)).some((f) => f.startsWith("inventory.json.bak-")));
  });

  it("an inventory it can't read is said, and never written over", async () => {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "inventory.json"), '{"servers": {"T 1": {}}}');
    const o = await admin().overview();
    assert.equal(o.config.state, "error");
    const r = await admin().addWorker({ name: "w1", address: "10.0.0.1" });
    assert.equal(r.ok, false);
    assert.equal(await fs.readFile(path.join(dir, "inventory.json"), "utf8"), '{"servers": {"T 1": {}}}');
  });

  it("the switch and the battle limit: written, read back by the bridge's parser; 1 to 240 minutes", async () => {
    const a = admin();
    assert.ok((await a.setBridge({ enabled: true })).ok);
    assert.ok((await a.setBridge({ battleMinutes: "90" })).ok);
    for (const bad of [0, 241, "x", 1.5]) assert.equal((await a.setBridge({ battleMinutes: bad })).ok, false, String(bad));
    assert.equal((await a.setBridge({ enabled: "on" })).ok, false);
    const c = parseConfig(JSON.parse(await fs.readFile(path.join(dir, "inventory.json"), "utf8")));
    assert.ok(!("error" in c));
    assert.deepEqual(c.bridge, { enabled: true, battleMinutes: 90 });
    assert.ok((await a.setBridge({ enabled: false })).ok);
    assert.deepEqual((await a.overview()).bridge.battleMinutes, 90);
  });
});

describe("the Frontier page: certificates and workers over mutual TLS", () => {
  let workerDir: string;
  const servers: https.Server[] = [];
  after(async () => {
    for (const s of servers) {
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
    }
  });

  /** A stand-in worker on the loopback: its key and request made "on the worker", its certificate signed by the page. */
  async function standIn(opts: { name: string; tls: string; trust?: string; status?: object }) {
    workerDir = await fs.mkdtemp(path.join(root, "worker-"));
    ssl(workerDir, ["req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "server-key.pem", "-out", "worker.csr", "-subj", `/CN=${opts.tls}`]);
    const a = admin();
    // (the pool's entry first: its certificate's names come from there)
    if (!(await readConfig(dir).then((c) => c.state === "ok" && c.config.servers.some((s) => s.name === opts.name)))) {
      assert.ok((await a.addWorker({ name: opts.name, address: "127.0.0.1", tlsName: opts.tls, port: 1 })).ok);
    }
    const signed = kept(await a.signWorker(opts.name, await fs.readFile(path.join(workerDir, "worker.csr"), "utf8")));
    assert.ok(signed.ok, JSON.stringify(signed));
    const server = https.createServer(
      { key: readFileSync(path.join(workerDir, "server-key.pem")), cert: signed.cert, ca: opts.trust ?? signed.coordinatorCa!, requestCert: true, rejectUnauthorized: true, minVersion: "TLSv1.3" },
      (req, res) => {
        res.writeHead(req.url === "/v1/status" ? 200 : 404, { "content-type": "application/json" });
        res.end(JSON.stringify(opts.status ?? { version: "w-1.2.3", capacity: 8, active: false, count: 0, busy: 3, completed: 41, uptime: 7200 }));
      },
    );
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    assert.ok((await a.updateWorker(opts.name, { name: opts.name, address: "127.0.0.1", tlsName: opts.tls, port })).ok);
    return { port, cert: signed.cert };
  }

  it("generate: the three made here (0600), the bridge's signed by the coordinator CA, each key matching; again, nothing replaced; a worker's request signed for its pool names; the worker answers the check", async () => {
    const a = admin();
    const g = kept(await a.generateCerts(null));
    assert.ok(g.ok && g.made.length === 3, JSON.stringify(g));
    for (const f of ["server-ca.pem", "server-ca.key", "coordinator-ca.pem", "coordinator-ca.key", "bridge-client.pem", "bridge-client.key", "inventory.json"]) {
      assert.equal((await fs.stat(path.join(dir, f))).mode & 0o777, 0o600, f);
    }
    assert.ok(!(await fs.readdir(dir)).some((f) => f.startsWith(".issue-")), "no scratch left");
    const states = await certStates(dir, null);
    assert.ok(states.every((s) => s.present && s.keyPresent && s.keyMatches && s.summary?.expiry === "ok"));
    assert.equal(states.find((s) => s.kind === "client")!.signedByCoordinator, true);
    assert.ok(states.find((s) => s.kind === "workersCa")!.summary!.isCa);
    assert.ok(!states.find((s) => s.kind === "client")!.summary!.isCa);
    const again = await a.generateCerts(null);
    assert.ok(again.ok && again.made.length === 0 && again.kept.length === 3);

    const w = await standIn({ name: "w1", tls: "w1.frontier.test" });
    // its names: the pool's (DNS and IP), whatever the request said
    const sans = execFileSync("openssl", ["x509", "-noout", "-ext", "subjectAltName"], { input: w.cert }).toString();
    assert.match(sans, /DNS:w1\.frontier\.test, IP Address:127\.0\.0\.1/);
    const checked = kept(await a.checkWorkers(null));
    assert.ok(checked.ok);
    assert.deepEqual(
      checked.checks.map((c) => [c.name, c.ok, c.status?.capacity, c.status?.busy, c.status?.version, c.status?.uptime]),
      [["w1", true, 8, 3, "w-1.2.3", 7200]],
    );
    // the last check shows on the page until the next
    assert.equal((await a.overview()).workers[0].check?.ok, true);
    // and the bridge itself reaches it, once on
    await a.setBridge({ enabled: true });
    const b = await loadBridge(dir);
    assert.equal(b.inv.servers[0].name, "w1");
  });

  it("a worker that fails says why in plain words: refused, a name its certificate lacks, our certificate not accepted", async () => {
    const a = admin();
    assert.ok((await a.generateCerts(null)).ok);
    const good = await standIn({ name: "w1", tls: "w1.frontier.test" });
    // another CA's certificate is what it trusts: ours isn't accepted
    const other = await fs.mkdtemp(path.join(root, "other-ca-"));
    ssl(other, ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-subj", "/CN=other", "-days", "2"]);
    await standIn({ name: "w2", tls: "w2.frontier.test", trust: await fs.readFile(path.join(other, "ca.pem"), "utf8") });
    // the same worker under a name its certificate doesn't have
    assert.ok((await a.addWorker({ name: "w3", address: "127.0.0.1", tlsName: "w9.frontier.test", port: good.port })).ok);
    // nothing listening
    const probe = https.createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const closed = (probe.address() as AddressInfo).port;
    await new Promise((r) => probe.close(r));
    assert.ok((await a.addWorker({ name: "w4", address: "127.0.0.1", port: closed })).ok);
    const r = await a.checkWorkers(null);
    assert.ok(r.ok);
    const by = Object.fromEntries(r.checks.map((c) => [c.name, c]));
    assert.equal(by.w1.ok, true);
    assert.equal(by.w2.ok, false);
    assert.ok(by.w2.kind === "our-certificate" || by.w2.kind === "reset", `${by.w2.kind}: ${by.w2.words}`);
    assert.equal(by.w3.kind, "certificate");
    assert.match(by.w3.words!, /doesn't name w9\.frontier\.test/);
    assert.equal(by.w4.kind, "refused");
    assert.match(by.w4.words!, /^Refused/);
  });

  it("without the bridge's certificate a check says so, and asks nobody", async () => {
    const a = admin();
    assert.ok((await a.addWorker({ name: "w1", address: "127.0.0.1", port: 9 })).ok);
    const r = await a.checkWorkers(["w1"]);
    assert.ok(r.ok && r.checks[0].kind === "our-certificate" && /Certificates/.test(r.checks[0].words!));
  });

  it("replace: what's pasted is checked (reads, not expired, a CA or not as it should be, its key matching, not encrypted); the old files kept as .bak; the inventory points at them", async () => {
    const a = admin();
    assert.ok((await a.generateCerts(null)).ok);
    const work = await fs.mkdtemp(path.join(root, "replace-"));
    // a new certificate for the bridge, signed by this server's coordinator CA (as the owner might make elsewhere)
    ssl(work, ["req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "c.key", "-out", "c.csr", "-subj", "/CN=elsewhere"]);
    await fs.writeFile(path.join(work, "c.ext"), "extendedKeyUsage=clientAuth\n");
    ssl(work, ["x509", "-req", "-in", "c.csr", "-CA", path.join(dir, "coordinator-ca.pem"), "-CAkey", path.join(dir, "coordinator-ca.key"), "-set_serial", "7", "-days", "30", "-extfile", "c.ext", "-out", "c.pem"]);
    // one from another CA, one expired, an encrypted key
    ssl(work, ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "o.key", "-out", "o.pem", "-subj", "/CN=other", "-days", "2", "-addext", "basicConstraints=critical,CA:FALSE", "-addext", "extendedKeyUsage=clientAuth"]);
    ssl(work, ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "x.key", "-out", "x.pem", "-subj", "/CN=old", "-days", "1", "-addext", "basicConstraints=critical,CA:FALSE"]);
    ssl(work, ["pkey", "-in", "c.key", "-aes256", "-passout", "pass:secret", "-out", "enc.key"]);
    const t = (f: string) => readFileSync(path.join(work, f), "utf8");
    const cert = t("c.pem");
    const key = t("c.key");

    // (three days on, the one-day certificate has expired)
    const later = frontierAdmin({ who: async () => "owner@example.com", dir: () => dir, keys: mem.store, now: () => new Date(Date.now() + 3 * 86_400_000) });
    const refused = async (kind: "client" | "workersCa", c: string, k: string | null, re: RegExp, by = a) => {
      const r = kept(await by.replaceCert(kind, c, k));
      assert.ok(!r.ok && re.test(r.error), `${re}: ${JSON.stringify(r)}`);
      // (an error never quotes what was pasted)
      for (const line of [...c.split("\n"), ...(k ?? "").split("\n")].filter((l) => l.length > 20 && !l.startsWith("-----"))) assert.ok(!r.ok && !r.error.includes(line));
    };
    await refused("client", cert, null, /needs its private key/);
    await refused("client", cert, t("o.key"), /doesn't belong/);
    await refused("client", key, key, /holds a private key/);
    await refused("client", "hello", key, /No certificate there/);
    await refused("client", t("x.pem"), t("x.key"), /expired/, later);
    await refused("client", cert, t("enc.key"), /encrypted/);
    await refused("workersCa", cert, key, /isn't a CA/);
    await refused("client", readFileSync(path.join(dir, "server-ca.pem"), "utf8"), null, /needs its private key|CA certificate/);
    // from another CA: accepted, with a warning
    const warned = kept(await a.replaceCert("client", t("o.pem"), t("o.key")));
    assert.ok(warned.ok && warned.warnings.some((w) => /isn't signed by this server's coordinator CA/.test(w)));
    const before_ = (await fs.readdir(dir)).filter((f) => f.includes(".bak-")).length;
    const ok = kept(await a.replaceCert("client", cert, key));
    assert.ok(ok.ok && ok.warnings.length === 0, JSON.stringify(ok));
    assert.ok((await fs.readdir(dir)).filter((f) => f.includes(".bak-")).length >= before_);
    assert.equal(readFileSync(path.join(dir, "bridge-client.pem"), "utf8"), pemBlocks(cert)[0].pem);
    assert.equal((await fs.stat(path.join(dir, "bridge-client.key"))).mode & 0o777, 0o600);
    // written as PKCS#8, the same key
    assert.ok(createPrivateKey(readFileSync(path.join(dir, "bridge-client.key"))).equals(createPrivateKey(key)));
    const st = (await certStates(dir, null)).find((s) => s.kind === "client")!;
    assert.ok(st.keyMatches && st.signedByCoordinator && st.summary!.subject === "CN=elsewhere" && st.summary!.expiry === "soon");
    // a CA without its key: kept as the certificate only, the old key set aside
    const ca = await fs.mkdtemp(path.join(root, "ca-"));
    ssl(ca, ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-subj", "/CN=their CA", "-days", "40", "-addext", "basicConstraints=critical,CA:TRUE"]);
    const caOnly = kept(await a.replaceCert("workersCa", readFileSync(path.join(ca, "ca.pem"), "utf8"), null));
    assert.ok(caOnly.ok && caOnly.warnings.some((w) => /old key was set aside/.test(w)));
    const wca = (await certStates(dir, null)).find((s) => s.kind === "workersCa")!;
    assert.ok(wca.summary!.subject === "CN=their CA" && !wca.keyPresent);
    // so nothing can be signed with it here
    assert.ok((await a.addWorker({ name: "w1", address: "10.0.0.1" })).ok);
    const sign = await a.signWorker("w1", "-----BEGIN CERTIFICATE REQUEST-----\nAAAA\n-----END CERTIFICATE REQUEST-----\n");
    assert.ok(!sign.ok && /no workers' CA with its key/.test(sign.error));
  });

  it("a worker's request: a key pasted by mistake is refused and not kept; garbage refused; a worker not in the pool refused", async () => {
    const a = admin();
    assert.ok((await a.generateCerts(null)).ok);
    assert.ok((await a.addWorker({ name: "w1", address: "10.0.0.1" })).ok);
    const key = readFileSync(path.join(dir, "bridge-client.key"), "utf8");
    const r1 = kept(await a.signWorker("w1", key));
    assert.ok(!r1.ok && /it stays on the worker/.test(r1.error));
    const r2 = await a.signWorker("w1", "-----BEGIN CERTIFICATE REQUEST-----\nAAAA\n-----END CERTIFICATE REQUEST-----\n");
    assert.ok(!r2.ok && /can't be read/.test(r2.error));
    const r3 = await a.signWorker("nope", "x");
    assert.ok(!r3.ok && /Add the worker to the pool first/.test(r3.error));
    assert.ok(!(await fs.readdir(dir)).some((f) => f.startsWith(".issue-")));
    assert.equal(workerSans({ host: "w1.x", ip: "10.0.0.1" }), "DNS:w1.x,IP:10.0.0.1");
    assert.equal(workerSans({ host: "10.0.0.1", ip: "10.0.0.1" }), "IP:10.0.0.1");
  });

  it("the client certificate is checked for what it's for: a CA, or one not for client use, is refused", () => {
    assert.ok("error" in checkReplacement("client", "", null));
    assert.ok("error" in checkReplacement("coordinatorCa", "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n", null));
  });
});

describe("the Frontier page: keys and what they may use", () => {
  it("a new key: the scope, the status only on every worker unless chosen, 30 days, addresses in one spelling; shown once, here", async () => {
    const a = admin();
    const r = await a.createKey({ name: "partner", note: "their agent", allowedFrom: ["203.0.113.7", " 198.51.100.0/24 ", "", "::ffff:203.0.113.8"] });
    assert.ok(r.ok);
    assert.match(r.key, /^spk_[a-z2-7]{8}_/);
    const row = mem.rows[0];
    assert.deepEqual(row.frontierGrant, FIRST_GRANT);
    assert.deepEqual(row.allowedFrom, ["203.0.113.7", "198.51.100.0/24", "203.0.113.8"]);
    assert.equal(Math.round((row.expiresAt!.getTime() - Date.now()) / 86_400_000), 30);
    assert.equal(row.createdBy, "page:owner@example.com");
    // the page lists it, never its key or its hash
    const o = kept(await a.overview());
    assert.equal(o.keys.length, 1);
    assert.deepEqual(o.keys[0].grant, FIRST_GRANT);
    assert.ok(!JSON.stringify(o).includes(r.key) && !JSON.stringify(o).includes(row.keyHash));
    // chosen workers, sessions and battles, no expiry
    const r2 = await a.createKey({ name: "partner-2", expiresDays: "never", grant: { workers: ["w2", "w1", "w1"], calls: "all" } });
    assert.ok(r2.ok);
    assert.deepEqual(mem.rows[1].frontierGrant, { workers: ["w1", "w2"], calls: "all" });
    assert.equal(mem.rows[1].expiresAt, null);
    for (const bad of [
      { name: "partner-3", allowedFrom: ["not an address"] },
      { name: "partner-3", expiresDays: "0" },
      { name: "partner-3", grant: { workers: "some", calls: "all" } },
      { name: "partner-3", grant: { workers: ["W1"], calls: "all" } },
      { name: "partner-3", grant: { workers: "all", calls: "battles" } },
    ]) {
      assert.equal((await a.createKey(bad)).ok, false, JSON.stringify(bad));
    }
    assert.equal((await a.createKey({ name: "partner" })).ok, false, "a live name");
  });

  it("the scope given (status only) and taken off, access edited, paused, resumed, revoked: only live keys", async () => {
    const a = admin();
    const made = await mem.store.create({ name: "talker", note: null, expiresAt: null, allowedFrom: [], grant: FIRST_GRANT, by: "cli" });
    // a key that talks only, as the CLI makes them
    mem.rows[0].scopes = [];
    mem.rows[0].frontierGrant = null;
    let o = await a.overview();
    assert.deepEqual(o.others, [{ id: made.row.id, name: "talker" }]);
    assert.ok((await a.keyAction(made.row.id, "grant-scope")).ok);
    assert.deepEqual(mem.rows[0].frontierGrant, FIRST_GRANT);
    assert.ok((await a.setKeyAccess(made.row.id, { grant: { workers: ["w1"], calls: "all" }, allowedFrom: ["192.0.2.1"] })).ok);
    assert.deepEqual([mem.rows[0].frontierGrant, mem.rows[0].allowedFrom], [{ workers: ["w1"], calls: "all" }, ["192.0.2.1"]]);
    assert.equal((await a.setKeyAccess(made.row.id, { allowedFrom: ["300.1.1.1"] })).ok, false);
    assert.ok((await a.keyAction(made.row.id, "pause")).ok);
    o = await a.overview();
    assert.equal(o.keys[0].state, "paused");
    assert.ok((await a.keyAction(made.row.id, "resume")).ok);
    assert.ok((await a.keyAction(made.row.id, "remove-scope")).ok);
    assert.equal((await a.overview()).keys.length, 0);
    assert.ok((await a.keyAction(made.row.id, "revoke")).ok);
    assert.deepEqual(await a.keyAction(made.row.id, "pause"), { ok: false, error: "That key isn't live any more (revoked meanwhile?)." });
    assert.equal((await a.keyAction(made.row.id, "delete" as never)).ok, false);
    assert.equal((await a.keyAction(-1, "pause")).ok, false);
  });

  it("grants: none stored is everything (as before 0045), one of another shape is nothing; workers and calls", () => {
    assert.deepEqual(parseGrant(null), { workers: "all", calls: "all" });
    assert.deepEqual(parseGrant({ workers: "all", calls: "nope" }), { workers: [], calls: "status" });
    const g = parseGrant({ workers: ["t2"], calls: "status" });
    assert.ok(grantAllowsWorker(g, "t2") && !grantAllowsWorker(g, "t1"));
    assert.ok(grantAllowsCall(g, "status") && !grantAllowsCall(g, "session") && !grantAllowsCall(g, "battle"));
    assert.ok("error" in grantInput({ workers: "all" }));
    assert.deepEqual(allowedList(["10.0.0.1", "10.0.0.1/32", ""]), ["10.0.0.1"]);
    assert.ok("error" in allowedList(Array.from({ length: 33 }, (_, i) => `10.0.0.${i}`)));
    assert.ok(addressAllowed("10.0.0.1", allowedList(["10.0.0.0/8"]) as string[]));
  });

  it("the activity is listed from the store; before migration 0045 the page says not ready and lists none", async () => {
    let o = kept(await admin().overview());
    assert.equal(o.events.length, 1);
    assert.deepEqual([o.events[0].key, o.events[0].server, o.events[0].op], ["k", "w1", "open session"]);
    mem.store.state = async () => ({ allowed: true, grants: false, events: false });
    o = await admin().overview();
    assert.deepEqual([o.db.grants, o.db.events, o.events.length], [false, false, 0]);
  });
});

describe("the Frontier page: nobody but an admin, and no private key ever", () => {
  it("without an admin session every read and change throws before touching the folder or the database", async () => {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "inventory.json"), JSON.stringify({ servers: {}, bridge: { enabled: false, battleMinutes: 65 } }));
    const files = async () => (await fs.readdir(dir)).sort().join(",");
    const before_ = await files();
    const denied = admin(async () => {
      throw new Error("unauthorized");
    });
    const calls: [string, () => Promise<unknown>][] = [
      ["overview", () => denied.overview()],
      ["addWorker", () => denied.addWorker({ name: "w1", address: "10.0.0.1" })],
      ["updateWorker", () => denied.updateWorker("w1", { name: "w1", address: "10.0.0.2" })],
      ["setWorkerEnabled", () => denied.setWorkerEnabled("w1", false)],
      ["removeWorker", () => denied.removeWorker("w1")],
      ["checkWorkers", () => denied.checkWorkers(null)],
      ["setBridge", () => denied.setBridge({ enabled: true })],
      ["replaceCert", () => denied.replaceCert("client", "x", "y")],
      ["generateCerts", () => denied.generateCerts(null)],
      ["signWorker", () => denied.signWorker("w1", "x")],
      ["createKey", () => denied.createKey({ name: "x1" })],
      ["keyAction", () => denied.keyAction(1, "revoke")],
      ["setKeyAccess", () => denied.setKeyAccess(1, { allowedFrom: [] })],
    ];
    // (every method the page has is in this list)
    assert.deepEqual(calls.map(([n]) => n).sort(), Object.keys(denied).sort());
    for (const [name, call] of calls) await assert.rejects(call(), /unauthorized/, name);
    assert.equal(await files(), before_);
    assert.deepEqual(mem.calls, []);
  });

  it("no private key in anything the page was given in these tests: the overview, every answer, every error", async () => {
    // a full run once more, then everything kept along the way
    const a = admin();
    await a.generateCerts(null);
    await a.addWorker({ name: "w1", address: "10.0.0.1" });
    kept(await a.overview());
    kept(await a.checkWorkers(null));
    kept(await a.replaceCert("client", readFileSync(path.join(dir, "bridge-client.key"), "utf8"), readFileSync(path.join(dir, "bridge-client.key"), "utf8")));
    const lines = await keyLines();
    assert.ok(lines.length >= 3);
    assert.ok(seen.length >= 12, `${seen.length} answers looked at`);
    for (const s of seen) {
      assert.ok(!/PRIVATE KEY/.test(s), s.slice(0, 200));
      for (const l of lines) assert.ok(!s.includes(l));
    }
    for (const l of logs) assert.ok(!/PRIVATE KEY|BEGIN/.test(l), l);
  });

  it("what makes the bridge not work is said in words", () => {
    const missing = [{ kind: "workersCa" }, { kind: "coordinatorCa" }, { kind: "client" }].map((c) => ({ ...c, present: false, summary: null, keyPresent: false, keyMatches: null })) as never;
    assert.deepEqual(bridgeProblems(emptyConfig("/x"), missing), [
      "No worker is enabled.",
      "The bridge has no certificate (Certificates).",
      "The workers' CA is missing: the bridge can't check the workers (Certificates).",
    ]);
    assert.equal(checkFailure(Object.assign(new Error(), { code: "ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED" }), { host: "h", port: 1 }).kind, "our-certificate");
    assert.equal(checkFailure(Object.assign(new Error(), { code: "FRONTIER_TIMEOUT" }), { host: "h", port: 1 }).kind, "timeout");
    assert.equal(checkFailure(Object.assign(new Error(), { code: "CERT_HAS_EXPIRED" }), { host: "h", port: 1 }).kind, "certificate");
  });
});
