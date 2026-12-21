"use client";

import { Coins } from "lucide-react";
import { useEffect, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { addTokens, compactTokens, exactTokens, totalOf, zeroTokens, type Tokens } from "@/lib/usage/core";
import type { ThreadUsage } from "@/lib/usage/thread";
import { call } from "./chat-client";

type Reading = ThreadUsage & { updating: boolean; error: string | null };

function Counts({ tokens }: { tokens: Tokens }) {
  return (
    <dl className="grid grid-cols-2 gap-2 text-xs tabular-nums sm:grid-cols-4">
      {(["input", "output", "cacheRead", "cacheWrite"] as const).map((field, i) => (
        <div key={field}>
          <dt className="text-muted-foreground">{["Input", "Output", "Cache read", "Cache write"][i]}</dt>
          <dd>{exactTokens(tokens[field])}</dd>
        </div>
      ))}
    </dl>
  );
}

export function ThreadTokens({ id }: { id: number }) {
  const [data, setData] = useState<Reading | null>(null);
  const [error, setError] = useState("");
  const [byModel, setByModel] = useState(false);
  useEffect(() => {
    let active = true;
    let pending = false;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      if (document.hidden || pending) return;
      clearTimeout(timer);
      pending = true;
      const r = await call(`/api/chief/usage?thread=${id}`, "GET");
      pending = false;
      if (!active) return;
      if (r.ok && r.json.ready && Array.isArray(r.json.tasks)) {
        setData(r.json as unknown as Reading);
        setError("");
      } else {
        setData(null);
        setError("Usage unavailable");
      }
      timer = setTimeout(read, r.json.updating ? 5000 : 60000);
    };
    void read();
    document.addEventListener("visibilitychange", read);
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [id]);

  const tasks = data?.tasks ?? [];
  const tracked = tasks.filter(task => task.models.length);
  const models = new Map<string, Tokens>();
  const total = zeroTokens();
  for (const task of tracked) {
    for (const row of task.models) {
      addTokens(total, row.tokens);
      models.set(row.model, addTokens(models.get(row.model) ?? zeroTokens(), row.tokens));
    }
  }
  const showModels = byModel && tracked.length > 0;
  const rows = showModels
    ? Array.from(models, ([name, tokens]) => ({ name, tokens, models: [] }))
    : tasks.map(task => ({ ...task, tokens: task.models.reduce((sum, m) => addTokens(sum, m.tokens), zeroTokens()) }));
  return (
    <Dialog>
      <DialogTrigger className="inline-flex cursor-pointer items-center gap-1 rounded text-xs tabular-nums hover:underline" aria-label={`Token usage for T-${id}`}>
        <Coins aria-hidden className="size-3.5" />
        {error || (tracked.length ? compactTokens(totalOf(total)) + " tracked tokens" : "Token usage")}
      </DialogTrigger>
      <DialogContent className="max-h-[85dvh] grid-rows-[auto_minmax(0,1fr)] sm:max-w-xl">
        <div className="grid min-w-0 gap-3">
          <DialogTitle>Token usage · T-{id}</DialogTitle>
          <DialogDescription>
            {error || (!data ? "Reading usage…" : !tasks.length ? "No delegated tasks reported." :
              `${tracked.length} of ${tasks.length} tasks tracked · All time${data.updating ? " · Updating…" : ""}`)}
          </DialogDescription>
          {data?.error && <p role="status">Last update failed. Counts may be incomplete.</p>}
          {tracked.length > 0 && (
            <>
              <div className="grid gap-2 rounded-lg bg-muted p-3">
                <strong className="text-xl tabular-nums">{exactTokens(totalOf(total))} tokens</strong>
                <Counts tokens={total} />
              </div>
              <div className="flex gap-1">
                {["By task", "By model"].map((label, i) =>
                  <button type="button" className="cursor-pointer rounded-md px-3 py-1 text-xs aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                    key={label} aria-pressed={byModel === !!i} onClick={() => setByModel(!!i)}>{label}</button>
                )}
              </div>
            </>
          )}
        </div>
        <div className="min-w-0 overflow-y-auto overscroll-contain [overflow-wrap:anywhere]">
          {rows.map(row => (
            <div key={row.name} className="grid gap-2 border-t py-3">
              <div className="flex justify-between gap-2 font-medium">
                <span>{row.name}</span>
                <span className="shrink-0 tabular-nums">{showModels || row.models.length ? exactTokens(totalOf(row.tokens)) : "Untracked"}</span>
              </div>
              {showModels && <Counts tokens={row.tokens} />}
              {row.models.map(({ model, tokens }) => (
                <div key={model} className="grid gap-1 border-l-2 pl-3">
                  <div className="flex justify-between gap-2 text-xs font-medium">
                    <span>{model}</span><span>{exactTokens(totalOf(tokens))}</span>
                  </div>
                  <Counts tokens={tokens} />
                </div>
              ))}
            </div>
          ))}
          <p className="text-xs text-muted-foreground">Each reported worker is a task. Shared sessions count once under the first linked task. The chief’s own turns and runs without matching records are excluded. Muse counts can include estimates.</p>
        </div>
      </DialogContent>
    </Dialog>
  );
}
