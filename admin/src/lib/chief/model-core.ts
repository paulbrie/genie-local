import { isModel, MODEL_LABEL } from "../delegate-options";

export function validChiefModel(value: unknown, codex: string[] | null): value is string {
  if (isModel(value)) return true;
  return codex !== null && typeof value === "string" &&
    (value === "codex" || (value.startsWith("codex:") && codex.includes(value.slice(6))));
}

export function chiefModelLabel(value: string) {
  if (isModel(value)) return "Claude " + MODEL_LABEL[value];
  return value === "codex" ? "Codex default" : "Codex " + value.slice(6);
}

// Older installations stored just the model. Never infer permission from a model name.
export function chiefPreference(raw: string) {
  const [model, access] = raw.split("\n");
  const defaultModel = /^(?:codex(?::[a-zA-Z0-9._-]{1,80})?|opus|sonnet|haiku|fable)$/.test(model) ? model : null;
  return { defaultModel, defaultCodexAccess: !!defaultModel && access === "codex-full-access" };
}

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
  if (!lines[y] || footer.length > 3 || y < lines.length - 8) return "codex-input";
  const recent = lines.slice(Math.max(0, y - 5)).join("\n");
  if (/esc to interrupt/i.test(recent)) return "codex-working";
  if (draft !== undefined) {
    const start = lines.slice(0, y + 1).findLastIndex(line => /^› /.test(line));
    const text = start < 0 ? "" : lines.slice(start, y + 1).join("").slice(2);
    return text.replace(/\s/g, "") === draft.replace(/\s/g, "") ? "draft" : "codex-input";
  }
  if (x !== 2 || !/^›(?: Ask Codex to do anything| )?$/.test(lines[y]) || !footer.some(s => /for shortcuts|·|context left/i.test(s))) return "codex-input";
  return "codex-idle";
}
