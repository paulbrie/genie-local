// The voice call in the admin, the box's side (AGENTS.md "The voice call in the admin", docs/voice-call.md): whether
// the owner's voice calls are on, their caps, the calls made, the ElevenLabs key and the agent. Straight on the admin's
// database (src/lib/voice/store.ts); the commands are src/lib/voice/cli.ts:
//
//   npm --prefix /opt/project/admin run -s voice -- status [--local]   on or off, the provider, the key and agent, the
//                                    caps, the minutes used here and (unless --local) ElevenLabs' own count
//   … on | off                       the owner's switch (VOICE_CALL=on in the admin's environment is needed too)
//   … cap --day <minutes> [--month <minutes>]   the caps (30 a day and 700 a month by default)
//   … calls [--limit 20]             the last calls: when, how long, tool calls, writes, how they ended (never a word)
//   … key set                        the ElevenLabs API key, typed at a hidden prompt or piped on stdin, never an
//                                    argument; kept encrypted with APP_ENC_KEY; never shown again, nor any part of it
//   … key status | key clear
//   … agent plan                     what agent apply would change at ElevenLabs (voice/agent.ts), writing nothing
//   … agent apply                    makes or updates the agent and its client tools; keeps the agent's id here
//   … agent show                     the agent's configuration as it would be sent (nothing sent)
//     (agent: --origin https://<public host> when APP_PUBLIC_HOSTS isn't in this shell nor the admin's unit;
//      --llm <model>, --voice <voice id>)
//
// The projects closed to voice: npm run mcp -- closed (they are the Claude connector's too). The database is
// VOICE_DATABASE_URL, else MCP_DATABASE_URL, else DATABASE_URL in this folder's .env.local; APP_ENC_KEY is this
// shell's, else .env.local's (each read for that alone, never shown).

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "../src/db/schema";
import { encKeyOf } from "../src/lib/crypto-core";
import { publicOrigin } from "../src/lib/mcp/core";
import { getOwner, type Db } from "../src/lib/mcp/store";
import { callToolConfigs } from "../src/lib/voice/agent-tools";
import { runCli, UsageError, type CliDeps } from "../src/lib/voice/cli";
import { clearKey, getKeyEnc, getSettings, listCalls, setAgentId, setCaps, setEnabled, setKey, usage, VoiceError } from "../src/lib/voice/store";
import { agentBody } from "../voice/agent";

const envFile = path.join(import.meta.dirname, "..", ".env.local");

/** One value of the admin's .env.local (read for it alone). */
function fromEnvFile(name: string): string | undefined {
  try {
    return parseEnv(readFileSync(envFile, "utf8"))[name];
  } catch {
    return undefined;
  }
}

function databaseUrl(): string {
  const url = process.env.VOICE_DATABASE_URL || process.env.MCP_DATABASE_URL || fromEnvFile("DATABASE_URL");
  if (!url) throw new VoiceError(`No DATABASE_URL in ${envFile} (or VOICE_DATABASE_URL)`);
  return url;
}

/** APP_PUBLIC_HOSTS as the admin's unit sets it (install.sh bakes it there), when this shell has none. */
function unitPublicHosts(): string | undefined {
  try {
    const env = execFileSync("systemctl", ["show", "-p", "Environment", "--value", process.env.VOICE_ADMIN_UNIT || "admin.service"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
    const m = /(?:^|\s)"?APP_PUBLIC_HOSTS=([^\s"]*)/.exec(env);
    return m?.[1] || undefined;
  } catch {
    return undefined;
  }
}

/** The key typed at a hidden prompt (nothing echoed), or piped in. */
async function readSecret(): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  }
  process.stderr.write("ElevenLabs API key (nothing is shown as you paste it), then Enter: ");
  return new Promise((resolve, reject) => {
    let s = "";
    const done = () => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") return done(), resolve(s);
        if (ch === "\u0003") return done(), reject(new UsageError("Cancelled: nothing was kept."));
        if (ch === "\u007f" || ch === "\b") s = s.slice(0, -1);
        else if (ch >= " ") s += ch;
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
    stdin.resume();
  });
}

const env = process.env;
const pool = new Pool({ connectionString: databaseUrl(), max: 2 });
const db: Db = drizzle(pool, { schema });
const deps: CliDeps = {
  store: {
    settings: () => getSettings(db),
    owner: () => getOwner(db),
    setEnabled: (on, by) => setEnabled(db, on, by),
    setCaps: (caps, by) => setCaps(db, caps, by),
    usage: (owner) => usage(db, owner),
    listCalls: (limit) => listCalls(db, limit),
    keyEnc: () => getKeyEnc(db),
    setKey: (enc, note, by) => setKey(db, enc, note, by),
    clearKey: (by) => clearKey(db, by),
    setAgentId: (id, by) => setAgentId(db, id, by),
  },
  out: (line) => console.log(line),
  env,
  readSecret,
  encKey: () => encKeyOf(env.APP_ENC_KEY || fromEnvFile("APP_ENC_KEY")),
  origin: (flag) =>
    flag !== undefined
      ? publicOrigin({ MCP_PUBLIC_ORIGIN: flag }, null)
      : publicOrigin({ MCP_PUBLIC_ORIGIN: env.MCP_PUBLIC_ORIGIN, APP_PUBLIC_HOSTS: (env.APP_PUBLIC_HOSTS || env.MCP_PUBLIC_ORIGIN) ? env.APP_PUBLIC_HOSTS : unitPublicHosts() }, null),
  agent: (o) => {
    const tools = callToolConfigs();
    const name = agentBody({ ...o, toolIds: [] }).name;
    return { desired: (toolIds) => agentBody({ ...o, toolIds }), tools, name };
  },
  by: `${os.userInfo().username} (npm run voice)`,
};

try {
  await runCli(deps, process.argv.slice(2));
} catch (e) {
  if (e instanceof UsageError) {
    console.error(e.message);
    process.exitCode = 2;
  } else {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
} finally {
  await pool.end();
}
