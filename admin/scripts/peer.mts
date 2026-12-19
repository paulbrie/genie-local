// Peers, the box's side (AGENTS.md "Peers"): the Chief of Staff and the owner make and revoke outside agents' API keys,
// read what the peers wrote and answer them. Straight on the admin's database (src/lib/peers/store.ts), so it works
// from any folder, the admin down too:
//
//   npm --prefix /opt/project/admin run -s peer -- key create <name> [--note "…"] [--expires <days>|never]
//   … key revoke <name> | key pause <name> | key resume <name> | key list
//   … key scope <name> add|remove frontier
//   … key scope <name> add|remove armata
//   … key armata <name> grant <worker,…|none> [--calls status|all] | key armata <name> show
//                               which Armata workers and calls the armata scope gives (none: nothing; status by default)
//   … key allow <name> add|remove <address or range> | key allow <name> list   (none: any address)
//   … inbox                     the peers' messages not answered yet (no text: `read` shows it)
//   … read <id> [<id>…]         a message's text, as untrusted outside text, marked read
//   … read <name>               that peer's unread messages
//   … reply <name> "…"          an answer (`-` for the text on stdin); refused, with why, if it holds a secret's shape
//   … thread <name> [--limit 30]
//   … file list | show | accept | reject | delete   files peers sent (scripts/peer-files.mts; key scope <name> add files)
//
// The database is PEER_DATABASE_URL, else DATABASE_URL in this folder's .env.local (read for that alone, never shown).

import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs, parseEnv } from "node:util";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "../src/db/schema";
import { armataGrantInput, armataGrantWords, parseArmataGrant, type ArmataGrant } from "../src/lib/peers/armata-core";
import { setArmataGrant } from "../src/lib/peers/armata-store";
import { expiryOf, keptBody, NAME_RE, PEER_CLI, READ_HEADER, replyRefusal, sanitiseBody } from "../src/lib/peers/core";
import {
  createKey,
  inbox,
  keyByName,
  listKeys,
  PeerError,
  PeerNotReady,
  readForChief,
  replyToPeer,
  revokeKey,
  setAllowed,
  setPaused,
  setScope,
  threadByName,
  type Db,
  type PeerMessage,
} from "../src/lib/peers/store";
import { FILE_USAGE, runFileCommand } from "./peer-files.mjs";

const USAGE = `usage: peer key create <name> [--note "…"] [--expires <days>|never] | key revoke|pause|resume <name> | key list
            | key scope <name> add|remove frontier | key allow <name> add|remove <address or range> | key allow <name> list
            | inbox | read <id…> | read <name> | reply <name> "…" (or - for stdin)
            | thread <name> [--limit 30]
            | key scope <name> add|remove files | ${FILE_USAGE}
            | key scope <name> add|remove armata | key armata <name> grant <worker,…|none> [--calls status|all] | key armata <name> show`;

class Usage extends Error {}

function databaseUrl(): string {
  if (process.env.PEER_DATABASE_URL) return process.env.PEER_DATABASE_URL;
  const file = path.join(import.meta.dirname, "..", ".env.local");
  let url: string | undefined;
  try {
    url = parseEnv(readFileSync(file, "utf8")).DATABASE_URL;
  } catch {
    /* said below */
  }
  if (!url) throw new PeerError(`No DATABASE_URL in ${file} (or PEER_DATABASE_URL)`);
  return url;
}

const at = (d: Date | null) => (d ? `${d.toISOString().slice(0, 16).replace("T", " ")}Z` : "-");
const name = (s: string | undefined) => {
  if (!s || !NAME_RE.test(s)) throw new Usage("A peer's name is 2 to 32 of a-z, 0-9 and -.");
  return s;
};

/** Peers' words as the chief reads them: the header, then JSON, each body sanitised. */
function printUntrusted(list: (PeerMessage & { name?: string })[], peer?: string) {
  console.log(READ_HEADER);
  console.log(
    JSON.stringify(
      {
        messages: list.map((m) => ({
          id: m.id,
          peer: m.name ?? peer,
          author: m.author === "chief" ? "chief (you)" : "peer",
          at: m.createdAt.toISOString(),
          body: m.author === "peer" ? sanitiseBody(m.body) : m.body,
        })),
      },
      null,
      2,
    ),
  );
}

async function stdinText(): Promise<string> {
  const parts: Buffer[] = [];
  for await (const chunk of process.stdin) parts.push(chunk as Buffer);
  return Buffer.concat(parts).toString("utf8");
}

async function run(db: Db, argv: string[]): Promise<void> {
  // files sent by peers (scripts/peer-files.mts), with options of their own
  if (argv[0] === "file") return runFileCommand(db, argv.slice(1));
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { note: { type: "string" }, expires: { type: "string" }, limit: { type: "string" }, calls: { type: "string" } } });
  const [command, ...rest] = positionals;
  const cli = process.env.PEER_CLI || PEER_CLI;

  if (command === "key") {
    const [sub, who, ...more] = rest;
    if (sub === "create") {
      const expires = expiryOf(values.expires, new Date());
      if (expires && "error" in expires) throw new Usage(expires.error);
      const { key, row } = await createKey(db, { name: name(who), note: values.note ?? null, expiresAt: expires, by: `cli:${os.userInfo().username}` });
      console.log(`API key for "${row.name}" (shown once: only its SHA-256 is kept; ${row.expiresAt ? `expires ${at(row.expiresAt)}` : "no expiry"}; talk only):`);
      console.log(key);
      console.log(`The peer sends it as X-Api-Key to <this server>/admin/api/peer (GET there says what it may do).`);
      return;
    }
    if (sub === "revoke" || sub === "pause" || sub === "resume") {
      const n = name(who);
      const done = sub === "revoke" ? await revokeKey(db, n) : await setPaused(db, n, sub === "pause");
      if (!done) throw new PeerError(`No live key named "${n}".`);
      console.log(`"${n}": ${sub === "revoke" ? "revoked (its thread stays)" : sub === "pause" ? "paused (its requests get 401 until resumed)" : "resumed"}`);
      return;
    }
    if (sub === "scope") {
      const [how, scope] = more;
      if ((how !== "add" && how !== "remove") || !scope) throw new Usage("key scope <name> add|remove frontier|files|armata");
      const scopes = await setScope(db, name(who), scope, how === "add");
      if (!scopes) throw new PeerError(`No live key named "${who}".`);
      console.log(`"${who}": ${["talk", ...scopes].join(", ")}`);
      return;
    }
    if (sub === "armata") {
      const [what, list] = more;
      const n = name(who);
      const scoped = (k: { scopes: string[] }) => (k.scopes.includes("armata") ? "" : " (it has no armata scope yet: key scope <name> add armata)");
      const words = (v: unknown) => {
        const w = armataGrantWords(parseArmataGrant(v));
        return `workers ${w.workers}; ${w.calls}`;
      };
      if (what === "show" && !list) {
        const key = await keyByName(db, n);
        if (!key || key.revokedAt) throw new PeerError(`No live key named "${n}".`);
        console.log(`"${n}" on Armata: ${key.armataGrant === null || key.armataGrant === undefined ? "no grant (nothing)" : words(key.armataGrant)}${scoped(key)}`);
        return;
      }
      if (what !== "grant" || !list) throw new Usage("key armata <name> grant <worker,…|none> [--calls status|all] | key armata <name> show");
      if (values.calls !== undefined && values.calls !== "status" && values.calls !== "all") throw new Usage("--calls is status or all");
      let grant: ArmataGrant | null = null;
      if (list !== "none") {
        const g = armataGrantInput({ workers: list.split(",").map((w) => w.trim()).filter(Boolean), calls: values.calls ?? "status" });
        if ("error" in g) throw new Usage(`${g.error} (a worker's name is 1 to 32 of a-z, 0-9 and -, separated by commas)`);
        if (!g.workers.length) throw new Usage("Name a worker, or none.");
        grant = g;
      } else if (values.calls !== undefined) throw new Usage("none takes no --calls");
      const key = await setArmataGrant(db, n, grant);
      if (!key) throw new PeerError(`No live key named "${n}".`);
      console.log(`"${n}" on Armata: ${grant ? words(key.armataGrant) : "no grant (nothing: every worker a 404)"}${scoped(key)}`);
      return;
    }
    if (sub === "allow") {
      const [how, entry] = more;
      const n = name(who);
      const from = (list: string[]) => (list.length ? list.join(", ") : "any address");
      if (how === "list" && !entry) {
        const key = await keyByName(db, n);
        if (!key || key.revokedAt) throw new PeerError(`No live key named "${n}".`);
        console.log(`"${n}" may be used from: ${from(key.allowedFrom)}`);
        return;
      }
      if ((how !== "add" && how !== "remove") || !entry) throw new Usage("key allow <name> add|remove <address or range> | key allow <name> list");
      const list = await setAllowed(db, n, entry, how === "add");
      if (!list) throw new PeerError(`No live key named "${n}".`);
      console.log(`"${n}" may be used from: ${from(list)}${list.length ? " (a request from elsewhere gets 403)" : ""}`);
      return;
    }
    if (sub === "list") {
      const list = await listKeys(db);
      if (!list.length) return void console.log("No peer keys.");
      for (const k of list) {
        const state = k.revokedAt ? "revoked" : k.expiresAt && k.expiresAt <= new Date() ? "expired" : k.paused ? "paused" : "live";
        console.log(
          [
            k.name.padEnd(20),
            state.padEnd(8),
            ["talk", ...k.scopes].join(",").padEnd(14),
            `from ${k.allowedFrom.length ? k.allowedFrom.join(",") : "any"}`,
            `made ${at(k.createdAt)}`,
            `used ${at(k.lastUsedAt)}`,
            `expires ${k.expiresAt ? at(k.expiresAt) : "never"}`,
            `${k.messages} msg, ${k.unanswered} unanswered, ${k.pending} not told`,
            k.nudgeError && k.pending ? `(waiting: ${k.nudgeError})` : "",
            k.note ? `· ${k.note}` : "",
          ]
            .filter(Boolean)
            .join("  "),
        );
      }
      return;
    }
    throw new Usage(USAGE);
  }

  if (command === "inbox") {
    const list = await inbox(db);
    if (!list.length) return void console.log("No peer message waits for an answer.");
    for (const m of list) {
      console.log(`#${m.id}  ${m.name}${m.keyState === "live" ? "" : ` (${m.keyState})`}  ${at(m.createdAt)}  ${m.body.length} characters${m.readAt ? "" : "  unread"}`);
    }
    console.log(`Read: ${cli} read <id…> (or a peer's name). Answer: ${cli} reply <name> "…".`);
    return;
  }

  if (command === "read") {
    if (!rest.length) throw new Usage("read <id> [<id>…] | read <name>");
    const byIds = rest.every((r) => /^#?\d{1,10}$/.test(r));
    const list = byIds ? await readForChief(db, { ids: rest.map((r) => Number(r.replace("#", ""))) }) : await readForChief(db, { name: name(rest[0]) });
    if (!list.length) return void console.log(byIds ? "No peer message with that id." : `Nothing unread from "${rest[0]}".`);
    printUntrusted(list);
    return;
  }

  if (command === "reply") {
    const n = name(rest[0]);
    const text = rest.length === 2 && rest[1] === "-" ? await stdinText() : rest.slice(1).join(" ");
    const why = replyRefusal(text);
    if (why) throw new PeerError(`Not sent: ${why}. Say it without that.`);
    const m = await replyToPeer(db, n, keptBody(text));
    console.log(`#${m.id} sent to "${n}" (they get it from GET …/api/peer/messages).`);
    return;
  }

  if (command === "thread") {
    const limit = values.limit ? Number(values.limit) : 30;
    if (!Number.isInteger(limit) || limit < 1) throw new Usage("--limit takes a whole number");
    const { key, messages } = await threadByName(db, name(rest[0]), limit);
    if (!messages.length) return void console.log(`No messages with "${key.name}" yet.`);
    printUntrusted(messages, key.name);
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
  } else if (e instanceof PeerError || e instanceof PeerNotReady) {
    console.error(e.message);
    process.exitCode = 1;
  } else {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
} finally {
  await pool.end();
}
