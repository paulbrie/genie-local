import { strict as assert } from "node:assert";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { ensureClaudeMemory, ensureMcpApproval } from "./claude-memory";
import { MEMORY_ENV, withLocalGenie, withMcpApproval, withMemoryEnv } from "./claude-memory-core";

describe("withMemoryEnv", () => {
  it("adds the memory base to the settings, keeping what's there", () => {
    const r = withMemoryEnv(JSON.stringify({ model: "opus", env: { FOO: "1" } }), "/h/claude-memory");
    assert.ok(!("error" in r));
    assert.equal(r.changed, true);
    assert.deepEqual(JSON.parse(r.text), { model: "opus", env: { FOO: "1", [MEMORY_ENV]: "/h/claude-memory" } });
    assert.ok(r.text.endsWith("\n"));
  });
  it("writes settings of their own where there are none", () => {
    for (const none of [null, "", "  \n"]) {
      const r = withMemoryEnv(none, "/b");
      assert.ok(!("error" in r));
      assert.deepEqual(JSON.parse(r.text), { env: { [MEMORY_ENV]: "/b" } });
    }
  });
  it("keeps a base someone set, and says so", () => {
    const text = JSON.stringify({ env: { [MEMORY_ENV]: "/elsewhere" } });
    assert.deepEqual(withMemoryEnv(text, "/b"), { text, changed: false, base: "/elsewhere" });
  });
  it("leaves a file it can't read as settings alone", () => {
    assert.ok("error" in withMemoryEnv("{ not json", "/b"));
    assert.ok("error" in withMemoryEnv("[]", "/b"));
    assert.ok("error" in withMemoryEnv(JSON.stringify({ env: ["x"] }), "/b"));
  });
});

describe("withMcpApproval", () => {
  it("approves the names not yet approved, keeping the list and the rest", () => {
    const r = withMcpApproval(JSON.stringify({ model: "opus", enabledMcpjsonServers: ["x"] }), ["local-genie", "x", "genie-tracker", "local-genie"]);
    assert.ok(!("error" in r));
    assert.deepEqual(r.added, ["local-genie", "genie-tracker"]);
    assert.deepEqual(JSON.parse(r.text), { model: "opus", enabledMcpjsonServers: ["x", "local-genie", "genie-tracker"] });
    assert.ok(r.text.endsWith("\n"));
  });
  it("writes settings of their own where there are none", () => {
    const r = withMcpApproval(null, ["local-genie"]);
    assert.ok(!("error" in r));
    assert.deepEqual(JSON.parse(r.text), { enabledMcpjsonServers: ["local-genie"] });
  });
  it("leaves one refused by name refused, and has nothing to do when all are approved already or every project server is", () => {
    const text = JSON.stringify({ enabledMcpjsonServers: ["local-genie"], disabledMcpjsonServers: ["boards"] });
    assert.deepEqual(withMcpApproval(text, ["local-genie", "boards"]), { text, changed: false, added: [] });
    const all = JSON.stringify({ enableAllProjectMcpServers: true });
    assert.deepEqual(withMcpApproval(all, ["local-genie"]), { text: all, changed: false, added: [] });
  });
  it("leaves a file it can't read as settings alone", () => {
    assert.ok("error" in withMcpApproval("{ not json", ["a"]));
    assert.ok("error" in withMcpApproval(JSON.stringify({ enabledMcpjsonServers: "local-genie" }), ["a"]));
    assert.ok("error" in withMcpApproval(JSON.stringify({ disabledMcpjsonServers: [1] }), ["a"]));
  });
});

describe("withLocalGenie", () => {
  it("adds local-genie to a file the manager wrote, keeping its servers", () => {
    const r = withLocalGenie(JSON.stringify({ mcpServers: { "genie-mail": { type: "http", url: "u" } } }), "/opt/project/tools/local-genie-mcp/server.mjs");
    assert.ok(!("error" in r));
    assert.equal(r.changed, true);
    assert.deepEqual(JSON.parse(r.text), { mcpServers: { "genie-mail": { type: "http", url: "u" }, "local-genie": { command: "node", args: ["/opt/project/tools/local-genie-mcp/server.mjs"] } } });
  });
  it("writes a file of its own where there is none, keeps one registered as it is, and leaves what it can't read", () => {
    const r = withLocalGenie(null, "/s.mjs");
    assert.ok(!("error" in r));
    assert.deepEqual(JSON.parse(r.text), { mcpServers: { "local-genie": { command: "node", args: ["/s.mjs"] } } });
    const text = JSON.stringify({ mcpServers: { "local-genie": { command: "node", args: ["/elsewhere.mjs"] } } });
    assert.deepEqual(withLocalGenie(text, "/s.mjs"), { text, changed: false });
    assert.ok("error" in withLocalGenie("nope", "/s.mjs"));
    assert.ok("error" in withLocalGenie(JSON.stringify({ mcpServers: [] }), "/s.mjs"));
  });
});

describe("ensureMcpApproval", () => {
  let home: string;
  before(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "claude-mcp-test-"));
    await fs.mkdir(path.join(home, ".claude"), { recursive: true });
    await fs.mkdir(path.join(home, "repo"), { recursive: true });
    await fs.writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ disabledMcpjsonServers: ["boards"] }), { mode: 0o600 });
    await fs.writeFile(path.join(home, "repo", ".mcp.json"), JSON.stringify({ mcpServers: { "genie-tracker": { type: "http" }, boards: { command: "node" } } }), { mode: 0o600 });
  });
  after(() => fs.rm(home, { recursive: true, force: true }));

  it("registers local-genie and approves the repo's servers by name once, keeping both files' modes", async () => {
    const repo = path.join(home, "repo");
    assert.deepEqual(await ensureMcpApproval(home, repo), { registered: true, added: ["genie-tracker", "local-genie"] });
    const mcp = path.join(repo, ".mcp.json");
    assert.deepEqual(JSON.parse(await fs.readFile(mcp, "utf8")).mcpServers["local-genie"], { command: "node", args: [path.join(repo, "tools", "local-genie-mcp", "server.mjs")] });
    assert.equal((await fs.stat(mcp)).mode & 0o777, 0o600);
    const settings = path.join(home, ".claude", "settings.json");
    assert.deepEqual(JSON.parse(await fs.readFile(settings, "utf8")), { disabledMcpjsonServers: ["boards"], enabledMcpjsonServers: ["genie-tracker", "local-genie"] });
    assert.equal((await fs.stat(settings)).mode & 0o777, 0o600);
    assert.deepEqual(await ensureMcpApproval(home, repo), { registered: false, added: [] });
  });
  it("writes the repo's .mcp.json itself, 0600, where there is none", async () => {
    const repo = path.join(home, "bare");
    await fs.mkdir(repo);
    assert.deepEqual(await ensureMcpApproval(home, repo), { registered: true, added: [] });
    assert.equal((await fs.stat(path.join(repo, ".mcp.json"))).mode & 0o777, 0o600);
  });
});

describe("ensureClaudeMemory", () => {
  let home: string;
  before(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "claude-memory-test-"));
    const mem = (p: string) => path.join(home, ".claude", "projects", p, "memory");
    await fs.mkdir(mem("-opt-project"), { recursive: true });
    await fs.writeFile(path.join(mem("-opt-project"), "MEMORY.md"), "- [a](a.md) — one\n");
    await fs.writeFile(path.join(mem("-opt-project"), "a.md"), "a fact\n");
    await fs.mkdir(mem("-opt-project-projects-shop"), { recursive: true });
    await fs.mkdir(path.join(home, ".claude", "projects", "-tmp"), { recursive: true });
    await fs.writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({ theme: "dark" }, null, 2), { mode: 0o600 });
  });
  after(() => fs.rm(home, { recursive: true, force: true }));

  it("points the sessions at the new base, copies each project's memory over once, and keeps the settings' mode", async () => {
    const base = path.join(home, "claude-memory");
    const r = await ensureClaudeMemory(home, base);
    assert.deepEqual(r, { base, set: true, copied: ["-opt-project"] });
    const settings = path.join(home, ".claude", "settings.json");
    assert.deepEqual(JSON.parse(await fs.readFile(settings, "utf8")), { theme: "dark", env: { [MEMORY_ENV]: base } });
    assert.equal((await fs.stat(settings)).mode & 0o777, 0o600);
    assert.equal((await fs.stat(base)).mode & 0o777, 0o700);
    assert.equal(await fs.readFile(path.join(base, "projects", "-opt-project", "memory", "a.md"), "utf8"), "a fact\n");
    // the old ones stay where they were
    assert.ok(await fs.stat(path.join(home, ".claude", "projects", "-opt-project", "memory", "a.md")));

    // again (the next start): nothing to do, and a memory written in the new place since isn't overwritten
    await fs.writeFile(path.join(base, "projects", "-opt-project", "memory", "a.md"), "newer\n");
    assert.deepEqual(await ensureClaudeMemory(home, base), { base, set: false, copied: [] });
    assert.equal(await fs.readFile(path.join(base, "projects", "-opt-project", "memory", "a.md"), "utf8"), "newer\n");
  });
});
