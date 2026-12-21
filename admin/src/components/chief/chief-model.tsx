import { Bot, Crown, Sparkle, SquareTerminal } from "lucide-react";
import type { ChiefView } from "@/lib/chief/api";
import { chiefModelLabel } from "@/lib/chief/model-core";
import { claudeFamily } from "@/lib/usage/core";

export function chiefLabel(chief: ChiefView, closed: boolean) {
  if (closed) return "Chief of Staff · historical model unknown";
  if (chief.status?.startsWith("codex-")) return "Chief of Staff · " + (chief.selectedModel ? chiefModelLabel(chief.selectedModel) : "Codex");
  if (!chief.status?.startsWith("claude")) return "Chief of Staff · model unavailable";
  if (!chief.model && chief.selectedModel) return "Chief of Staff · " + chiefModelLabel(chief.selectedModel);
  return "Chief of Staff · " + (chief.model ? "latest session model " + chief.model : "Claude");
}

export function ChiefModel({ chief, closed = false }: { chief: ChiefView; closed?: boolean }) {
  const label = chiefLabel(chief, closed);
  const known = !closed && chief.status?.startsWith("claude");
  const family = claudeFamily(chief.model ?? chief.selectedModel ?? "");
  if (!closed && chief.status?.startsWith("codex-")) {
    return <span role="img" aria-label={label} title={label} className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
      <SquareTerminal aria-hidden className="size-4" />Codex
    </span>;
  }
  return (
    <span role="img" aria-label={label} title={label} className="inline-flex shrink-0 items-center gap-1 align-middle text-[11px] font-medium text-muted-foreground">
      {known ? (
        <>
          <ClaudeMark />
          <span className="capitalize">{family === "other" ? "Claude" : family}</span>
        </>
      ) : <Crown aria-hidden className="size-3.5" />}
    </span>
  );
}


function ClaudeMark() {
  return (
    <svg aria-hidden className="size-4 text-[#c25432] dark:text-[#ed9879]" viewBox="0 0 32 32" fill="currentColor">
      {Array.from({ length: 12 }, (_, i) => (
        <path key={i} d="M14 16 14.5 2 17 1 18 16Z" transform={`rotate(${i * 30 + 8} 16 16)`} />
      ))}
      <circle cx="16" cy="16" r="4" />
    </svg>
  );
}

export function WorkerMark({ model, label }: { model: string | null; label: string }) {
  const name = model ?? "";
  const Mark = /muse|glimmer/i.test(name) ? Sparkle
    : /codex|gpt/i.test(name) ? SquareTerminal
    : /claude|sonnet|opus|haiku|fable/i.test(name) ? ClaudeMark : Bot;
  return (
    <span role="img" aria-label={label} title={label} className="inline-flex shrink-0">
      <Mark aria-hidden className="size-4" />
    </span>
  );
}
