/**
 * An app with no package.json (a server file, or a static site): the command the owner sets for it, and what the
 * admin proposes from its folder. Pure (no fs, no DB), so app-command-core.test.ts pins it down; the reading is in
 * app-command.ts.
 *
 * Nothing found here runs by itself: a proposal is shown, and the command is stored (apps.run_command) only when
 * someone signed in to the admin says so. It then runs as a script named COMMAND_SCRIPT, `sh -c <command>` in the
 * app's folder with PORT set to the app's port, like an npm script.
 */

/** The script a set command runs as: the run's slug, its log and the dashboard's running dot follow it ("start"). */
export const COMMAND_SCRIPT = "start";

/** A Node server at the folder's top, run with `node <file>`: the obvious names only. */
export const NODE_ENTRIES = ["serve.mjs", "server.mjs", "serve.js", "server.js"] as const;

/** Where a static site's index.html is looked for: the top, then these folders. */
export const STATIC_DIRS = ["", "public", "dist", "build", "web", "site", "www"] as const;

/** The longest command kept. */
export const MAX_COMMAND = 500;

export type RunProposal = {
  command: string;
  /** what it was found from, for the UI */
  reason: string;
  /** the port it listens on when nothing says otherwise (its `PORT || 4173`, or a fixed `listen(4173)`), if found */
  port: number | null;
  /** whether it takes its port from PORT, which is how the admin gives a run the app's port */
  readsPort: boolean;
};

export type FolderView = {
  /** the files at the folder's top (names only) */
  files: string[];
  /** the STATIC_DIRS that hold an index.html ("" for the top) */
  indexDirs: string[];
  /** the text of the NODE_ENTRIES that are there (their first part is enough) */
  texts: Record<string, string>;
};

/** Whether a folder's top holds something to run: a Node server of the usual name, or an index.html. */
export function hasRunEntry(files: string[]): boolean {
  return files.some((f) => (NODE_ENTRIES as readonly string[]).includes(f) || f === "index.html");
}

const READS_PORT = /process\.env\.PORT\b|process\.env\[\s*["']PORT["']\s*\]/;
const PORT_DEFAULT = /process\.env(?:\.PORT\b|\[\s*["']PORT["']\s*\])\s*(?:\|\||\?\?)\s*["']?(\d{2,5})\b/;
const FIXED_LISTEN = /\.listen\(\s*(\d{2,5})\b/;

function portIn(text: string, re: RegExp): number | null {
  const m = re.exec(text);
  const n = m ? Number(m[1]) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

/**
 * What to run, from what the folder holds; null when it has a package.json (its scripts are what runs) or nothing
 * obvious. A Node server at the top first (`node serve.mjs`), else a static site's index.html served by Python's
 * http.server on the loopback (python3 is on the box).
 */
export function proposeRunCommand(view: FolderView): RunProposal | null {
  if (view.files.includes("package.json")) return null;
  const entry = NODE_ENTRIES.find((n) => view.files.includes(n));
  if (entry) {
    const text = view.texts[entry] ?? "";
    const readsPort = READS_PORT.test(text);
    return {
      command: `node ${entry}`,
      reason: `${entry} at the top of the folder`,
      port: readsPort ? portIn(text, PORT_DEFAULT) : portIn(text, FIXED_LISTEN),
      readsPort,
    };
  }
  const dir = STATIC_DIRS.find((d) => view.indexDirs.includes(d));
  if (dir !== undefined) {
    return {
      command: `python3 -m http.server "$PORT" --bind 127.0.0.1${dir ? ` --directory ${dir}` : ""}`,
      reason: `a static site: ${dir ? `${dir}/` : ""}index.html`,
      port: null,
      readsPort: true,
    };
  }
  return null;
}

/** A command as stored: trimmed, one line, no control characters, at most MAX_COMMAND long. Throws with why not. */
export function checkRunCommand(input: unknown): string {
  if (typeof input !== "string") throw new Error("The command must be text.");
  const command = input.trim();
  if (!command) throw new Error("The command is empty.");
  if (command.length > MAX_COMMAND) throw new Error(`The command is longer than ${MAX_COMMAND} characters.`);
  if (/[\u0000-\u001f\u007f]/.test(command)) throw new Error("The command must be one line, with no control characters.");
  return command;
}

/**
 * A port to offer with a proposal, for an app that has none: the proposal's own when it may be given (`allowed`
 * answers null) and nothing has it, else the first such from `from` up; null when none is found in 200 tries.
 */
export function suggestPort(
  proposed: number | null,
  used: Iterable<number>,
  allowed: (port: number) => string | null,
  from = 4100,
): number | null {
  const taken = new Set(used);
  const ok = (p: number) => !taken.has(p) && allowed(p) === null;
  if (proposed !== null && ok(proposed)) return proposed;
  for (let p = from; p < from + 200; p++) if (ok(p)) return p;
  return null;
}
