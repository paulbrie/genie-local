// The trims' own rules (#971): a dry run's confirmation (that trim, that person, once, 10 minutes), the helper's state
// when it isn't installed (the page shows the root command), the install command itself, and the record.
import assert from "node:assert/strict";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { appendHistory, helperStatus, installCommand, issueConfirm, readHistory, REMOVE_COMMAND, takeConfirm, type TrimRecord } from "./logs-trim";
import { HELPER_PATH, type TrimRequest } from "./server-logs-core";

const saved = { ...process.env };
const env = process.env as Record<string, string | undefined>;
let base: string;
before(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "logs-trim-test-")));
});
after(async () => {
  for (const k of ["LOGS_TRIM_TEST_ROOT", "LOGS_TRIM_HISTORY", "NODE_ENV"]) if (saved[k] === undefined) delete env[k]; else env[k] = saved[k];
  await fs.rm(base, { recursive: true, force: true });
});

const ask: TrimRequest = { action: "delete-rotated", paths: ["syslog.2.gz"] };

describe("a dry run's confirmation", () => {
  it("is for that trim, that person, once", () => {
    const id = issueConfirm(ask, "admin");
    assert.equal(takeConfirm(id, ask, "admin"), true);
    assert.equal(takeConfirm(id, ask, "admin"), false, "used up");
    const a = issueConfirm(ask, "admin");
    assert.equal(takeConfirm(a, ask, "user:someone@example.com"), false, "another person");
    assert.equal(takeConfirm(a, ask, "admin"), false, "and spent by that try");
    const b = issueConfirm(ask, "admin");
    assert.equal(takeConfirm(b, { action: "delete-rotated", paths: ["syslog.3.gz"] }, "admin"), false, "another trim");
    assert.equal(takeConfirm(undefined, ask, "admin"), false);
    assert.equal(takeConfirm(42, ask, "admin"), false);
  });
  it("lasts 10 minutes", () => {
    const now = Date.now();
    const id = issueConfirm(ask, "admin", now);
    assert.equal(takeConfirm(id, ask, "admin", now + 10 * 60_000 + 1), false);
    const id2 = issueConfirm(ask, "admin", now);
    assert.equal(takeConfirm(id2, ask, "admin", now + 9 * 60_000), true);
  });
});

describe("the helper's state", () => {
  it("not installed: unavailable, with the root command that installs it and the one that takes it back", { skip: existsSync(HELPER_PATH) && "installed on this box" }, async () => {
    delete process.env.LOGS_TRIM_TEST_ROOT;
    const s = await helperStatus(true);
    assert.equal(s.state, "missing");
    assert.equal(s.root, "/var/log");
    assert.match(s.why ?? "", /isn't installed/);
    assert.equal(s.install, installCommand());
    assert.equal(s.remove, `sudo rm -f ${HELPER_PATH}`);
    assert.equal(REMOVE_COMMAND, "sudo rm -f /usr/local/bin/ft-logs-trim");
  });
  it("a test root is never honoured in production", async () => {
    process.env.LOGS_TRIM_TEST_ROOT = base;
    env.NODE_ENV = "production";
    const s = await helperStatus(true);
    assert.notEqual(s.state, "test");
    assert.equal(s.root, "/var/log");
    env.NODE_ENV = saved.NODE_ENV;
    if (saved.NODE_ENV === undefined) delete env.NODE_ENV;
    const t = await helperStatus(true);
    assert.equal(t.state, "test");
    assert.equal(t.root, base);
    delete process.env.LOGS_TRIM_TEST_ROOT;
  });
  it("the install command: the sudoers file checked by visudo before anything is installed", () => {
    assert.equal(
      installCommand("/opt/project/admin/ops"),
      "sudo sh -c 'visudo -cf /opt/project/admin/ops/admin-supervisor.sudoers && install -o root -g root -m 0755 /opt/project/admin/ops/ft-logs-trim /usr/local/bin/ft-logs-trim && install -o root -g root -m 0440 /opt/project/admin/ops/admin-supervisor.sudoers /etc/sudoers.d/admin-supervisor'",
    );
    assert.match(installCommand("/a dir/with 'quotes'"), /\/opt\/project\/admin\/ops\//, "a folder it can't quote safely: the checkout's");
  });
});

describe("the record", () => {
  it("one JSON line a run, read back newest first, a torn line skipped", async () => {
    process.env.LOGS_TRIM_HISTORY = path.join(base, "state", "history.jsonl");
    assert.deepEqual(await readHistory(), []);
    const rec = (i: number): TrimRecord => ({ at: new Date(Date.UTC(2026, 11, 30, 12, i)).toISOString(), by: "admin", action: "truncate", args: { path: "syslog" }, ok: true, freed: i, files: 1, kept: 0, error: null, test: true });
    for (let i = 0; i < 3; i++) await appendHistory(rec(i));
    await fs.appendFile(process.env.LOGS_TRIM_HISTORY, '{"at": "torn\n');
    await appendHistory(rec(3));
    const h = await readHistory();
    assert.deepEqual(h.map((r) => r.freed), [3, 2, 1, 0]);
    assert.equal((await fs.stat(process.env.LOGS_TRIM_HISTORY)).mode & 0o777, 0o600);
    assert.deepEqual((await readHistory(2)).map((r) => r.freed), [3, 2]);
  });
});
