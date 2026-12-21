import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { addTokens, zeroTokens, type Tokens } from "./core";

export type TaskReading = { name: string; link: string | null; model: string | null; tokens: Tokens | null };
export type ThreadUsage = { tasks: { name: string; models: { model: string; tokens: Tokens }[] }[] };

// Muse's daily aggregate has no task dimension. Read only the exact job's
// counters, never its prompt or log, and never add them to the daily rollup.
async function museReading(root: string, job: string) {
  if (!/^[a-z0-9_-]{1,20}-\d{8}t\d{6}z-[a-f0-9]{7}-[a-f0-9]{4}$/.test(job)) return null;
  try {
    const data = JSON.parse(await readFile(join(root, "jobs", job + ".json"), "utf8"));
    if (![data.tokens_in, data.tokens_out, data.calls].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
    const tokens = { ...zeroTokens(), input: data.tokens_in, output: data.tokens_out, calls: data.calls };
    const meta = await readFile(join(root, "runs", job, "job.json"), "utf8").then(JSON.parse).catch(() => null);
    const model = typeof meta?.model === "string" && meta.model ? "Muse · " + meta.model : "Muse";
    return { tokens, model };
  } catch {
    return null;
  }
}

export async function threadUsage(rows: TaskReading[], root: string): Promise<ThreadUsage> {
  const tasks = new Map<string, Map<string, Tokens>>();
  for (const row of rows) {
    let models = tasks.get(row.name);
    if (!models) tasks.set(row.name, models = new Map());
    const record = row.link?.startsWith("muse-") ? await museReading(root, row.link.slice(5)) : row;
    if (!record?.tokens) continue;
    const model = record.model?.split("@")[0] || "Unknown model";
    models.set(model, addTokens(models.get(model) ?? zeroTokens(), record.tokens));
  }
  return { tasks: Array.from(tasks, ([name, models]) => ({
    name, models: Array.from(models, ([model, tokens]) => ({ model, tokens })),
  })) };
}
