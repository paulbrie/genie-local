// Words the Servers tab uses on both sides (servers-core.ts on the server, servers-panel.tsx in the browser): pure and
// tested, with nothing that would weigh on the page's bundle.

/** Plain time spans: "45 s", "12 min", "3 h 05 min", "2 days". */
export function span(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 90) return `${s} s`;
  if (s < 90 * 60) return `${Math.round(s / 60)} min`;
  if (s < 48 * 3600) return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")} min`;
  return `${Math.floor(s / 86400)} days`;
}

/** A model's family, as the Agents overlay colours them (Fable, Opus, Sonnet, Haiku), Codex, or null when unknown. */
export function modelMark(kind: string | null, model: string | null): { family: "fable" | "opus" | "sonnet" | "haiku" | "codex" | "other"; label: string } | null {
  const m = (model ?? "").toLowerCase();
  const named = (family: "fable" | "opus" | "sonnet" | "haiku", label: string) => ({ family, label });
  if (m.includes("fable")) return named("fable", "Fable");
  if (m.includes("opus")) return named("opus", "Opus");
  if (m.includes("sonnet")) return named("sonnet", "Sonnet");
  if (m.includes("haiku")) return named("haiku", "Haiku");
  if (kind === "codex") return { family: "codex", label: model ? `Codex · ${model.slice(0, 24)}` : "Codex" };
  if (model) return { family: "other", label: model.slice(0, 24) };
  return kind === "claude" ? { family: "other", label: "Claude" } : null;
}

/** "Claude Code", "Codex", "a shell" for the kind of agent a job was started from. */
export function agentKindWords(kind: string | null): string | null {
  return kind === "claude" ? "Claude Code" : kind === "codex" ? "Codex" : kind === "shell" ? "a shell" : null;
}
