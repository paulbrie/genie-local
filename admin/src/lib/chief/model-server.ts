import "server-only";

import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { chiefOf } from "@/lib/chief-of-staff";
import { inTurn, setChiefOfStaff, typeBrief } from "@/lib/task-delegate";
import { chiefPane, chiefSessions, createTerminalRunning, notifyCodex } from "@/lib/terminals";
import { codexModels } from "./codex-models";
import { chiefPreference, claudeChiefArgs, codexChiefArgs, isClaudeChoice, validChiefModel } from "./model-core";

const directory = join(homedir(), ".local", "state", "spiridush");
const preference = join(directory, "chief-model");
const repo = process.env.ADMIN_REPO || "/opt/project";
const skill = join(repo, ".claude/skills/chief-of-staff/SKILL.md");
const role = `Act as Chief of Staff. Follow ${skill} and reply through the admin cos CLI. `;

export async function savedChiefPreference() {
  const value = await readFile(preference, "utf8").catch(() => "");
  return chiefPreference(value);
}

// Serialize changes with delivery across Next's route bundles. Re-resolve
// the holder after waiting since a switch can rename both terminals.
const lock = "chief:model:delivery";
export function tellChief(line: string) {
  return inTurn(lock, async () => {
    const name = chiefOf(await chiefSessions());
    if (!name) throw new Error("No Chief of Staff terminal");
    return inTurn(name, async () => {
      const pane = await chiefPane(name);
      if (pane?.status.startsWith("codex-")) return notifyCodex(name, role + line);
      return typeBrief(name, pane?.selected ? role + line : line);
    });
  });
}

export async function switchChiefModel(value: unknown, requestedAccess?: boolean) {
  const codex = isClaudeChoice(value) ? null : await codexModels();
  if (!validChiefModel(value, codex)) throw new Error("Choose an available Chief model. Reload to refresh the Codex list.");
  if (requestedAccess && isClaudeChoice(value)) throw new Error("Full access requires Codex.");
  return inTurn(lock, async () => {
    const current = chiefOf(await chiefSessions());
    const previous = current ? await chiefPane(current) : null;
    const saved = await savedChiefPreference();
    const remembered = saved.defaultCodexAccess || !!previous?.fullAccess;
    const codexAccess = isClaudeChoice(value) ? remembered : requestedAccess ?? remembered;
    const fullAccess = !isClaudeChoice(value) && codexAccess;
    if (previous?.selected === value && !!previous.fullAccess === fullAccess && previous.status.includes("-")) {
      await save(value, codexAccess);
      return { renamed: [], chief: current };
    }
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const name = "Chief " + randomUUID().slice(0, 8);
    const claude = isClaudeChoice(value);
    const cli = claude ? "claude" : "codex";
    const local = join(homedir(), ".local", "bin", cli);
    const binary = await access(local).then(() => local, () => cli);
    const command = claude ? [binary, ...claudeChiefArgs(value, name)]
      : [binary, ...codexChiefArgs(value, fullAccess)];
    await createTerminalRunning(name, target => [
      "new-session", "-d", "-s", target, "-x", "200", "-y", "50", "-c", repo, ...command,
      ";", "set-option", "-t", target, "@spiridus-chief-model", value,
      ";", "set-option", "-t", target, "@spiridus-chief-full-access", fullAccess ? "1" : "0",
      ";", "set-option", "-t", target, "mouse", "on",
    ]);
    // Keep the existing chief until the new CLI is running. Login or trust
    // prompts stay in the new terminal for the admin to resolve.
    let ready = false;
    for (let i = 0; i < 20; i++) {
      await new Promise(resolve => setTimeout(resolve, 250));
      const pane = await chiefPane(name).catch(() => null);
      if (pane?.status.startsWith(claude ? "claude-" : "codex-")) {
        ready = true;
        break;
      }
    }
    if (!ready) throw new Error(`Could not start ${cli}. Check terminal "${name}" and the server login.`);
    const changed = await setChiefOfStaff(name, true);
    if (changed.error) throw new Error(changed.error);
    await save(value, codexAccess);
    return changed;
  });
}

async function save(value: string, codexAccess: boolean) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const tmp = preference + "." + randomUUID();
  await writeFile(tmp, codexAccess ? value + "\ncodex-full-access" : value, { mode: 0o600 });
  await rename(tmp, preference);
}
