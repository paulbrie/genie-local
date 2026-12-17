// sp: the box from a terminal (README.md). `sp [tab]` is the console, `sp cockpit <terminal>` an agent's cockpit.

import path from "node:path";

import { runCockpit } from "./src/cockpit.ts";
import { runConsole, TABS, type TabId } from "./src/console.ts";
import { validZone } from "./src/tz.ts";

const HELP = `sp: the box from a terminal

  sp [tab]                the console: ${TABS.map((t) => t.id).join(", ")}
  sp top                  the console on its Load tab
  sp cockpit <terminal>   an agent's cockpit: its ticket, model, tokens, review, and what it runs
  sp help                 this

  --no-motion             the wisp at the header's left holds still (also SP_NO_MOTION=1, or NO_COLOR)
  --tz <zone>             show times in this zone (an IANA name: Europe/Bucharest); also SP_TZ. In an admin
                          terminal it's the browser's; over SSH, TZ or LC_TZ if the client sends one

Works with the admin down: it reads /proc, tmux, systemd and Docker itself.
Keys: 1-9 or [ ] for tabs, ↑↓ to pick, q to quit; each tab lists its own at the bottom.`;

// --tz <zone> or --tz=<zone>, anywhere
const argv = process.argv.slice(2);
// --no-motion, anywhere
const still = argv.includes("--no-motion") || !!process.env.SP_NO_MOTION;
if (argv.includes("--no-motion")) argv.splice(argv.indexOf("--no-motion"), 1);
let tz: string | null = null;
for (let i = 0; i < argv.length; i++) {
  const m = /^--tz(?:=(.*))?$/.exec(argv[i]);
  if (!m) continue;
  tz = m[1] ?? argv[i + 1] ?? "";
  argv.splice(i, m[1] === undefined ? 2 : 1);
  if (!validZone(tz)) {
    console.error(`sp: --tz: "${tz}" isn't a time zone sp knows (an IANA name, like Europe/Bucharest or America/New_York)`);
    process.exit(2);
  }
  break;
}
const [cmd, ...rest] = argv;
// what the admin and the Agents tab start a cockpit with
const SP = path.join(import.meta.dirname, "bin", "sp");

if (cmd === "help" || cmd === "--help" || cmd === "-h") {
  console.log(HELP);
} else if (cmd === "cockpit") {
  const name = rest[0];
  if (!name) {
    console.error("sp cockpit <terminal>: which terminal (its admin name, e.g. carsim-284)?");
    process.exit(2);
  }
  await runCockpit(name);
} else {
  const tab = cmd === "top" ? "load" : (cmd ?? "overview");
  if (!TABS.some((t) => t.id === tab)) {
    console.error(`sp: no tab "${tab}"\n\n${HELP}`);
    process.exit(2);
  }
  process.exitCode = await runConsole(tab as TabId, SP, tz, !still);
}
