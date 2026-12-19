import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";

import { agentBody } from "../../../voice/agent";
import { decryptWith } from "../crypto-core";
import { DEFAULT_CLOSED_PROJECTS } from "../mcp/threads-core";
import { callToolConfigs } from "./agent-tools";
import { runCli, UsageError, type CliDeps, type CliStore } from "./cli";
import type { CallRow, VoiceSettings } from "./core";
import { fakeElevenLabs, type FakeElevenLabs } from "./elevenlabs-fake";
import { VoiceError } from "./store";

// `npm run voice -- …` on a store in memory and a fake of ElevenLabs' API: the key read (never an argument), kept
// encrypted, never printed, not even a part of it, nor in an error; the agent's commands refused without it; plan
// writing nothing; status with their count, --local asking nothing.

const KEY = "sk_live_" + "9f3a7c1e5b2d4f6a8c0e1b3d5f7a9c2e4b6d8f0a";
const ENC = randomBytes(32);
const OWNER = "paul@example.com";

class MemoryStore implements CliStore {
  row: VoiceSettings & { enc: string | null } = { enabled: false, closedProjects: [...DEFAULT_CLOSED_PROJECTS], dailyCapMinutes: 30, monthlyCapMinutes: 700, keySet: false, keyHint: null, agentId: null, enc: null };
  calls: CallRow[] = [];
  async settings(): Promise<VoiceSettings> {
    const { enc, ...s } = this.row;
    return { ...s, keySet: enc !== null, closedProjects: [...s.closedProjects] };
  }
  owner = async () => OWNER;
  setEnabled = async (on: boolean) => void (this.row.enabled = on);
  setCaps = async (c: { daily?: number; monthly?: number }) => void Object.assign(this.row, { dailyCapMinutes: c.daily ?? this.row.dailyCapMinutes, monthlyCapMinutes: c.monthly ?? this.row.monthlyCapMinutes });
  usage = async () => ({ daySeconds: 125, monthSeconds: 3600 });
  listCalls = async () => [...this.calls];
  keyEnc = async () => this.row.enc;
  setKey = async (enc: string, note: string) => void Object.assign(this.row, { enc, keyHint: note });
  clearKey = async () => {
    const had = this.row.enc !== null;
    Object.assign(this.row, { enc: null, keyHint: null });
    return had;
  };
  setAgentId = async (id: string | null) => void (this.row.agentId = id);
}

function cli(o: { fake?: FakeElevenLabs; secret?: string; env?: Record<string, string> } = {}) {
  const store = new MemoryStore();
  const lines: string[] = [];
  let secretReads = 0;
  const deps: CliDeps = {
    store,
    out: (l) => lines.push(l),
    env: { ...(o.fake ? { ELEVENLABS_API_BASE: o.fake.base } : {}), ...o.env },
    readSecret: async () => {
      secretReads++;
      return o.secret ?? `${KEY}\n`;
    },
    encKey: () => ENC,
    origin: (flag) => (flag ?? "https://box.example.com").replace(/\/$/, ""),
    agent: (a) => ({ desired: (toolIds) => agentBody({ ...a, toolIds }), tools: callToolConfigs(), name: agentBody({ ...a, toolIds: [] }).name }),
    now: () => new Date("2026-12-19T18:02:30Z"),
    by: "genie (npm run voice)",
  };
  const run = async (...argv: string[]) => {
    const from = lines.length;
    await runCli(deps, argv);
    return lines.slice(from).join("\n");
  };
  return { store, lines, run, reads: () => secretReads, deps };
}

/** No line, error or stored note holds the key, nor its first or last characters. */
function assertNoKey(text: string) {
  assert.ok(!text.includes(KEY), "the key");
  assert.ok(!text.includes(KEY.slice(-4)) && !text.includes(KEY.slice(-6)), "its last characters");
  assert.ok(!text.includes(KEY.slice(8, 16)), "a part of it");
}

describe("the key", () => {
  it("set: read from the prompt or stdin (never an argument), encrypted with APP_ENC_KEY, said kept, never printed", async () => {
    const c = cli();
    const out = await c.run("key", "set");
    assert.equal(c.reads(), 1);
    assert.match(out, /Kept the ElevenLabs key, encrypted with APP_ENC_KEY \(set 2026-12-19 18:02Z by genie \(npm run voice\)\)\. Nothing was sent to ElevenLabs\./);
    assert.match(out, /Next: npm run -s voice -- agent plan/);
    assert.ok(c.store.row.enc!.startsWith("v1:"));
    assert.equal(decryptWith(ENC, c.store.row.enc!), KEY, "the newline gone, the key whole");
    assertNoKey(out);
    assertNoKey(c.store.row.keyHint!);
    assertNoKey(c.store.row.enc!);
    const status = await c.run("key", "status");
    assert.match(status, /is kept, encrypted \(set 2026-12-19 18:02Z by genie \(npm run voice\)\)\. No part of it is shown\./);
    assertNoKey(status);
  });

  it("an argument after set is refused (a key on the command line would stay in the shell's history)", async () => {
    const c = cli();
    await assert.rejects(c.run("key", "set", KEY), UsageError);
    assert.equal(c.reads(), 0);
    assert.equal(c.store.row.enc, null);
  });

  it("not a key: refused in words that don't quote it, nothing kept", async () => {
    for (const secret of ["", "sk_live_with a space inside_0123456789", "short", `${KEY}!`]) {
      const c = cli({ secret });
      await assert.rejects(c.run("key", "set"), (e: unknown) => e instanceof VoiceError && !(secret.length > 4 && e.message.includes(secret)));
      assert.equal(c.store.row.enc, null);
    }
  });

  it("a terminal's paste marks are taken off", async () => {
    const c = cli({ secret: `\u001b[200~${KEY}\u001b[201~\r\n` });
    await c.run("key", "set");
    assert.equal(decryptWith(ENC, c.store.row.enc!), KEY);
  });

  it("clear: forgotten, the agent's id kept and said", async () => {
    const c = cli();
    await c.run("key", "set");
    c.store.row.agentId = "agent_1";
    assert.match(await c.run("key", "clear"), /Forgot the ElevenLabs key.*The agent agent_1 stays at ElevenLabs/);
    assert.equal(c.store.row.enc, null);
    assert.match(await c.run("key", "clear"), /No ElevenLabs key was kept\./);
    assert.match(await c.run("key", "status"), /No ElevenLabs key is kept/);
  });
});

describe("the agent's commands", () => {
  it("plan and apply refuse without a key, asking ElevenLabs nothing; show needs none", async () => {
    const fake = await fakeElevenLabs({ key: KEY });
    try {
      const c = cli({ fake });
      for (const sub of ["plan", "apply"]) await assert.rejects(c.run("agent", sub), /No ElevenLabs key is kept on this server: npm run -s voice -- key set first\. Nothing was sent\./);
      assert.equal(fake.requests.length, 0);
      const show = await c.run("agent", "show");
      assert.match(show, /"llm": "claude-haiku-5-5"/);
      assert.match(show, /"name": "Spiridush voice · box\.example\.com"/);
      assert.match(show, /"enable_auth": true,\s*"allowlist": \[\]/);
      assert.equal(fake.requests.length, 0);
    } finally {
      await fake.close();
    }
  });

  it("plan prints the changes and writes nothing; apply makes the agent and keeps its id; status then counts their minutes", async () => {
    const fake = await fakeElevenLabs({ key: KEY });
    try {
      const c = cli({ fake });
      await c.run("key", "set");
      const plan = await c.run("agent", "plan");
      assert.match(plan, /No agent yet: apply makes "Spiridush voice · box\.example\.com"/);
      assert.equal(fake.writes().length, 0);
      const apply = await c.run("agent", "apply", "--origin", "https://other.example.org");
      assert.match(apply, /Made the agent agent_fake\d+ and kept its id here\./);
      assert.match(apply, /\("Spiridush voice · other\.example\.org"\), private: only a token this server mints/);
      assert.ok(c.store.row.agentId?.startsWith("agent_fake"));
      const made = fake.agents.get(c.store.row.agentId!) as { name: string; platform_settings: { auth: { enable_auth: boolean; allowlist: unknown[] } } };
      assert.deepEqual([made.name, made.platform_settings.auth.enable_auth, made.platform_settings.auth.allowlist], ["Spiridush voice · other.example.org", true, []]);
      const now = Date.parse("2026-12-19T18:02:30Z") / 1000;
      fake.conversations.push({ start_time_unix_secs: now - 100, call_duration_secs: 130, cost: 1200, cost_fiat: 0.25 }, { start_time_unix_secs: now - 3 * 86400, call_duration_secs: 600 });
      const status = await c.run("status");
      assert.match(status, /Provider: The ElevenLabs key|Provider: ready \(ElevenLabs over WebRTC\)/);
      assert.match(status, /ElevenLabs agent: agent_fake/);
      assert.match(status, /Used here: 2 min 05 s of 30 min in 24 hours, 60 min 00 s of 700 min in 30 days\./);
      assert.match(status, /ElevenLabs' own count for the agent: 1 call\(s\), 2 min 10 s in 24 hours; 2 call\(s\), 12 min 10 s in 30 days; 1200 credits, about \$0\.25\./);
      const asked = fake.requests.length;
      const local = await c.run("status", "--local");
      assert.equal(fake.requests.length, asked, "--local asks ElevenLabs nothing");
      assert.doesNotMatch(local, /own count/);
      assertNoKey(c.lines.join("\n"));
    } finally {
      await fake.close();
    }
  });

  it("their refusals in words, the key in none of them", async () => {
    const fake = await fakeElevenLabs({ key: "sk_another_key_0123456789abcdef01234" });
    try {
      const c = cli({ fake });
      await c.run("key", "set");
      c.store.row.agentId = "agent_1";
      await assert.rejects(c.run("agent", "plan"), (e: unknown) => e instanceof VoiceError && /refused the key \(401\)/.test(e.message) && !e.message.includes(KEY));
      // (from nothing, plan reads nothing; apply's first write meets the same refusal, nothing made)
      c.store.row.agentId = null;
      await assert.rejects(c.run("agent", "apply"), (e: unknown) => e instanceof VoiceError && /refused the key \(401\) while making the tool list_projects/.test(e.message));
      assert.equal(fake.tools.size + fake.agents.size, 0);
      c.store.row.agentId = "agent_1";
      const status = await c.run("status");
      assert.match(status, /ElevenLabs' own count couldn't be read: ElevenLabs refused the key \(401\)/);
      assertNoKey(c.lines.join("\n"));
    } finally {
      await fake.close();
    }
  });

  it("a model or voice id that isn't one is refused before anything is sent", async () => {
    const fake = await fakeElevenLabs({ key: KEY });
    try {
      const c = cli({ fake });
      await c.run("key", "set");
      await assert.rejects(c.run("agent", "plan", "--llm", "gpt 4; rm -rf /"), /isn't a model id/);
      await assert.rejects(c.run("agent", "plan", "--voice", "../../x"), /isn't an ElevenLabs voice id/);
      assert.equal(fake.requests.length, 0);
    } finally {
      await fake.close();
    }
  });
});

describe("the rest", () => {
  it("on, off, caps and status as before", async () => {
    const c = cli();
    assert.match(await c.run("on"), /Voice calls are on/);
    assert.equal(c.store.row.enabled, true);
    assert.match(await c.run("cap", "--day", "20"), /Caps: 20 min in 24 hours, 700 min in 30 days\./);
    const st = await c.run("status");
    assert.match(st, /Voice calls: on/);
    assert.match(st, /ElevenLabs key: not set \(npm run -s voice -- key set\)\./);
    assert.match(st, /Provider: Voice calls aren't set up on this server yet/);
    await assert.rejects(c.run("dance"), UsageError);
  });
});
