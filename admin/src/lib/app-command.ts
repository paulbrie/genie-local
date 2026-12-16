import "server-only";

import { promises as fs } from "node:fs";
import path from "node:path";

import { COMMAND_SCRIPT, NODE_ENTRIES, proposeRunCommand, STATIC_DIRS, type RunProposal } from "@/lib/app-command-core";
import { PROJECTS_ROOT, readScripts } from "@/lib/signals";

/** An app dir under the projects' root, else null (nothing outside it is read). */
function underProjects(dir: string): string | null {
  const root = path.resolve(PROJECTS_ROOT);
  const resolved = path.resolve(dir);
  const rel = path.relative(root, resolved);
  return rel.startsWith("..") || path.isAbsolute(rel) ? null : resolved;
}

const exists = (p: string) =>
  fs.access(p).then(
    () => true,
    () => false,
  );

export async function hasPackageJson(dir: string): Promise<boolean> {
  const d = underProjects(dir);
  return d !== null && exists(path.join(d, "package.json"));
}

/**
 * The scripts an app runs, name → command: its package.json's, as always; with none, the command set for it
 * (apps.run_command) as COMMAND_SCRIPT. The portal's restart reads package.json only (readScripts), so an outside
 * user never runs a set command.
 */
export async function appScripts(dir: string, runCommand: string | null): Promise<Record<string, string>> {
  if (await hasPackageJson(dir)) return readScripts(dir);
  return runCommand ? { [COMMAND_SCRIPT]: runCommand } : {};
}

/**
 * How to start one of an app's scripts: `npm run <script>` (command null), or the set command. Throws when the app has
 * no such script.
 */
export async function scriptToRun(
  target: { path: string; projectSlug: string; appSlug: string; runCommand: string | null },
  script: string,
): Promise<{ script: string; command: string | null }> {
  if (await hasPackageJson(target.path)) {
    if (script in (await readScripts(target.path))) return { script, command: null };
  } else if (script === COMMAND_SCRIPT && target.runCommand) {
    return { script, command: target.runCommand };
  }
  throw new Error(`No "${script}" script in ${target.projectSlug}/${target.appSlug}`);
}

const TEXT_BYTES = 64 * 1024;

async function headText(file: string): Promise<string> {
  const h = await fs.open(file, "r");
  try {
    const buf = Buffer.alloc(TEXT_BYTES);
    const { bytesRead } = await h.read(buf, 0, TEXT_BYTES, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await h.close();
  }
}

/** What the admin proposes to run an app with no package.json, from its folder (app-command-core.ts); null if nothing. */
export async function detectRunCommand(dir: string): Promise<RunProposal | null> {
  const d = underProjects(dir);
  if (!d) return null;
  const entries = await fs.readdir(d, { withFileTypes: true }).catch(() => []);
  const files = entries.filter((e) => e.isFile()).map((e) => e.name);
  const indexDirs: string[] = [];
  for (const sub of STATIC_DIRS) {
    if (await exists(path.join(d, sub, "index.html"))) indexDirs.push(sub);
  }
  const texts: Record<string, string> = {};
  for (const name of NODE_ENTRIES) {
    if (files.includes(name)) texts[name] = await headText(path.join(d, name)).catch(() => "");
  }
  return proposeRunCommand({ files, indexDirs, texts });
}
