// The Claude connector, the box's side (AGENTS.md "The Claude connector", docs/voice-mcp.md): who may connect Claude,
// its one client, the connections made and the audit. Straight on the admin's database (src/lib/mcp/store.ts), so it
// works from any folder, the admin down too:
//
//   npm --prefix /opt/project/admin run -s mcp -- owner set <email>     the one person who may connect Claude
//   … owner show
//   … client create [--name "Claude"]      prints the client id to type into Claude, and the URL
//   … client list | client revoke <client id>
//   … tokens [--all]                        the connections (token families), never a token
//   … revoke <family> | revoke --all        end a connection, or all of them
//   … audit [--limit 50]                    the last tool calls
//
// The database is MCP_DATABASE_URL, else DATABASE_URL in this folder's .env.local (read for that alone, never shown).

import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs, parseEnv } from "node:util";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "../src/db/schema";
import { canWrite, CLAUDE_CALLBACK, CLIENT_ID_RE, publicOrigin, urlsOf } from "../src/lib/mcp/core";
import {
  createClient,
  getOwner,
  listAudit,
  listClients,
  listConnections,
  McpError,
  McpNotReady,
  revokeAll,
  revokeClient,
  revokeFamily,
  setOwner,
  type Db,
} from "../src/lib/mcp/store";

const USAGE = `usage: mcp owner set <email> | owner show
           | client create [--name "Claude"] | client list | client revoke <client id>
           | tokens [--all] | revoke <family> | revoke --all
           | audit [--limit 50]`;

class Usage extends Error {}

function databaseUrl(): string {
  if (process.env.MCP_DATABASE_URL) return process.env.MCP_DATABASE_URL;
  const file = path.join(import.meta.dirname, "..", ".env.local");
  let url: string | undefined;
  try {
    url = parseEnv(readFileSync(file, "utf8")).DATABASE_URL;
  } catch {
    /* said below */
  }
  if (!url) throw new McpError(`No DATABASE_URL in ${file} (or MCP_DATABASE_URL)`);
  return url;
}

const at = (d: Date | null) => (d ? `${d.toISOString().slice(0, 16).replace("T", " ")}Z` : "-");
const by = () => `${os.userInfo().username} (npm run mcp)`;

/** The URL to type into Claude, when this shell knows the public host (the admin's units set APP_PUBLIC_HOSTS). */
function connectorUrl(): string {
  const origin = publicOrigin({ MCP_PUBLIC_ORIGIN: process.env.MCP_PUBLIC_ORIGIN, APP_PUBLIC_HOSTS: process.env.APP_PUBLIC_HOSTS }, null);
  const base = process.env.APP_BASE_PATH ?? "/admin";
  return origin ? urlsOf(origin, base).resource : `https://<this server's public host>${base}/api/mcp`;
}

async function run(db: Db, argv: string[]) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { name: { type: "string" }, all: { type: "boolean" }, limit: { type: "string" } } });
  const [command, sub, ...rest] = positionals;

  if (command === "owner" && sub === "set") {
    if (rest.length !== 1) throw new Usage("usage: mcp owner set <email>");
    const r = await setOwner(db, rest[0], by());
    console.log(`The Claude connector's owner is now ${r.email}: only they, signed in with Google (Genie), can approve a connection.`);
    if (r.revoked) console.log(`The ${r.revoked} connection(s) of the owner before are revoked.`);
    return;
  }
  if (command === "owner" && (sub === "show" || sub === undefined)) {
    const o = await getOwner(db);
    console.log(o ? `Owner: ${o}` : "No owner yet: npm run mcp -- owner set <your email> (an admin of Settings → Users who signs in with Google).");
    return;
  }

  if (command === "client" && sub === "create") {
    if (rest.length) throw new Usage('usage: mcp client create [--name "Claude"]');
    const c = await createClient(db, { name: values.name ?? "Claude", redirectUris: [CLAUDE_CALLBACK], by: by() });
    console.log(`Client "${c.name}" made.`);
    console.log(`  Client ID:   ${c.clientId}`);
    console.log(`  Secret:      none (a public client, PKCE)`);
    console.log(`  Redirect:    ${CLAUDE_CALLBACK} (only)`);
    console.log(`  Server URL:  ${connectorUrl()}`);
    console.log("In Claude: Settings → Connectors → Add custom connector: the Server URL above, then Advanced settings: the Client ID, no secret.");
    return;
  }
  if (command === "client" && sub === "list") {
    const list = await listClients(db);
    if (!list.length) return void console.log("No client yet: npm run mcp -- client create");
    for (const c of list) console.log(`${c.clientId}  "${c.name}"  made ${at(c.createdAt)} by ${c.createdBy ?? "?"}  ${c.revokedAt ? `revoked ${at(c.revokedAt)}` : "live"}  → ${c.redirectUris.join(", ")}`);
    return;
  }
  if (command === "client" && sub === "revoke") {
    if (rest.length !== 1 || !CLIENT_ID_RE.test(rest[0])) throw new Usage("usage: mcp client revoke <client id> (mcpc_…)");
    const r = await revokeClient(db, rest[0]);
    if (!r.revoked && !r.tokens) throw new McpError(`No live client ${rest[0]}.`);
    console.log(`${rest[0]} revoked${r.tokens ? `, and its ${r.tokens} connection(s)` : ""}. Claude can't connect with it any more.`);
    return;
  }

  if (command === "tokens") {
    const list = await listConnections(db, { all: values.all === true });
    if (!list.length) return void console.log(values.all ? "No connection was ever made." : "No live connection. (--all for the ended ones)");
    for (const c of list) {
      const state = c.live ? `live, renews until ${at(c.refreshExpiresAt)}` : `ended${c.revokedWhy ? `: ${c.revokedWhy}` : ""}`;
      // (reads only: made before step 2, or Claude asked for reading only; it must connect again to reply or open tasks)
      const may = canWrite(c.scope) ? "reads and writes" : "reads only";
      console.log(`${c.family}  ${c.userEmail}  client ${c.clientId}  ${may}  since ${at(c.createdAt)}  last used ${at(c.lastUsedAt)}  ${state}`);
    }
    return;
  }

  if (command === "revoke") {
    if (values.all) {
      const n = await revokeAll(db, `revoked by ${by()}`);
      console.log(`${n} connection(s) revoked. Claude must connect again (the consent page) to use the connector.`);
      return;
    }
    if (!sub || !/^fam_[a-z2-7]{16}$/.test(sub)) throw new Usage("usage: mcp revoke <family> (fam_…, from `mcp tokens`) | revoke --all");
    const n = await revokeFamily(db, sub, `revoked by ${by()}`);
    if (!n) throw new McpError(`No live token in ${sub}.`);
    console.log(`${sub} revoked (${n} token(s)).`);
    return;
  }

  if (command === "audit") {
    const limit = values.limit ? Number(values.limit) : 50;
    if (!Number.isInteger(limit) || limit < 1) throw new Usage("--limit takes a whole number");
    const list = await listAudit(db, limit);
    if (!list.length) return void console.log("No call yet.");
    for (const a of list.reverse()) {
      console.log(`${at(a.at)}  ${a.outcome.padEnd(9)} ${(a.tool ?? a.method).padEnd(20)} ${a.arguments ?? ""}  from ${a.address ?? "?"}  ${a.ms ?? "-"} ms  token #${a.tokenId ?? "-"}`);
      if (a.spoken) console.log(`    « ${a.spoken} »`);
    }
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
  } else if (e instanceof McpError || e instanceof McpNotReady) {
    console.error(e.message);
    process.exitCode = 1;
  } else {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
} finally {
  await pool.end();
}
