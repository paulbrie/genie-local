import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, delimiter } from "node:path";
import { promisify } from "node:util";

export function listedModels(cache: unknown): string[] {
  if (!cache || typeof cache !== "object" || !("models" in cache) || !Array.isArray(cache.models)) return [];
  const models = new Set<string>();
  for (const m of cache.models) {
    if (m?.visibility === "list" && typeof m.slug === "string" && /^[a-z0-9][a-z0-9._-]{0,79}$/i.test(m.slug)) models.add(m.slug);
  }
  return [...models];
}

// null means no signed-in CLI. A missing catalog still permits the CLI default.
export async function codexModels(): Promise<string[] | null> {
  const home = homedir();
  try {
    await promisify(execFile)("codex", ["login", "status"], {
      timeout: 2500,
      env: { ...process.env, PATH: [process.env.PATH, join(home, ".local/bin")].filter(Boolean).join(delimiter) },
    });
  } catch {
    return null;
  }
  try {
    const file = join(process.env.CODEX_HOME || join(home, ".codex"), "models_cache.json");
    return listedModels(JSON.parse(await readFile(file, "utf8")));
  } catch {
    return [];
  }
}
