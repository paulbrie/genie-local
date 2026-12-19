// The voice call in the admin, the box's side (AGENTS.md "The voice call in the admin", docs/voice-call.md): whether
// the owner's voice calls are on, their caps, the calls made. Straight on the admin's database (src/lib/voice/store.ts):
//
//   npm --prefix /opt/project/admin run -s voice -- status          on or off, the provider, the caps, the minutes used
//   … on | off                       the owner's switch (VOICE_CALL=on in the admin's environment is needed too)
//   … cap --day <minutes> [--month <minutes>]   the caps (30 a day and 700 a month by default)
//   … calls [--limit 20]             the last calls: when, how long, tool calls, writes, how they ended (never a word)
//
// The projects closed to voice: npm run mcp -- closed (they are the Claude connector's too). The ElevenLabs key and the
// agent come with part 2 (key set, provision). The database is VOICE_DATABASE_URL, else MCP_DATABASE_URL, else
// DATABASE_URL in this folder's .env.local (read for that alone, never shown).

import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs, parseEnv } from "node:util";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "../src/db/schema";
import { getOwner, type Db } from "../src/lib/mcp/store";
import { voiceCallOn } from "../src/lib/voice/core";
import { pickProvider } from "../src/lib/voice/provider";
import { getSettings, listCalls, setCaps, setEnabled, usage, VoiceError } from "../src/lib/voice/store";

const USAGE = `usage: voice status | on | off | cap --day <minutes> [--month <minutes>] | calls [--limit 20]`;

class Usage extends Error {}

function databaseUrl(): string {
  const env = process.env.VOICE_DATABASE_URL || process.env.MCP_DATABASE_URL;
  if (env) return env;
  const file = path.join(import.meta.dirname, "..", ".env.local");
  let url: string | undefined;
  try {
    url = parseEnv(readFileSync(file, "utf8")).DATABASE_URL;
  } catch {
    /* said below */
  }
  if (!url) throw new VoiceError(`No DATABASE_URL in ${file} (or VOICE_DATABASE_URL)`);
  return url;
}

const at = (d: Date | null) => (d ? `${d.toISOString().slice(0, 16).replace("T", " ")}Z` : "-");
const by = () => `${os.userInfo().username} (npm run voice)`;
const minutes = (s: number) => `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;

async function run(db: Db, argv: string[]) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { day: { type: "string" }, month: { type: "string" }, limit: { type: "string" } } });
  const [command, ...rest] = positionals;
  if (rest.length) throw new Usage(USAGE);

  if (!command || command === "status") {
    const s = await getSettings(db);
    const owner = await getOwner(db).catch(() => null);
    const env = { VOICE_CALL: process.env.VOICE_CALL, VOICE_STAND_IN: process.env.VOICE_STAND_IN, NODE_ENV: process.env.NODE_ENV };
    const p = pickProvider(env, s, () => {}).configured();
    console.log(`Voice calls: ${s.enabled ? "on" : "off"} (the owner's switch; the admin's environment must also say VOICE_CALL=on${voiceCallOn(env) ? ", as this shell's does" : ""}).`);
    console.log(`Owner: ${owner ?? "none (npm run mcp -- owner set <email>)"}: only they see the Talk button.`);
    console.log(`Provider: ${p.ok ? "ready" : p.why}`);
    console.log(`Caps: ${s.dailyCapMinutes} min in 24 hours, ${s.monthlyCapMinutes} min in 30 days; a call 15 min at most.`);
    if (owner) {
      const u = await usage(db, owner);
      console.log(`Used: ${minutes(u.daySeconds)} in 24 hours, ${minutes(u.monthSeconds)} in 30 days.`);
    }
    console.log(`Closed to voice: ${s.closedProjects.join(", ") || "none"} (npm run mcp -- closed).`);
    return;
  }
  if (command === "on" || command === "off") {
    await setEnabled(db, command === "on", by());
    console.log(
      command === "on"
        ? "Voice calls are on: the owner sees Talk on the Chief of Staff page (where the admin runs with VOICE_CALL=on and a provider is set up)."
        : "Voice calls are off: no Talk button, the routes answer 404. A call going on can't use its tools any more.",
    );
    return;
  }
  if (command === "cap") {
    const day = values.day === undefined ? undefined : Number(values.day);
    const month = values.month === undefined ? undefined : Number(values.month);
    if (day === undefined && month === undefined) throw new Usage("usage: voice cap --day <minutes> [--month <minutes>]");
    await setCaps(db, { daily: day, monthly: month }, by());
    const s = await getSettings(db);
    console.log(`Caps: ${s.dailyCapMinutes} min in 24 hours, ${s.monthlyCapMinutes} min in 30 days.`);
    return;
  }
  if (command === "calls") {
    const limit = values.limit ? Number(values.limit) : 20;
    if (!Number.isInteger(limit) || limit < 1) throw new Usage("--limit takes a whole number");
    const list = await listCalls(db, limit);
    if (!list.length) return void console.log("No call yet.");
    for (const c of list.reverse())
      console.log(
        `#${c.id}  ${at(c.startedAt)}  ${c.ownerEmail}  ${c.provider}  ${c.endedAt ? `${minutes(c.seconds ?? 0)}, ${c.endedHow ?? "ended"}` : `going on until ${at(c.expiresAt)}`}  ${c.toolCalls} tool call(s), ${c.writes} write(s)`,
      );
    return;
  }
  throw new Usage(USAGE);
}

const pool = new Pool({ connectionString: databaseUrl(), max: 2 });
try {
  await run(drizzle(pool, { schema }), process.argv.slice(2));
} catch (e) {
  if (e instanceof Usage) {
    console.error(e.message);
    process.exitCode = 2;
  } else {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
} finally {
  await pool.end();
}
