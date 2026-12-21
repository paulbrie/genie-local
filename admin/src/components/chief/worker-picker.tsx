"use client";

import { createContext, useContext, useState } from "react";
import { CHAT_LIMITS } from "@/lib/chief/chat-core";

export const CodexModels = createContext<string[] | null>(null);

export function WorkerOptions({ value, children }: { value: string[] | null; children: React.ReactNode }) {
  return <CodexModels.Provider value={value}>{children}</CodexModels.Provider>;
}

// The chief reads the stored message via chat unread. Keep the choice visible in
// that message, scoped to this draft, with no executable command in the UI.
export function useWorkerPicker(key: string, disabled: boolean) {
  const models = useContext(CodexModels);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const value = choices[key] ?? "";
  const choose = (model: string) => setChoices(previous => ({ ...previous, [key]: model }));
  const suffix = value ? `[Worker model for this request: ${value}]` : "";
  return {
    message: (body: string) => [body, suffix].filter(Boolean).join("\n\n"),
    limit: CHAT_LIMITS.body - (suffix ? suffix.length + 2 : 0),
    reset: () => choose(""),
    picker: (
      <label className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
        Worker
        <select className="max-w-40 min-w-0 rounded border bg-background px-1 py-1 text-foreground"
          disabled={disabled} value={value} onChange={event => choose(event.target.value)}>
          <option value="">Auto · Muse first</option>
          <option>Claude Sonnet</option>
          <option>Claude Opus</option>
          {models && (
            <optgroup label="Codex">
              <option value="Codex">Codex default</option>
              {models.map(model => <option key={model} value={`Codex ${model}`}>{model}</option>)}
            </optgroup>
          )}
        </select>
      </label>
    ),
  };
}
