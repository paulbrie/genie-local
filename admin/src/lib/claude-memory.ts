// Claude Code's memory, out of the locked ~/.claude (claude-memory-core.ts says why), and the repo's .mcp.json servers
// approved for every session: run once as the admin starts (src/instrumentation.ts), so every instance gets them on
// its next deploy. No "server-only" import, so its test can run under node.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { withLocalGenie, withMcpApproval, withMemoryEnv } from "@/lib/claude-memory-core";

/** The repo, whose .mcp.json names the servers every session on the box gets (as src/lib/admin-update.ts). */
const REPO = process.env.ADMIN_REPO || "/opt/project";

/** ~/.claude/settings.json edited by `edit` (see editJson). */
const editSettings = <T extends { text: string; changed: boolean }>(home: string, edit: (text: string | null) => T | { error: string }) =>
  editJson(path.join(home, ".claude", "settings.json"), 0o644, edit);

/**
 * Points the user's Claude sessions at `base` for their memory (~/.claude/settings.json's env; one set already is kept)
 * and copies each project's memory from ~/.claude over to it, once: a project with memory there already is left as it
 * is, and nothing in ~/.claude is touched but the settings. Sessions running now keep the old place until they restart.
 */
export async function ensureClaudeMemory(home = os.homedir(), base = path.join(home, "claude-memory")): Promise<{ base: string; set: boolean; copied: string[] }> {
  const next = await editSettings(home, (text) => withMemoryEnv(text, base));
  // (its own: memories are as private as the sessions that wrote them)
  await fs.mkdir(path.join(next.base, "projects"), { recursive: true, mode: 0o700 });
  await fs.chmod(next.base, 0o700).catch(() => {});

  const copied: string[] = [];
  const old = path.join(home, ".claude", "projects");
  if (path.resolve(next.base) !== path.join(home, ".claude")) {
    for (const project of await fs.readdir(old).catch(() => [] as string[])) {
      const from = path.join(old, project, "memory");
      const to = path.join(next.base, "projects", project, "memory");
      if (!(await fs.readdir(from).catch(() => [])).length) continue;
      if ((await fs.readdir(to).catch(() => [])).length) continue;
      await fs.cp(from, to, { recursive: true, force: false, errorOnExist: false });
      copied.push(project);
    }
  }
  return { base: next.base, set: next.changed, copied };
}

/**
 * `file` edited by `edit` (its text, null when there is none → the new text, or `error` to leave it as it is), written
 * whole through a rename, its mode kept (`mode` for a new one). Returns `edit`'s result.
 */
async function editJson<T extends { text: string; changed: boolean }>(file: string, mode: number, edit: (text: string | null) => T | { error: string }): Promise<T> {
  const text = await fs.readFile(file, "utf8").catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  const next = edit(text);
  if ("error" in next) throw new Error(`${file} left as it is: ${next.error}`);
  if (next.changed) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, next.text, { mode: text === null ? mode : (await fs.stat(file)).mode & 0o777 });
    await fs.rename(tmp, file);
  }
  return next;
}

/**
 * The repo's .mcp.json with local-genie in it (added when it's missing, the rest kept: claude-memory-core.ts says
 * when that happens), and its servers (local-genie, the genie-* ones deploy/install.sh writes) approved by name in the
 * user's Claude settings, so a session anywhere on the box loads them without the dialog that asks: the CLI finds that
 * file from every project folder under the repo, and an agent the admin starts has nobody to answer it (on a box
 * installed afresh, the approval used to be whoever first opened a terminal and said yes). Returns whether local-genie
 * was added and the names newly approved.
 */
export async function ensureMcpApproval(home = os.homedir(), repo = REPO): Promise<{ registered: boolean; added: string[] }> {
  const mcpFile = path.join(repo, ".mcp.json");
  // (0600: the file holds the genie-* servers' token, as install.sh writes it)
  const { changed: registered, text } = await editJson(mcpFile, 0o600, (t) => withLocalGenie(t, path.join(repo, "tools", "local-genie-mcp", "server.mjs")));
  const names = Object.keys((JSON.parse(text) as { mcpServers: Record<string, unknown> }).mcpServers);
  return { registered, added: (await editSettings(home, (t) => withMcpApproval(t, names))).added };
}
