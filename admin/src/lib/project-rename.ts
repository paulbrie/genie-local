import "server-only";

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { db, pool } from "@/db";
import { cleanEnv } from "@/lib/clean-env.mjs";
import { moveReviewConfig, reviewConfigCounts } from "@/lib/code-review";
import { MACHINES_DIR } from "@/lib/servers";
import { applyNginx } from "@/lib/nginx";
import {
  changes,
  leaves,
  panesIn,
  parsePanes,
  planRename,
  runningOf,
  type Counts,
  type Line,
  type Pane,
  type PathKind,
  type Plan,
  type RenameFacts,
} from "@/lib/project-rename-core";
import { allPairs, countRows, errorText, projectRow, renameRows } from "@/lib/project-rename-store";
import { listRunningSlugs } from "@/lib/runner";
import { ScanBusy, tryScanLock } from "@/lib/scan-lock";
import { PROJECTS_ROOT } from "@/lib/signals";

const pexec = promisify(execFile);

async function kindOf(p: string): Promise<PathKind> {
  const st = await fs.lstat(p).catch(() => null);
  return !st ? "missing" : st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : "other";
}

/** Every tmux pane on the box (any session) with its program's working folder; none when there is no tmux server. */
async function allPanes(): Promise<Pane[]> {
  try {
    const { stdout } = await pexec("tmux", ["list-panes", "-a", "-F", "#{session_name}\t#{pane_current_path}"], {
      env: cleanEnv(),
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return parsePanes(stdout);
  } catch (e) {
    const msg = `${(e as { stderr?: string }).stderr ?? ""}${(e as Error).message ?? ""}`;
    if (/no server running|no such file|error connecting|ENOENT/i.test(msg)) return [];
    throw e;
  }
}

async function factsOf(oldSlug: string, newSlug: string): Promise<{ facts: RenameFacts; id: number | null }> {
  const root = path.resolve(PROJECTS_ROOT);
  const row = await projectRow(db, oldSlug);
  const projectPath = row?.path ?? path.join(root, oldSlug);
  const [oldKind, newKind, taken, running, pairs, panes] = await Promise.all([
    kindOf(projectPath),
    kindOf(path.join(root, newSlug)),
    projectRow(db, newSlug),
    listRunningSlugs().catch(() => [] as string[]),
    allPairs(db),
    allPanes(),
  ]);
  return {
    id: row?.id ?? null,
    facts: {
      oldSlug,
      newSlug,
      root,
      projectPath,
      oldKind,
      newKind,
      rowTaken: taken ? { archived: taken.archived } : null,
      running: runningOf(oldSlug, running, pairs),
      panes: panesIn(panes, projectPath),
    },
  };
}

export type RenamePreview =
  | { ok: true; from: string; to: string; changes: Line[]; leaves: Line[]; counts: Counts }
  | { ok: false; refusals: string[]; notFound?: boolean };

async function countsOf(oldSlug: string, plan: Plan): Promise<Counts> {
  const [rows, review, machines] = await Promise.all([
    countRows(db, oldSlug),
    reviewConfigCounts(plan.from),
    fs.stat(path.join(MACHINES_DIR, `${oldSlug}.json`)).then(() => true, () => false),
  ]);
  return { ...rows, reviewRepos: review, machinesFile: machines };
}

/** What renaming `oldSlug` to `newSlug` would do, or why it can't (nothing is changed). */
export async function previewRename(oldSlug: string, newSlug: string): Promise<RenamePreview> {
  const { facts, id } = await factsOf(oldSlug, newSlug);
  if (id === null) return { ok: false, refusals: [`No project called "${oldSlug}".`], notFound: true };
  const v = planRename(facts);
  if (!v.ok) return { ok: false, refusals: v.refusals };
  const counts = await countsOf(oldSlug, v.plan);
  return { ok: true, from: v.plan.from, to: v.plan.to, changes: changes(v.plan, counts), leaves: leaves(v.plan), counts };
}

export type RenameReport = { ok: true; slug: string; changed: Line[]; left: Line[]; warnings: string[] } | { ok: false; refusals: string[]; notFound?: boolean; error?: string };

/**
 * Renames the project: the rows and the folder together (project-rename-store.ts), then what follows them: the review
 * settings' paths, the work servers' file, the projects' nginx include. Those can fail without undoing the rename (the
 * project is renamed, and a warning says what to do): the include is the only one that may, and the next start of the
 * admin writes it again (syncProjectsConf).
 */
export async function renameProject(oldSlug: string, newSlug: string): Promise<RenameReport> {
  // (no scan runs from the checks to the commit and the folder's move: scan-lock.ts; one that does is a refusal)
  type Early = { ok: false; refusals: string[]; notFound?: boolean; error?: string };
  let early: Early | null = null;
  let plan!: Plan;
  let before!: Counts;
  let done!: Awaited<ReturnType<typeof renameRows>>;
  let strayRow = false;
  try {
    await tryScanLock(pool, async () => {
      const { facts, id } = await factsOf(oldSlug, newSlug);
      if (id === null) return void (early = { ok: false, refusals: [`No project called "${oldSlug}".`], notFound: true });
      const v = planRename(facts);
      if (!v.ok) return void (early = { ok: false, refusals: v.refusals });
      plan = v.plan;
      before = await countsOf(oldSlug, plan);
      try {
        done = await renameRows(db, { oldSlug, newSlug, from: plan.from, to: plan.to }, {
          rename: () => fs.rename(plan.from, plan.to),
          undo: () => fs.rename(plan.to, plan.from),
        });
      } catch (e) {
        // (EXDEV, EACCES, ENOTEMPTY, the database: nothing was changed, or the folder is back)
        early = { ok: false, refusals: [], error: `Nothing was renamed: ${errorText(e)}` };
        return;
      }
      // (a scan of an admin without the lock, an older dev one, may have made a row of the old name meanwhile)
      strayRow = (await projectRow(db, oldSlug)) !== null;
    });
  } catch (e) {
    if (e instanceof ScanBusy) return { ok: false, refusals: [e.message] };
    throw e;
  }
  if (early) return early;

  const warnings: string[] = [];
  if (strayRow) warnings.push(`A project row called "${oldSlug}" was made while the rename ran (a scan with no lock, probably the dev admin's, saw the folder before it moved). It is empty and has no folder: remove it from the dashboard (Delete) once you have looked at it.`);
  const changed: Line[] = [
    { what: "Folder", how: `${plan.from} → ${plan.to}` },
    { what: "Project", how: `"${oldSlug}" is now "${newSlug}" (${done.apps} app path${done.apps === 1 ? "" : "s"} updated; its ${before.tickets} ticket${before.tickets === 1 ? "" : "s"}, ${before.notes} note${before.notes === 1 ? "" : "s"} and ${before.stars} star${before.stars === 1 ? "" : "s"} are the same rows)` },
    { what: "Chief of Staff", how: `${done.chiefThreads} thread${done.chiefThreads === 1 ? "" : "s"} and ${done.chiefDecisions} decision${done.chiefDecisions === 1 ? "" : "s"} retagged` },
  ];
  if (done.mcpTasks > 0) changed.push({ what: "Claude connector", how: `${done.mcpTasks} task${done.mcpTasks === 1 ? "" : "s"} retagged` });
  if (done.usageDays > 0) changed.push({ what: "Usage", how: `${done.usageDays} daily usage row${done.usageDays === 1 ? "" : "s"} retagged` });

  try {
    const moved = await moveReviewConfig(plan.from, plan.to, oldSlug, newSlug);
    if (moved > 0) changed.push({ what: "Review before push", how: `${moved} repositor${moved === 1 ? "y's" : "ies'"} setting moved to the new path` });
  } catch (e) {
    warnings.push(`The review settings were not moved (${e instanceof Error ? e.message : String(e)}): open the project's Access tab and save them again.`);
  }

  if (before.machinesFile) {
    const a = path.join(MACHINES_DIR, `${oldSlug}.json`);
    const b = path.join(MACHINES_DIR, `${newSlug}.json`);
    try {
      if (await fs.stat(b).then(() => true, () => false)) throw new Error(`${newSlug}.json is already there`);
      await fs.rename(a, b);
      changed.push({ what: "Work servers", how: `.machines/${oldSlug}.json renamed to ${newSlug}.json` });
    } catch (e) {
      warnings.push(`The work servers' file was not renamed (${e instanceof Error ? e.message : String(e)}): rename ${a} to ${b} by hand.`);
    }
  }

  try {
    const r = await applyNginx();
    if (r.ok) changed.push({ what: "Nginx", how: `the include is written again: /projects/${newSlug}/… (${r.message.split("\n")[0]})` });
    else warnings.push(`Nginx did not take the new routes (${r.message}${r.rolledBack ? "; the previous include was put back" : ""}): the apps' public addresses still have the old name until Nginx → Apply is run.`);
  } catch (e) {
    warnings.push(`Nginx was not told (${e instanceof Error ? e.message : String(e)}): the apps' public addresses still have the old name until Nginx → Apply is run.`);
  }

  return { ok: true, slug: newSlug, changed, left: leaves(plan), warnings };
}
