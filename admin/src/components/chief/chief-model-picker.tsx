"use client";

import { ChevronDown } from "lucide-react";
import { useContext, useState } from "react";
import { toast } from "sonner";
import { carryRename, refreshTerminals } from "@/components/terminal-dock";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import type { ChiefView } from "@/lib/chief/api";
import { chiefModelLabel, validChiefModel } from "@/lib/chief/model-core";
import { aliasOptionLabel, CLAUDE_VERSIONS, isClaudeVersion } from "@/lib/chief/claude-versions";
import { MODEL_LABEL, MODELS } from "@/lib/delegate-options";
import { call, errorOf } from "./chat-client";
import { CodexModels } from "./worker-picker";

export function ChiefModelPicker({ chief, reload }: { chief: ChiefView; reload: () => void }) {
  const codex = useContext(CodexModels);
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState("");
  const [fullAccess, setFullAccess] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const saved = chief.defaultModel;
  const codexChoice = choice.startsWith("codex");
  const rememberedAccess = !!chief.defaultCodexAccess || !!chief.fullAccess;
  const active = chief.selectedModel ? chiefModelLabel(chief.selectedModel)
    : chief.model || (chief.status?.startsWith("claude") ? "Claude" : chief.status?.startsWith("codex") ? "Codex" : "None");
  const apply = async () => {
    setBusy(true);
    setError("");
    try {
      const r = await call("/api/chief/model", "POST", { model: choice, fullAccess: codexChoice && fullAccess });
      if (!r.ok) return setError(errorOf(r));
      for (const change of r.json.renamed as { from: string; to: string }[]) carryRename(change.from, change.to);
      void refreshTerminals();
      toast.success(`Chief model set to ${chiefModelLabel(choice)}`);
      setOpen(false);
    } finally {
      setBusy(false);
      reload();
    }
  };
  return (
    <Dialog open={open} onOpenChange={next => {
      if (busy) return;
      if (next) {
        setFullAccess(rememberedAccess);
        setChoice(validChiefModel(saved, codex) ? saved : "");
        setError("");
      }
      setOpen(next);
    }}>
      <DialogTrigger
        render={<Button size="sm" variant="outline" />}
        aria-label={`Chief model · ${active}`}
        title={`Chief model · ${active}`}
      >
        <span className="max-w-[min(48vw,16rem)] truncate">{active === "None" ? "Chief model" : active}</span>
        <ChevronDown aria-hidden />
      </DialogTrigger>
      <DialogContent>
        <DialogTitle>Default Chief model</DialogTitle>
        <DialogDescription>
          This setting applies to all threads and everyone on this server. Worker choices stay separate.
        </DialogDescription>
        <div className="text-sm">
          <p>Active · {active}{chief.selectedModel && isClaudeVersion(chief.selectedModel) ? ` (${chief.selectedModel})` : ""}</p>
          <p>Default · {saved ? chiefModelLabel(saved) : "No preference saved"}</p>
        </div>
        <label className="grid gap-1">
          Chief of Staff model
          <select className="h-9 w-full rounded-md border bg-background px-2 text-foreground"
            disabled={busy} value={choice} onChange={event => setChoice(event.target.value)}>
            <option value="" disabled>Choose a model</option>
            <optgroup label="Claude">
              {CLAUDE_VERSIONS.map(m => <option key={m.id} value={m.id}>{m.label} ({m.id})</option>)}
              {MODELS.map(m => <option key={m} value={m}>{aliasOptionLabel(m, MODEL_LABEL[m])}</option>)}
            </optgroup>
            {codex && <optgroup label="Codex">
              <option value="codex">Codex default</option>
              {codex.map(m => <option key={m} value={"codex:" + m}>{m}</option>)}
            </optgroup>}
          </select>
        </label>
        {codexChoice && (
          <label className="flex items-start gap-2 rounded-md border p-3 text-sm">
            <input type="checkbox" className="mt-1" checked={fullAccess} disabled={busy}
              onChange={event => setFullAccess(event.target.checked)} />
            <span>
              <strong>Full server access without command prompts</strong>
              <span className="mt-1 block text-xs text-muted-foreground">
                Remembered for all Codex Chiefs on this server until you turn it off and save. Codex can read secrets, change files
                and run commands as the server account without asking. Only enable if you trust everyone
                who can send the Chief messages. Previous terminals retain their permissions.
              </span>
            </span>
          </label>
        )}
        {!codex && <p>Sign in to Codex on this server and reload to see Codex models.</p>}
        <p className="text-xs text-muted-foreground">
          Switching starts a fresh terminal. Existing threads stay on the page. The previous terminal stays open with its own context and any work in progress. Check the new terminal for permission prompts.
        </p>
        {error && <p role="alert">{error}</p>}
        <Button disabled={busy || !choice || (choice === saved && choice === chief.selectedModel && (!codexChoice || (fullAccess === !!chief.fullAccess && fullAccess === !!chief.defaultCodexAccess)) && !!chief.status?.includes("-"))} onClick={() => void apply()}>
          {busy ? "Starting…" : chief.name ? "Save and switch Chief" : "Save and start Chief"}
        </Button>
      </DialogContent>
    </Dialog>
  );
}
