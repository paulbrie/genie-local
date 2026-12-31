import { isModel, MODEL_LABEL } from "../delegate-options";
import { claudeVersionLabel, isClaudeVersion } from "./claude-versions";

/** An alias or a listed version: what `claude --model` may get for the Chief. */
export const isClaudeChoice = (v: unknown): v is string => isModel(v) || isClaudeVersion(v);

export function validChiefModel(value: unknown, codex: string[] | null): value is string {
  if (isClaudeChoice(value)) return true;
  return codex !== null && typeof value === "string" &&
    (value === "codex" || (value.startsWith("codex:") && codex.includes(value.slice(6))));
}

export function chiefModelLabel(value: string) {
  if (isClaudeVersion(value)) return claudeVersionLabel(value);
  if (isModel(value)) return "Claude " + MODEL_LABEL[value];
  return value === "codex" ? "Codex default" : "Codex " + value.slice(6);
}

// Older installations stored just the model. Never infer permission from a model name.
export function chiefPreference(raw: string) {
  const [model, access] = raw.split("\n");
  const defaultModel = /^(?:codex(?::[a-zA-Z0-9._-]{1,80})?)$/.test(model) || isClaudeChoice(model) ? model : null;
  return { defaultModel, defaultCodexAccess: !!defaultModel && access === "codex-full-access" };
}

/** The claude command line after the binary. */
export const claudeChiefArgs = (model: string, name: string) => ["--model", model, "-n", name];

export function codexChiefArgs(model: string, fullAccess: boolean) {
  const args = model === "codex" ? [] : ["--model", model.slice(6)];
  if (fullAccess) args.push("--sandbox", "danger-full-access", "--ask-for-approval", "never");
  return args;
}

// Only the composer at the cursor matters. An earlier turn may contain a
// prompt, an old "esc to interrupt" footer, or a quote of the delivery line.
export function codexComposer(screen: string, x: number, y: number, draft?: string) {
  const lines = screen.split("\n");
  const footer = lines.slice(y + 1).filter(line => line.trim());
  if (lines[y] === undefined || footer.length > 3 || y < lines.length - 8) return "codex-input";
  // tmux trims the two spaces before the cursor on a blank final composer row.
  // Only accept that row while verifying our own paste, directly above the divider.
  const blank = !lines[y].trim();
  if (blank && (!draft || x !== 2 || !lines[y - 1]?.trim() || !/^─+$/u.test(lines[y + 1]?.trim() ?? ""))) {
    return "codex-input";
  }
  const recent = lines.slice(Math.max(0, y - 5)).join("\n");
  if (/esc to interrupt/i.test(recent)) return "codex-working";
  if (draft !== undefined) {
    const start = lines.slice(0, y + 1).findLastIndex(line => /^› /.test(line));
    if (start < 0 || !draft) return "codex-input";
    // A soft wrap can consume a space or split a word. Keep spaces inside each row intact.
    let rest = draft;
    for (const row of lines.slice(start, blank ? y : y + 1)) {
      const part = row.trim().replace(/^› /, "");
      if (!part || !rest.startsWith(part)) return "codex-input";
      rest = rest.slice(part.length).trimStart();
    }
    return rest ? "codex-input" : "draft";
  }
  if (x !== 2 || !/^›(?: Ask Codex to do anything| )?$/.test(lines[y]) || !footer.some(s => /for shortcuts|·|context left/i.test(s))) return "codex-input";
  return "codex-idle";
}
