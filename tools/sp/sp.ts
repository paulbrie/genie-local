// sp: the box from a terminal (README.md). `sp [tab]` is the console, `sp cockpit <terminal>` an agent's cockpit.

import path from "node:path";

import { runCockpit } from "./src/cockpit.ts";
import { runConsole, TABS, type TabId } from "./src/console.ts";

const HELP = `sp: the box from a terminal

  sp [tab]                the console: ${TABS.map((t) => t.id).join(", ")}
  sp top                  the console on its Load tab
  sp cockpit <terminal>   an agent's cockpit: its ticket, model, tokens, review, and what it runs
  sp help                 this

Works with the admin down: it reads /proc, tmux, systemd and Docker itself.
Keys: 1-9 or [ ] for tabs, ↑↓ to pick, q to quit; each tab lists its own at the bottom.`;

const [cmd, ...rest] = process.argv.slice(2);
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
  process.exitCode = await runConsole(tab as TabId, SP);
}
