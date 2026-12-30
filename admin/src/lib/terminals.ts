import "server-only";

import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { codexComposer } from "@/lib/chief/model-core";
import { CHIEF_OPTION, CHIEF_WAS_OPTION, chiefFirst, chiefOf, type ChiefSession } from "@/lib/chief-of-staff";
import { cleanEnv, staleTmuxEnvKeys, tmuxEnvToAdd } from "@/lib/clean-env.mjs";
import { unshielded } from "@/lib/oom-shield.mjs";
import { PASTE_DIR as PASTES } from "@/lib/terminal-pastes";
import { memBytesByProcessTree } from "@/lib/runner";

const exec = promisify(execFile);

/**
 * All admin-managed tmux sessions carry this prefix. We ONLY ever list, capture,
 * signal, or kill sessions that start with it — so the dashboard can never touch
 * unrelated tmux sessions (e.g. the `claude-*` ones) living on the host.
 */
const PREFIX = "admin-";

/** Where new sessions start. */
const DEFAULT_CWD = process.env.PROJECTS_ROOT
  ? process.env.PROJECTS_ROOT.replace(/\/projects\/?$/, "")
  : "/opt/project";

/**
 * Live status of a terminal:
 * - `idle`           — sitting at a shell prompt
 * - `busy`           — running some command (foreground process isn't a shell)
 * - `claude-working` — running the Claude CLI and mid-turn (active/thinking)
 * - `claude-idle`    — running the Claude CLI, sitting idle at its prompt
 * - `claude-background` — idle at its prompt, but work it started still runs in
 *   the background (shells, agents, tasks: see backgroundWork)
 * - `claude-input`   — the Claude CLI is blocked on a prompt asking for your input
 */
export type TermStatus =
  | "idle"
  | "busy"
  | "claude-working"
  | "claude-idle"
  | "claude-background"
  | "claude-input";

export type Terminal = {
  name: string; // user-facing name (without the admin- prefix)
  target: string; // full tmux session name
  id: string; // tmux's session id ("$12"): the same through a rename (terminal-renames.ts)
  createdAt: number; // epoch ms
  attached: boolean;
  size: string; // e.g. "200x50"
  command: string; // foreground command in the pane
  busy: boolean; // a command is running (foreground != a shell)
  status: TermStatus;
  cwd: string; // pane current path
  tokens: ClaudeTokens | null; // cumulative session tokens (Claude sessions only)
  memBytes: number; // memory (PSS) of the pane's process tree (shell + command + what it started)
  dead: boolean; // the pane's program exited and tmux kept it (remain-on-exit)
  chief: boolean; // the Chief of Staff (chief-of-staff.ts): listed first
  /** claude-background: what runs, e.g. "1 shell", "2 agents" (backgroundWork) */
  background?: string | null;
};

// Login/interactive shells that mean "sitting at a prompt" (idle). A pane whose
// foreground process is anything else is running a command (busy).
const SHELLS = new Set([
  "bash",
  "sh",
  "zsh",
  "fish",
  "dash",
  "ash",
  "ksh",
  "tcsh",
  "csh",
]);

function normalizeCmd(command: string): string {
  return command.replace(/^-/, "").trim(); // strip login-shell leading '-'
}

/** True when the pane's foreground command is a bare shell prompt (idle). */
export function isBusy(command: string): boolean {
  const cmd = normalizeCmd(command);
  if (!cmd) return false;
  return !SHELLS.has(cmd);
}

// The Claude CLI's foreground process is literally `claude`. While it is
// processing a turn it prints this interrupt hint; when it's done it shows the
// input prompt instead — so the hint is our "active vs not" signal.
const CLAUDE_WORKING_RE = /esc to interrupt/i;

// When Claude is blocked asking you to choose (a permission / plan-approval /
// multiple-choice prompt) it draws a selection list — the `❯` arrow pointing at
// a numbered option, or an explicit "do you want to proceed" confirmation. That
// distinguishes "needs your input" from just idling at the ready prompt (whose
// `❯` is followed by the input cursor, not a numbered choice). The first-launch
// "trust this folder" dialog in a new cwd lists its options unnumbered, so it
// is matched by its own text and its "Enter to confirm · Esc to cancel" footer.
const CLAUDE_INPUT_RE =
  /❯\s+\d+\.\s|Do you want to proceed|Would you like to proceed|I trust this folder|Enter to confirm · Esc to cancel/i;

// What Claude's footer (under its input box) counts while work it started runs
// on in the background: "⏵⏵ auto mode on · 1 shell · ← for agents · ↓ to manage".
const BG_ITEM_RE = /\b(\d+) (shells?|local agents?|background agents?|agents?|background tasks?|tasks?)\b/g;

/**
 * The background work a Claude pane reports, e.g. "1 shell" or "2 agents, 1
 * shell"; null when none. Only the footer below the last prompt line is read,
 * so a transcript that merely mentions "1 shell still running" doesn't count.
 */
export function backgroundWork(content?: string): string | null {
  if (!content) return null;
  const lines = content.split("\n");
  const prompt = lines.findLastIndex((l) => l.trimStart().startsWith("❯"));
  if (prompt < 0) return null;
  const footer = lines.slice(prompt + 1).join(" ");
  const items = [...new Set([...footer.matchAll(BG_ITEM_RE)].map((m) => `${m[1]} ${m[2]}`))];
  if (items.length) return items.join(", ");
  return /↓ to manage/.test(footer) ? "work" : null;
}

/**
 * Classify a pane. `content` (a capture of the pane) is needed to tell a Claude
 * session's sub-state apart (active / awaiting input / idle); without it a
 * Claude pane is reported as idle.
 */
export function classify(command: string, content?: string): TermStatus {
  const cmd = normalizeCmd(command);
  if (cmd === "claude") {
    if (content && CLAUDE_WORKING_RE.test(content)) return "claude-working";
    if (content && CLAUDE_INPUT_RE.test(content)) return "claude-input";
    if (backgroundWork(content)) return "claude-background";
    return "claude-idle";
  }
  return isBusy(command) ? "busy" : "idle";
}

export type ClaudeTokens = { input: number; output: number; total: number };

// The Claude CLI prints a live token meter on its status line, e.g.
//   ✻ Working… (5m 58s · ↑ 12.3k tokens · ↓ 24.3k tokens)
// `↑` is input (sent to the model), `↓` is output (generated). Either arrow may
// be absent. We surface the sum so a Claude terminal shows how much it has
// chewed through this turn.
const TOKEN_RE = /([↑↓])\s*([\d.]+)\s*([kKmM]?)\s*tokens/g;

// ANSI/VT escape sequences (colours, cursor moves) that tmux interleaves into a
// coloured capture — stripped before token parsing so escapes between the arrow
// and the number can't defeat the match.
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function scaleTokens(num: string, suffix: string): number {
  const n = parseFloat(num);
  if (!Number.isFinite(n)) return 0;
  const s = suffix.toLowerCase();
  const mult = s === "m" ? 1_000_000 : s === "k" ? 1_000 : 1;
  return Math.round(n * mult);
}

/**
 * Extract the input/output token counts the Claude CLI shows on its status
 * line. Takes the last occurrence of each arrow (the CLI redraws a single live
 * line, so the most recent is the current total). Returns null when no meter is
 * visible (e.g. an idle Claude waiting at its prompt).
 */
export function parseClaudeTokens(content?: string): ClaudeTokens | null {
  if (!content) return null;
  const clean = content.replace(ANSI_RE, "");
  let input: number | null = null;
  let output: number | null = null;
  for (const m of clean.matchAll(TOKEN_RE)) {
    const val = scaleTokens(m[2], m[3]);
    if (m[1] === "↑") input = val;
    else output = val;
  }
  if (input === null && output === null) return null;
  const i = input ?? 0;
  const o = output ?? 0;
  return { input: i, output: o, total: i + o };
}

// The CLI's status-line meter is PER TURN — it counts up while Claude works,
// then resets when the next turn starts and vanishes when it's idle. To show a
// running total for the whole session we accumulate those turns here, keyed by
// tmux target. `counted` is the monotonic cumulative we surface; `prev` is the
// last turn reading whose growth is already folded into `counted`.
type TokenAccum = { counted: ClaudeTokens; prev: ClaudeTokens };

// The running totals are mirrored to disk so they survive an admin-server
// restart — a `next dev` hot-reload (or a systemd restart) wipes module memory,
// but the tmux sessions outlive the server, so their cumulative token counts
// should too. Keyed by tmux target; loaded once at module init and rewritten
// whenever a tally changes. All writes are synchronous, preserving
// accumulateTokens()' no-await guarantee against double-counting.
const TOKENS_FILE = "/tmp/projects/terminal-tokens.json";

function loadTokens(): Map<string, TokenAccum> {
  try {
    const obj = JSON.parse(readFileSync(TOKENS_FILE, "utf8")) as Record<
      string,
      TokenAccum
    >;
    return new Map(Object.entries(obj));
  } catch {
    return new Map(); // no file yet / malformed → start fresh
  }
}

function persistTokens(): void {
  try {
    mkdirSync(dirname(TOKENS_FILE), { recursive: true });
    writeFileSync(TOKENS_FILE, JSON.stringify(Object.fromEntries(sessionTokens)));
  } catch {
    /* best-effort: a lost tally just resets the count */
  }
}

const sessionTokens = loadTokens();
const ZERO: ClaudeTokens = { input: 0, output: 0, total: 0 };

/**
 * Fold a session's current per-turn meter reading into its cumulative total and
 * return the running total. Fully synchronous (no await), so overlapping pollers
 * can't double-count: whoever runs first advances `prev`, leaving a zero delta
 * for the next. Returns null for a session that has never shown a meter.
 *
 * `active` is whether the pane is mid-turn (status `claude-working`). It's the
 * reliable turn boundary: when the pane isn't working we close the turn out so
 * the next one counts from zero — and, crucially, we do NOT do that merely
 * because `turn` is null, since a single capture can miss the meter line while
 * Claude is still working (that would otherwise re-count the whole turn). A
 * meter reading that shrank is a secondary new-turn signal, covering the case
 * where two turns run back-to-back and the idle frame between them is polled
 * over.
 */
export function accumulateTokens(
  target: string,
  turn: ClaudeTokens | null,
  active: boolean,
): ClaudeTokens | null {
  const acc = sessionTokens.get(target);
  if (!acc) {
    if (!turn) return null;
    // First reading. If it's not from an active turn, the turn is already done,
    // so leave `prev` empty and let the next turn count from scratch.
    const fresh: TokenAccum = { counted: turn, prev: active ? turn : ZERO };
    sessionTokens.set(target, fresh);
    persistTokens();
    return fresh.counted;
  }
  if (!active) {
    // Turn finished — next turn starts fresh. Only rewrite the file when `prev`
    // actually changes, so an idle Claude polled every second doesn't churn it.
    if (acc.prev.total !== 0) {
      acc.prev = ZERO;
      persistTokens();
    }
    return acc.counted;
  }
  if (!turn) return acc.counted; // mid-turn capture missed the meter; keep prev
  // Same turn still growing → add the delta; a smaller reading means a new turn
  // reset the meter, so the prior turn is already fully counted and this turn's
  // whole value is new.
  const grew = turn.total >= acc.prev.total;
  const add = (cur: number, was: number) => Math.max(0, grew ? cur - was : cur);
  acc.counted = {
    input: acc.counted.input + add(turn.input, acc.prev.input),
    output: acc.counted.output + add(turn.output, acc.prev.output),
    total: acc.counted.total + add(turn.total, acc.prev.total),
  };
  acc.prev = turn;
  persistTokens();
  return acc.counted;
}

/** Forget a session's token tally (called when its tmux session disappears). */
function pruneTokens(liveTargets: Set<string>) {
  let changed = false;
  for (const target of sessionTokens.keys()) {
    if (!liveTargets.has(target)) {
      sessionTokens.delete(target);
      changed = true;
    }
  }
  if (changed) persistTokens();
}

// A session name may be almost anything the user likes, EXCEPT characters that
// break tmux's `session:window.pane` target syntax (`.` and `:`) or its capture
// (control chars), plus leading/trailing whitespace. Everything else — spaces,
// uppercase, punctuation, unicode — is fair game, up to 64 chars.
const FORBIDDEN = /[.:\x00-\x1f\x7f]/;
const MAX_NAME = 64;

/** Validate a user-supplied session name and return the full tmux target. */
export function toTarget(name: string): string {
  if (
    !name ||
    name.length > MAX_NAME ||
    name !== name.trim() ||
    FORBIDDEN.test(name)
  ) {
    throw new Error(
      "invalid name (no dots, colons or control characters, no leading/trailing spaces; max 64 chars)",
    );
  }
  return PREFIX + name;
}

/**
 * A session's own pane, the one its program runs in: the top-left. Another pane may sit at its right, a
 * cockpit (`sp cockpit`, toggleCockpit), and a click focuses it: a plain session target would then type into
 * the cockpit and read its state, so whatever reads, types into or restarts a terminal targets this.
 */
export const mainPane = (target: string) => `${target}:.{top-left}`;

/**
 * A tmux session name may itself contain dashes, so strip only the leading
 * prefix once to recover the user-facing name.
 */
function stripPrefix(target: string): string {
  return target.startsWith(PREFIX) ? target.slice(PREFIX.length) : target;
}

/** tmux exits non-zero with "no server running" when nothing exists yet. */
function isNoServer(err: unknown): boolean {
  const msg = (err as { stderr?: string; message?: string }).stderr ?? "";
  return /no server running|no such file|error connecting/i.test(
    msg + ((err as Error).message ?? ""),
  );
}

// The first tmux call starts the tmux server, whose environment every shell in
// every admin terminal then inherits: only what clean-env.mjs keeps, none of the
// admin's own (its NODE_ENV=production, PORT, basePath and secrets, which a
// project's `npm run dev` typed in a terminal then picked up).
const tmuxEnv = () => cleanEnv();

// The first client that needs the server starts it, and every pane (every agent) descends from that server: a
// client runs at the box's normal OOM standing, never the admin's (src/lib/oom-shield.mjs).
function execTmux(args: string[], opts: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number }) {
  const [file, ...argv] = unshielded(["tmux", ...args]);
  return exec(file, argv, opts);
}

// A server started before that (by an older admin) keeps what it was given for
// as long as it runs. Once per admin process, take the admin's variables out of
// its global environment: shells already open keep theirs, every new terminal
// and pane gets the clean one. No server: the next one starts clean. And a server
// the admin didn't start (over SSH, Genie's chat runner) gets the box's
// PUBLIC_HOST, which it lacked (`tmuxEnvToAdd`): a project started by hand or by
// an agent in a terminal then had none, and Next refused the public host.
let scrubbed: Promise<void> | null = null;
function scrubTmuxEnv(): Promise<void> {
  return (scrubbed ??= (async () => {
    const opts = { env: tmuxEnv(), timeout: 5000, maxBuffer: 4 * 1024 * 1024 };
    let out: string;
    try {
      ({ stdout: out } = await execTmux(["show-environment", "-g"], opts));
    } catch {
      return;
    }
    // "KEY=value", or "-KEY" for one already unset
    const set = out.split("\n").filter((l) => l.includes("=") && !l.startsWith("-"));
    const present = Object.fromEntries(set.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    for (const key of staleTmuxEnvKeys(Object.keys(present))) {
      await execTmux(["set-environment", "-g", "-u", key], opts).catch(() => {});
    }
    for (const [key, value] of Object.entries(tmuxEnvToAdd(present))) {
      await execTmux(["set-environment", "-g", key, value], opts).catch(() => {});
    }
  })());
}

async function tmux(args: string[]): Promise<string> {
  await scrubTmuxEnv();
  const { stdout } = await execTmux(args, {
    env: tmuxEnv(),
    timeout: 5000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
}

export async function listTerminals(): Promise<Terminal[]> {
  let out: string;
  try {
    out = await tmux([
      "list-sessions",
      "-F",
      [
        "#{session_name}",
        "#{session_created}",
        "#{session_attached}",
        "#{window_width}x#{window_height}",
        "#{pane_current_command}",
        "#{pane_current_path}",
        "#{pane_pid}",
        "#{pane_dead}",
        `#{${CHIEF_OPTION}}`,
        "#{session_id}",
      ].join("\t"),
    ]);
  } catch (err) {
    if (isNoServer(err)) return [];
    throw err;
  }
  // (each session's own pane: its top-left, whichever pane has the focus; a cockpit beside it isn't the terminal)
  const own = new Map<string, string[]>();
  try {
    const panes = await tmux([
      "list-panes",
      "-a",
      "-F",
      ["#{session_name}", "#{pane_at_top}#{pane_at_left}", "#{pane_current_command}", "#{pane_current_path}", "#{pane_pid}", "#{pane_dead}"].join("\t"),
    ]);
    for (const p of panes.split("\n").map((l) => l.split("\t"))) if (p[1] === "11" && p[0]) own.set(p[0], p.slice(2));
  } catch {
    /* the session's active pane, then */
  }
  // (each session's Chief of Staff mark, by its target)
  const marks = new Map<string, string>();
  const base = out
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t"))
    .filter((f) => f[0]?.startsWith(PREFIX))
    .map((f) => {
      const [command, cwd, pid, dead] = own.get(f[0]) ?? f.slice(4);
      marks.set(f[0], f[8] ?? "");
      return {
        name: stripPrefix(f[0]),
        target: f[0],
        id: f[9] ?? "",
        createdAt: (Number(f[1]) || 0) * 1000,
        attached: f[2] === "1",
        size: f[3] ?? "",
        command: command ?? "",
        busy: isBusy(command ?? ""),
        cwd: cwd ?? "",
        panePid: Number(pid) || 0,
        dead: dead === "1",
      };
    })
    .sort((a, b) => a.createdAt - b.createdAt);
  const chief = chiefOf(base.map((t) => ({ name: t.name, mark: marks.get(t.target) })));

  // Memory of each session's active-pane process tree (shell + whatever it's
  // running + children). One /proc scan covers all sessions.
  const memByPid = await memBytesByProcessTree(base.map((t) => t.panePid));

  // A Claude pane's "working vs waiting" state only shows in its output, so
  // capture the visible pane for those (cheap: no scrollback/escapes) and
  // classify. That same capture carries the token meter, so we fold it into the
  // session's running total here — this poll runs even when no window is open,
  // so the sidebar's cumulative count stays live. Non-Claude panes are
  // classified from the command alone and carry no token tally.
  const terminals = await Promise.all(
    base.map(async (bt): Promise<Terminal> => {
      const { panePid, ...b } = bt;
      const t = { ...b, chief: b.name === chief };
      const memBytes = memByPid.get(panePid) ?? 0;
      if (normalizeCmd(t.command) !== "claude") {
        return { ...t, status: classify(t.command), tokens: null, memBytes };
      }
      let content: string | undefined;
      try {
        // -J joins wrapped lines, so a narrow pane can't split a prompt's text.
        content = await tmux(["capture-pane", "-p", "-J", "-t", mainPane(t.target)]);
      } catch {
        /* ignore */
      }
      const status = classify(t.command, content);
      const tokens = accumulateTokens(
        t.target,
        parseClaudeTokens(content),
        status === "claude-working",
      );
      // (what it has running in the background, the agents it started, whether it's at work or at its prompt)
      const background = backgroundWork(content);
      return { ...t, status, tokens, memBytes, background };
    }),
  );
  // Drop tallies for sessions that no longer exist so the map can't grow without
  // bound (killed sessions, renames handled separately).
  pruneTokens(new Set(base.map((t) => t.target)));
  // (oldest first, the Chief of Staff before them all)
  return chiefFirst(terminals, (t) => t.chief);
}

/**
 * Every admin session's Chief of Staff mark and the name it had before becoming it (chief-of-staff.ts), oldest first:
 * what chiefPlan works from (setChiefOfStaff in task-delegate.ts).
 */
export async function chiefSessions(): Promise<(ChiefSession & { target: string })[]> {
  let out: string;
  try {
    out = await tmux([
      "list-sessions",
      "-F",
      ["#{session_name}", "#{session_created}", `#{${CHIEF_OPTION}}`, `#{${CHIEF_WAS_OPTION}}`].join("\t"),
    ]);
  } catch (err) {
    if (isNoServer(err)) return [];
    throw err;
  }
  return out
    .split("\n")
    .map((line) => line.split("\t"))
    .filter((f) => f[0]?.startsWith(PREFIX))
    .sort((a, b) => Number(a[1]) - Number(b[1]))
    .map((f) => ({ name: stripPrefix(f[0]), target: f[0], mark: f[2] ?? "", was: f[3] || null }));
}

/** Set one of a terminal's Chief of Staff options (its mark, the name it had before) on its tmux session; null unsets it. */
export async function setChiefOption(
  name: string,
  option: typeof CHIEF_OPTION | typeof CHIEF_WAS_OPTION,
  value: string | null,
): Promise<void> {
  const t = toTarget(name);
  // (a value after the option's name is never read as a flag, one starting with "-" neither)
  await tmux(value === null ? ["set-option", "-u", "-t", t, option] : ["set-option", "-t", t, option, value]);
}

async function sessionExists(target: string): Promise<boolean> {
  try {
    // "=": that name exactly (tmux takes a name as a prefix otherwise: "admin-astra" would find "admin-astra-x")
    await tmux(["has-session", "-t", `=${target}`]);
    return true;
  } catch {
    return false;
  }
}

export async function createTerminal(
  name: string,
  opts: { cols?: number; rows?: number } = {},
): Promise<Terminal> {
  const target = toTarget(name);
  if (await sessionExists(target)) {
    throw new Error(`a terminal named "${name}" already exists`);
  }
  const cols = clamp(opts.cols ?? 200, 20, 500);
  const rows = clamp(opts.rows ?? 50, 5, 200);
  await tmux([
    "new-session",
    "-d",
    "-s",
    target,
    "-x",
    String(cols),
    "-y",
    String(rows),
    "-c",
    DEFAULT_CWD,
  ]);
  // The xterm pane attaches to this session, so scrolling is tmux's job, not the
  // browser's (the old capture-pane renderer scrolled a DOM div; xterm on tmux's
  // alternate screen can't). Enable mouse so the wheel scrolls history via
  // copy-mode. Scoped to this session — the global default stays off, so any
  // other tmux the user runs on this server is untouched. Non-fatal.
  try {
    await tmux(["set-option", "-t", target, "mouse", "on"]);
  } catch {
    /* older tmux / race — scrolling just falls back to the keyboard copy-mode */
  }
  const list = await listTerminals();
  const created = list.find((t) => t.target === target);
  if (!created) throw new Error("session created but not found");
  return created;
}

/**
 * Create a session that runs a program directly (no shell): `buildArgs(target)`
 * returns the full tmux argument array (e.g. teams-core's buildNewSessionArgs).
 * The name is validated like any other; an existing session is never touched.
 */
export async function createTerminalRunning(
  name: string,
  buildArgs: (target: string) => string[],
): Promise<void> {
  const target = toTarget(name);
  if (await sessionExists(target)) {
    throw new Error(`a terminal named "${name}" already exists`);
  }
  const args = buildArgs(target);
  if (args[0] !== "new-session") throw new Error("expected a new-session command");
  await tmux(args);
}

/** Restart the program in an existing session's pane (`respawn-pane -k …`). */
export async function respawnTerminal(
  name: string,
  buildArgs: (target: string) => string[],
): Promise<void> {
  const args = buildArgs(mainPane(toTarget(name)));
  if (args[0] !== "respawn-pane") throw new Error("expected a respawn-pane command");
  await tmux(args);
}

// A terminal's cockpit (`sp cockpit`, tools/sp): a narrow pane at the right of its own, tagged so it's told apart.
const COCKPIT = "@spiridus-cockpit";
const COCKPIT_COLUMNS = 42;

/** The id of the session's cockpit pane, or null when it has none. */
export async function cockpitPane(name: string): Promise<string | null> {
  const out = await tmux(["list-panes", "-t", toTarget(name), "-F", `#{pane_id}\t#{${COCKPIT}}`]).catch(() => "");
  return out.split("\n").map((l) => l.split("\t")).find((f) => f[1] === "1")?.[0] ?? null;
}

/**
 * Opens the terminal's cockpit (`command`, an argv run without a shell) at the right of its own pane, without the
 * focus, or closes it: whether it's open after. Closing its program closes the pane too.
 */
export async function toggleCockpit(name: string, command: string[]): Promise<boolean> {
  const target = toTarget(name);
  const open = await cockpitPane(name);
  if (open) {
    await tmux(["kill-pane", "-t", open]);
    return false;
  }
  const id = (await tmux(["split-window", "-h", "-d", "-l", String(COCKPIT_COLUMNS), "-t", mainPane(target), "-P", "-F", "#{pane_id}", ...command])).trim();
  await tmux(["set-option", "-p", "-t", id, COCKPIT, "1", ";", "set-option", "-p", "-t", id, "remain-on-exit", "off"]);
  return true;
}

export async function killTerminal(name: string): Promise<void> {
  const target = toTarget(name);
  await tmux(["kill-session", "-t", target]);
}

// Who keeps something under a terminal's name in this process (the Slack bot's threads and mutes) is told of a
// rename. On globalThis: the bot (instrumentation.ts) and the routes may each have a copy of this module.
type RenameListener = (from: string, to: string) => void;
const renameListeners: Set<RenameListener> = ((globalThis as { __terminalRenames?: Set<RenameListener> }).__terminalRenames ??=
  new Set());

/** Call `fn(from, to)` after every rename of a terminal here; returns the way to stop. */
export function onTerminalRenamed(fn: RenameListener): () => void {
  renameListeners.add(fn);
  return () => renameListeners.delete(fn);
}

/**
 * Rename the tmux session (its panes, programs and attached clients stay as they are) and carry over what this module
 * keeps by its name (the token tally), then tell onTerminalRenamed's listeners. Its tickets are task-delegate.ts'
 * renameAgent's. `keepChief` (the default): the Chief of Staff by its name alone stays it under its new one; off, for
 * setChiefOfStaff's own renames.
 */
export async function renameTerminal(
  name: string,
  newName: string,
  { keepChief = true }: { keepChief?: boolean } = {},
): Promise<Terminal> {
  const target = toTarget(name);
  const newTarget = toTarget(newName);
  if (newTarget === target) {
    const cur = (await listTerminals()).find((t) => t.target === target);
    if (!cur) throw new Error(`no terminal named "${name}"`);
    return cur;
  }
  if (await sessionExists(newTarget)) {
    throw new Error(`a terminal named "${newName}" already exists`);
  }
  // The Chief of Staff by its name alone stays it under its new one: marked first (tmux keeps the mark through the rename).
  const sessions = await chiefSessions();
  if (keepChief && chiefOf(sessions) === name && sessions.find((s) => s.target === target)?.mark !== "1") {
    await tmux(["set-option", "-t", target, CHIEF_OPTION, "1"]);
  }
  await tmux(["rename-session", "-t", target, newTarget]);
  // Carry the token tally over to the new target so a rename doesn't zero it
  // (and so prune doesn't drop it for the vanished old name).
  const acc = sessionTokens.get(target);
  if (acc) {
    sessionTokens.set(newTarget, acc);
    sessionTokens.delete(target);
    persistTokens();
  }
  for (const fn of renameListeners) {
    try {
      fn(name, newName);
    } catch {
      /* a listener's trouble isn't the rename's */
    }
  }
  const renamed = (await listTerminals()).find((t) => t.target === newTarget);
  if (!renamed) throw new Error("renamed but not found");
  return renamed;
}

/**
 * A terminal's state now, from its own pane alone (cheaper than listTerminals, so closer to the moment): what typing
 * into it checks first. null: no such terminal.
 */
export async function paneStatus(name: string): Promise<{ status: TermStatus; dead: boolean } | null> {
  const pane = mainPane(toTarget(name));
  let info: string;
  try {
    info = (await tmux(["display-message", "-p", "-t", pane, "#{pane_current_command}\t#{pane_dead}"])).trim();
  } catch {
    return null;
  }
  const [command = "", dead = ""] = info.split("\t");
  const content =
    normalizeCmd(command) === "claude" ? await tmux(["capture-pane", "-p", "-J", "-t", pane]).catch(() => undefined) : undefined;
  return { status: classify(command, content), dead: dead === "1" };
}

/** Lines of tmux scrollback to include above the visible pane, so the UI can
 *  scroll up to re-read old output. Bounds the payload polled once a second. */
const SCROLLBACK_LINES = 1000;

/**
 * Current pane contents plus up to `SCROLLBACK_LINES` of scrollback above it
 * (`-S -N`), so the UI can scroll up to retrieve old output. Captured without
 * `-J`, so each line is at most the pane width. `-e` keeps ANSI colour/attribute
 * escapes so the UI can render the terminal's real colours. When less history
 * exists, tmux simply starts at the oldest available line.
 */
export async function captureTerminal(name: string): Promise<{
  content: string;
  size: string;
  command: string;
  busy: boolean;
  status: TermStatus;
  tokens: ClaudeTokens | null;
}> {
  const target = toTarget(name);
  const raw = await tmux([
    "capture-pane",
    "-p",
    "-e",
    "-S",
    `-${SCROLLBACK_LINES}`,
    "-t",
    mainPane(target),
  ]);
  // tmux pads the capture with blank lines to the full pane height; drop the
  // trailing blanks so the prompt isn't pushed against a scroll region.
  const content = raw.replace(/\s+$/, "");
  let size = "";
  let command = "";
  let visible = "";
  try {
    const info = (
      await tmux([
        "display-message",
        "-p",
        "-t",
        mainPane(target),
        "#{window_width}x#{window_height}\t#{pane_current_command}",
      ])
    ).trim();
    [size = "", command = ""] = info.split("\t");
  } catch {
    /* ignore */
  }
  // Classify from the VISIBLE pane only — never the scrollback above — so a
  // stale "esc to interrupt" scrolled off the top can't make an idle Claude
  // read as "working". This matches how listTerminals() classifies.
  try {
    visible = await tmux(["capture-pane", "-p", "-J", "-t", mainPane(target)]);
  } catch {
    /* ignore */
  }
  const status = classify(command, visible);
  return {
    content,
    size,
    command,
    busy: isBusy(command),
    status,
    // Parse from the visible pane only (a meter scrolled off the top can't
    // linger), then fold it into the session's running total so the window
    // footer shows the same cumulative figure as the sidebar.
    tokens: accumulateTokens(
      target,
      parseClaudeTokens(visible),
      status === "claude-working",
    ),
  };
}

/** tmux key names we accept for non-literal input (avoids arg injection). */
const NAMED_KEYS = new Set([
  "Enter",
  "Tab",
  "BTab",
  "Escape",
  "Space",
  "BSpace",
  "Up",
  "Down",
  "Left",
  "Right",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "C-c",
  "C-d",
  "C-z",
  "C-l",
  "C-a",
  "C-e",
  "C-u",
  "C-k",
  "C-r",
]);

export function isNamedKey(k: string): boolean {
  // The fixed set above, plus any Ctrl+letter (the mobile "Ctrl" modifier arms
  // an arbitrary C-<letter>). The strict pattern keeps it injection-safe.
  return NAMED_KEYS.has(k) || /^C-[a-z]$/.test(k);
}

/** Type literal text into the session (no trailing newline). */
export async function sendText(name: string, text: string): Promise<void> {
  const target = toTarget(name);
  // `-l` = literal, `--` stops option parsing so text starting with `-` is safe.
  await tmux(["send-keys", "-t", mainPane(target), "-l", "--", text]);
}

// Pasted screenshots land here (shared temp dir, absolute paths; src/lib/terminal-pastes.ts, which the pastes route
// and the terminal's link provider share). Kept out of any project tree so pastes never clutter a repo. Wiped on reboot.
const PASTE_DIR = PASTES;
const IMAGE_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/**
 * Persist a clipboard image pasted into a terminal and return its ABSOLUTE path.
 * A web terminal can't stream binary into tmux, so the client uploads the image
 * here and then types this path into the pane — a `claude` session there reads
 * the screenshot from it. `mime` must be a supported image type; the filename is
 * derived from the (format-validated) session name so pastes from different
 * terminals don't collide.
 */
export async function saveTerminalImage(
  name: string,
  bytes: Buffer,
  mime: string,
): Promise<string> {
  toTarget(name); // reuse the session-name validation (throws on bad input)
  const ext = IMAGE_EXT[mime];
  if (!ext) throw new Error(`unsupported image type: ${mime}`);
  await mkdir(PASTE_DIR, { recursive: true });
  const safe =
    name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "term";
  const file = join(PASTE_DIR, `${safe}-${Date.now()}.${ext}`);
  await writeFile(file, bytes);
  return file;
}

/** Send a named key (Enter, C-c, arrows, …). */
export async function sendKey(name: string, key: string): Promise<void> {
  if (!isNamedKey(key)) throw new Error(`unsupported key: ${key}`);
  const target = toTarget(name);
  await tmux(["send-keys", "-t", mainPane(target), key]);
}

/** Resize the (detached) window so capture width matches the viewport. */
export async function resizeTerminal(
  name: string,
  cols: number,
  rows: number,
): Promise<void> {
  const target = toTarget(name);
  await tmux([
    "resize-window",
    "-t",
    target,
    "-x",
    String(clamp(cols, 20, 500)),
    "-y",
    String(clamp(rows, 5, 200)),
  ]);
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

// A Codex chief is an interactive terminal. Inspect the cursor before typing
// and address the same pane by id even if the session has since been renamed.
export async function chiefPane(name: string) {
  const pane = mainPane(toTarget(name));
  const [id, command, dead, x, y, selected, accessMode] = (await tmux([
    "display-message", "-p", "-t", pane,
    "#{pane_id}\t#{pane_current_command}\t#{pane_dead}\t#{cursor_x}\t#{cursor_y}\t#{@spiridus-chief-model}\t#{@spiridus-chief-full-access}",
  ])).trimEnd().split("\t");
  if (!/^%\d+$/.test(id) || dead === "1") return null;
  if (command !== "codex") {
    const info = await paneStatus(name);
    return info && !info.dead ? { id, status: info.status, selected, fullAccess: false } : null;
  }
  const screen = await tmux(["capture-pane", "-p", "-t", id]);
  return { id, status: codexComposer(screen, Number(x), Number(y)), selected, fullAccess: accessMode === "1" };
}

export async function notifyCodex(name: string, line: string) {
  const pane = await chiefPane(name);
  if (pane?.status !== "codex-idle") throw new Error("Codex is busy or waiting for input. Check the Chief terminal.");
  if (!line || /[\u0000-\u001f\u007f]/u.test(line)) throw new Error("Invalid notification");
  await tmux(["send-keys", "-t", pane.id, "-l", "--", line]);
  for (let i = 0; i < 10; i++) {
    // Give Codex time to finish processing the input burst before sending Enter.
    await new Promise(resolve => setTimeout(resolve, i === 0 ? 300 : 100));
    const [command, x, y] = (await tmux(["display-message", "-p", "-t", pane.id,
      "#{pane_current_command}\t#{cursor_x}\t#{cursor_y}"])).trim().split("\t");
    if (command !== "codex") break;
    const screen = await tmux(["capture-pane", "-p", "-t", pane.id]);
    if (codexComposer(screen, Number(x), Number(y), line) === "draft") {
      await tmux(["send-keys", "-t", pane.id, "Enter"]);
      return;
    }
  }
  throw new Error("Codex input changed. Check the unsent draft in the Chief terminal.");
}
