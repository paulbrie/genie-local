// Renaming a project (the Rename action, T-147): the rules, pure. What may be renamed to what, the refusals in words,
// which of the box's runs and terminals belong to the project, and what a rename changes and leaves: the preview the
// dialog shows is the same list the rename reports after. The doing part is project-rename-store.ts (the database) and
// project-rename.ts (the folder, the include, the review settings); both take their facts and plan from here.

import path from "node:path";

import { nameProblem, type Line } from "./project-rename-name";
import { runSlug } from "./run-slug";

export { NEW_NAME_RE, nameProblem, type Line } from "./project-rename-name";

/** What is on disk at a path: a real folder, a link, something else, or nothing. */
export type PathKind = "dir" | "link" | "other" | "missing";

/** A tmux pane: its session's name, and the folder its program works in. */
export type Pane = { session: string; path: string };

/** Everything the refusals look at, gathered by the caller. */
export type RenameFacts = {
  /** the project's slug now, and the name asked for */
  oldSlug: string;
  newSlug: string;
  /** the projects root, and the project's path as its row has it */
  root: string;
  projectPath: string;
  /** what is at the project's folder (lstat: a link is `link`), and at the new name's path */
  oldKind: PathKind;
  newKind: PathKind;
  /** a project row with the new name: null for none, else whether it is archived */
  rowTaken: { archived: boolean } | null;
  /** the run slugs of the project's apps that are running (see runningOf) */
  running: string[];
  /** the panes of tmux sessions whose working folder is the project's or inside it */
  panes: Pane[];
};

export const within = (child: string, dir: string): boolean => {
  const rel = path.relative(dir, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** The panes working in `dir` or below it. */
export const panesIn = (panes: Pane[], dir: string): Pane[] => panes.filter((p) => p.path && path.isAbsolute(p.path) && within(p.path, dir));

/** `tmux list-panes -a -F '#{session_name}\t#{pane_current_path}'`'s output as panes. */
export function parsePanes(out: string): Pane[] {
  const list: Pane[] = [];
  for (const line of out.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    list.push({ session: line.slice(0, tab), path: line.slice(tab + 1).trim() });
  }
  return list;
}

/** The terminals (sessions, once each) of some panes, as they are named in the admin. */
export function terminalNames(panes: Pane[], prefix = "admin-"): string[] {
  return [...new Set(panes.map((p) => (prefix && p.session.startsWith(prefix) ? p.session.slice(prefix.length) : p.session)))];
}

/**
 * The running run slugs (`<project>-<app>-<script>`, runner.ts) that belong to the project `slug`. A slug belongs to
 * the (project, app) pair whose prefix is the longest that fits it, so "genie" doesn't claim "genie-local-admin-dev"
 * while a project "genie-local" with an app "admin" exists. `pairs` is every project's apps, the project itself
 * included with `app: ""` for a root app.
 */
export function runningOf(slug: string, running: string[], pairs: { project: string; app: string }[]): string[] {
  const prefixes = pairs.map((p) => ({ project: p.project, prefix: runSlug(p.project, p.app) }));
  const out: string[] = [];
  for (const r of running) {
    let best: { project: string; len: number } | null = null;
    for (const p of prefixes) {
      if ((r === p.prefix || r.startsWith(`${p.prefix}-`)) && (!best || p.prefix.length > best.len)) best = { project: p.project, len: p.prefix.length };
    }
    if (best?.project === slug) out.push(r);
  }
  return out;
}

export type Plan = {
  from: string;
  to: string;
  oldSlug: string;
  newSlug: string;
};

export type Verdict = { ok: true; plan: Plan } | { ok: false; refusals: string[] };

/** Whether the rename may go ahead; every reason it may not, in words (not just the first). */
export function planRename(f: RenameFacts): Verdict {
  const refusals: string[] = [];
  const root = path.resolve(f.root);
  const from = path.resolve(f.projectPath);
  const to = path.join(root, f.newSlug);

  const bad = nameProblem(f.newSlug);
  if (bad) refusals.push(bad);
  if (f.newSlug === f.oldSlug) refusals.push("That is the project's name already.");

  if (from === root || path.dirname(from) !== root) {
    refusals.push(`The project's folder (${f.projectPath}) is not a folder directly in the projects folder${from === root ? " (it is the projects folder itself)" : ""}: it can't be renamed.`);
  } else if (path.basename(from) !== f.oldSlug) {
    refusals.push(`The project's folder is called "${path.basename(from)}", not "${f.oldSlug}": the next scan has to settle that first.`);
  }
  if (f.oldKind === "link") refusals.push("The project's folder is a link: renaming it would move the link, not the project.");
  else if (f.oldKind === "missing") refusals.push("The project's folder isn't on disk.");
  else if (f.oldKind === "other") refusals.push("The project's path is not a folder.");

  if (!bad && f.newSlug !== f.oldSlug) {
    if (f.newKind !== "missing") refusals.push(`A ${f.newKind === "dir" ? "folder" : f.newKind === "link" ? "link" : "file"} called "${f.newSlug}" is already in the projects folder.`);
    if (f.rowTaken) refusals.push(`A project called "${f.newSlug}" is already known to the admin${f.rowTaken.archived ? " (removed from the dashboard, with its tickets kept)" : ""}.`);
  }

  if (f.running.length > 0) refusals.push(`Something of the project is running: ${f.running.join(", ")}. Stop it first (Scripts tab).`);
  if (f.panes.length > 0) {
    const names = terminalNames(f.panes);
    refusals.push(
      `${names.length === 1 ? "A terminal works" : `${names.length} terminals work`} inside the project's folder and would keep the old path: ${names.map((n) => `"${n}"`).join(", ")}. Close ${names.length === 1 ? "it" : "them"} first.`,
    );
  }
  return refusals.length > 0 ? { ok: false, refusals } : { ok: true, plan: { from, to, oldSlug: f.oldSlug, newSlug: f.newSlug } };
}

/** What a rename moves, counted (the database part: project-rename-store.ts `countRows`). */
export type Counts = {
  apps: number;
  tickets: number;
  notes: number;
  threads: number;
  decisions: number;
  mcpTasks: number;
  usageDays: number;
  stars: number;
  reviewRepos: number;
  /** the project's work servers file (.machines/<slug>.json) exists */
  machinesFile: boolean;
};

const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;

/** What the rename does, in lines for the dialog and the report. */
export function changes(p: Plan, c: Counts): Line[] {
  const lines: Line[] = [
    { what: "Folder", how: `${p.from} → ${p.to}` },
    { what: "Project", how: `named "${p.newSlug}" in the admin: its ${n(c.apps, "app")}, ${n(c.tickets, "ticket")} and ${n(c.notes, "note")} stay with it (they are kept by the project's number, not its name)` },
    { what: "Apps' paths", how: "every app's path in the database now starts with the new folder" },
    { what: "Chief of Staff", how: `${n(c.threads, "thread")} and ${n(c.decisions, "decision")} tagged "${p.oldSlug}" are tagged "${p.newSlug}"` },
  ];
  if (c.mcpTasks > 0) lines.push({ what: "Claude connector", how: `${n(c.mcpTasks, "task")} of the project follow the new name` });
  if (c.usageDays > 0) lines.push({ what: "Usage", how: `${n(c.usageDays, "daily usage row")} are counted under the new name` });
  if (c.stars > 0) lines.push({ what: "Stars", how: `${n(c.stars, "star")} stay with it (kept by the project's number)` });
  lines.push({ what: "Nginx", how: `the project's routes become /projects/${p.newSlug}/… (the include is written again and nginx reloaded; the apps' ports stay)` });
  if (c.reviewRepos > 0) lines.push({ what: "Review before push", how: `${n(c.reviewRepos, "repository's setting")} moved to the new path` });
  if (c.machinesFile) lines.push({ what: "Work servers", how: `.machines/${p.oldSlug}.json is renamed to ${p.newSlug}.json` });
  return lines;
}

/** What it leaves as it was, and why: the same in the dialog and the report. */
export function leaves(p: Plan): Line[] {
  return [
    { what: "Run logs", how: `/tmp/projects/${p.oldSlug}-… logs, pids and units keep their old names: they belong to runs, and nothing is running (they are rewritten by the next start under the new name)` },
    { what: "Past reviews", how: `earlier results of review before push still say "${p.oldSlug}", so the project's Review panel doesn't list them` },
    { what: "Apps' own base paths", how: `an app served at /projects/${p.oldSlug} through its own basePath (next.config) must be changed to /projects/${p.newSlug} and rebuilt: the admin doesn't edit a project's files` },
    { what: "Absolute paths in the project", how: `anything inside the folder that wrote its old path down (a Python venv's scripts, a .next build, .env values, git worktrees, a systemd unit or a cron line outside it) is not edited` },
    { what: "Claude's own history", how: `Claude Code keeps each folder's sessions and memory under its path: they stay with the old path (the admin doesn't touch Claude's files)` },
    { what: "Mail address", how: `the project's address with +${p.oldSlug} no longer finds it: +${p.newSlug} does` },
    { what: "Links and bookmarks", how: `/projects/${p.oldSlug}… in the admin and on the live sites no longer exist (they are 404s)` },
  ];
}

// ---- review before push (code-review/index.ts: REVIEW_DIR/config.json, keyed by repo path) --------------------------

export type ReviewConfig = { repos: Record<string, { project: string; settings: unknown }> };

/**
 * The review settings with the project's repos moved to the new folder: a key that is the old folder or below it
 * becomes the same path under the new one, and its `project` the new slug. Returns the config and how many moved.
 */
export function moveReviewRepos(config: ReviewConfig, from: string, to: string, oldSlug: string, newSlug: string): { config: ReviewConfig; moved: number } {
  const repos: ReviewConfig["repos"] = {};
  let moved = 0;
  for (const [repo, entry] of Object.entries(config.repos)) {
    if (path.isAbsolute(repo) && within(repo, from)) {
      repos[path.join(to, path.relative(from, repo))] = { ...entry, project: entry.project === oldSlug ? newSlug : entry.project };
      moved++;
    } else {
      repos[repo] = entry;
    }
  }
  return { config: { ...config, repos }, moved };
}

/** How many repos the config has inside `dir`. */
export const reviewReposIn = (config: ReviewConfig, dir: string): number => Object.keys(config.repos).filter((r) => path.isAbsolute(r) && within(r, dir)).length;
