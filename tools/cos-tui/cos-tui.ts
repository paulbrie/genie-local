// cos-tui: the chief of staff's terminal (README.md). `cos-tui` runs the demo; `cos-tui --live` the real one.

import { runApp } from "tui";

import { createCosApp } from "./src/app.ts";
import { themeOf } from "./src/ink.ts";
import type { Source } from "./src/model.ts";
import { createDemoSource } from "./src/sources/demo.ts";
import { createAdmin } from "./src/sources/admin.ts";
import { createFixtureAdmin, SCENARIOS, type Scenario } from "./src/sources/fixture.ts";
import { createLiveSource } from "./src/sources/live.ts";
import { createTmuxSender } from "./src/sources/tmux.ts";
import { defaultStateDir, fileStore, memoryStore } from "./src/store.ts";
import { DARK, type ThemeChoice } from "./src/theme.ts";
import { createZoneKeeper, validZone } from "./src/tz.ts";

const HELP = `cos-tui: the chief of staff's terminal

  cos-tui [--demo]          made-up data with time passing; nothing leaves this terminal (the default)
  cos-tui --live            the real chief of staff, through the admin (signs in as local scripts do)
  cos-tui --fixture <name>  the live screens on made-up admin answers (${SCENARIOS.join(", ")});
                            nothing is sent

Options
  --read-only               live: read only; nothing typed here is sent, no request but reads leaves
  --terminal <name>         live: the terminal to follow (default: the one marked Chief of Staff)
  --admin <url>             live: the admin's address (default http://127.0.0.1:3002/admin)
  --tz <zone>               the time zone for times shown, as Europe/Bucharest (also COS_TUI_TZ); else the
                            browser's in an admin terminal, else TZ or LC_TZ from an SSH client, else the server's
  --theme auto|dark|light   auto follows the terminal's background (default)
  --reduced-motion          nothing moves (also COS_TUI_MOTION=off)
  --no-mouse                leave the mouse to the terminal: plain drag selects text
  --no-bell                 no bell when something new waits for you
  --no-state                remember nothing (history, look) between runs
  --send-tmux <sock>:<pane> demo data, but messages go into a pane of tmux -L <sock> (for tests; never the
                            default server)

Keys: ? in the app. Enter sends, Alt+Enter a new line, Ctrl+K commands; q (outside the composer) or Ctrl+C twice
closes it, the chief of staff going on.`;

const args = process.argv.slice(2);
const has = (f: string) => args.includes(f);
const value = (f: string) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : undefined;
};

if (has("--help") || has("-h")) {
  console.log(HELP);
  process.exit(0);
}
if (!process.stdout.isTTY || !process.stdin.isTTY) {
  console.error("cos-tui needs a terminal (stdin and stdout).");
  process.exit(2);
}

const live = has("--live");
const readOnly = has("--read-only");
const fixture = value("--fixture") as Scenario | undefined;
if (fixture !== undefined && !SCENARIOS.includes(fixture)) {
  console.error(`--fixture is one of: ${SCENARIOS.join(", ")}`);
  process.exit(2);
}
const tzFlag = value("--tz");
if (tzFlag !== undefined && !validZone(tzFlag)) {
  console.error(`--tz: "${tzFlag}" isn't a time zone this system knows (as Europe/Bucharest, America/New_York, UTC).`);
  process.exit(2);
}
const theme = (value("--theme") ?? "auto") as ThemeChoice;
if (!["auto", "dark", "light"].includes(theme)) {
  console.error("--theme is auto, dark or light");
  process.exit(2);
}

const store = has("--no-state") ? memoryStore() : fileStore(defaultStateDir());
// the names the chief of staff gave its agents, kept between runs (its transcript holds them only for a while)
const names = new Map(Object.entries(store.load().names ?? {}));
const onNames = (m: Map<string, string>) => store.save({ names: Object.fromEntries(m) });

let source: Source;
if (fixture) {
  // the live source on made-up answers: its fixture admin refuses to send, and read-only says so first
  source = createLiveSource({ admin: createFixtureAdmin({ scenario: fixture }), readOnly: true });
} else if (live) {
  source = createLiveSource({ admin: createAdmin({ base: value("--admin") }), terminal: value("--terminal"), readOnly, names, onNames });
} else {
  // for tests and screenshots: when the demo stops on a permission prompt (seconds; negative: never)
  const promptAt = process.env.COS_TUI_DEMO_PROMPT_AT;
  const demo = createDemoSource({ promptAt: promptAt ? Number(promptAt) : undefined });
  const tmux = value("--send-tmux");
  if (tmux) {
    const [socket, ...rest] = tmux.split(":");
    const sender = createTmuxSender({ socket, target: rest.join(":") || "0" });
    source = {
      ...demo,
      mode: "demo",
      multiline: true,
      target: sender.target,
      async send(text) {
        const r = await sender.send(text);
        if (r.ok) await demo.send(text);
        return r;
      },
    };
  } else source = demo;
}

const motion = !(has("--reduced-motion") || process.env.COS_TUI_MOTION === "off" || process.env.COS_TUI_MOTION === "0");
const write = (s: string) => process.stdout.write(s);
let quitApp: () => void = () => {};

// how it was started, to say how to come back
const again = `cos-tui ${args.filter((a) => a !== "--help").join(" ")}`.trim();

const cos = createCosApp({
  source,
  theme,
  motion: has("--reduced-motion") || process.env.COS_TUI_MOTION ? motion : undefined,
  mouse: has("--no-mouse") ? false : undefined,
  bell: !has("--no-bell"),
  store,
  write,
  onQuit: () => quitApp(),
  zone: createZoneKeeper(tzFlag ?? null),
  again,
  // the questions it asked, kept between runs for the real one only (not the demo's, not a fixture's)
  questionsKey: live && !fixture ? `live:${value("--terminal") ?? "chief"}` : null,
});

// the window's title is put back as it was (where the terminal keeps a stack of titles)
write("\x1b[22;2t");
const app = runApp({
  view: cos.view,
  keys: cos.keys,
  theme: themeOf(DARK),
  mouse: has("--no-mouse") ? false : { motion: false },
  onSignal: () => cos.stop(),
});
quitApp = () => app.stop();
cos.attach(app);
const code = await app.done();
cos.stop();
write("\x1b[23;2t");
// said on the terminal's own screen, after the app's is gone
write(`cos-tui closed${source.mode === "live" ? "; the chief of staff goes on" : ""}. Start it again: ${again}\n`);
process.exit(code);
