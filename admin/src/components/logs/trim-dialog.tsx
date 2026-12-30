"use client";

// A trim of the server's logs (#971): the helper's dry run first, its list shown, then the run on a confirmation
// (POST /api/logs/server/trim, src/lib/logs-trim.ts). The journal's asks first what to keep.

import { AlertTriangle, Check, Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { BASE_PATH } from "@/lib/config";
import { formatBytes } from "@/lib/format";
import { KEEP_REASONS, parseTrimRequest, type TrimLine, type TrimOutput } from "@/lib/server-logs-core";

export type TrimAsk = { action: "journal-vacuum" } | { action: "delete-rotated"; paths: string[] } | { action: "truncate"; path: string };

type Phase = "choose" | "checking" | "review" | "running" | "done" | "failed";
type Answer = { ok: boolean; output?: TrimOutput; confirmId?: string | null; error?: string; sudoRefused?: boolean };

const LIST_MAX = 12;

export function TrimDialog({
  ask,
  root,
  floorDays,
  journalLimit,
  install,
  onClose,
  onDone,
}: {
  ask: TrimAsk;
  root: string;
  floorDays: number;
  /** journald's own limit, as it last said it ("4.0G"), for the journal's form */
  journalLimit: string | null;
  install: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [phase, setPhase] = useState<Phase>(ask.action === "journal-vacuum" ? "choose" : "checking");
  const [keepDays, setKeepDays] = useState(String(floorDays));
  const [maxSize, setMaxSize] = useState("");
  const [dry, setDry] = useState<Answer | null>(null);
  const [done, setDone] = useState<Answer | null>(null);
  const [error, setError] = useState<{ text: string; sudoRefused: boolean } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const body = useCallback(() => {
    if (ask.action === "journal-vacuum") return { action: ask.action, keepDays: keepDays.trim() ? Number(keepDays) : null, maxSize: maxSize.trim() || null };
    return ask;
  }, [ask, keepDays, maxSize]);

  const post = useCallback(async (payload: object): Promise<Answer> => {
    try {
      const res = await fetch(`${BASE_PATH}/api/logs/server/trim`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      const json = (await res.json().catch(() => ({}))) as Answer;
      return res.ok ? { ...json, ok: true } : { ...json, ok: false, error: json.error ?? `failed (${res.status})` };
    } catch {
      return { ok: false, error: "the admin didn't answer" };
    }
  }, []);

  const dryRun = useCallback(async () => {
    // (the same rules the route applies, said under the form without asking it: the floor, a size it reads)
    const asked = parseTrimRequest(body(), floorDays);
    if ("error" in asked) {
      setFormError(asked.error);
      return;
    }
    setFormError(null);
    setPhase("checking");
    setError(null);
    const a = await post({ ...body(), dryRun: true });
    if (!a.ok) {
      setError({ text: a.error ?? "failed", sudoRefused: !!a.sudoRefused });
      setPhase("failed");
      return;
    }
    setDry(a);
    setPhase("review");
  }, [body, floorDays, post]);

  // (a file's trim has nothing to choose: its dry run at once, once: React's dev mode runs an effect twice, and a
  // second dry run alongside the first is refused, one trim at a time)
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- (the helper is asked on opening: an outside system)
    if (ask.action !== "journal-vacuum") void dryRun();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function confirm() {
    if (!dry?.confirmId) return;
    setPhase("running");
    const a = await post({ ...body(), dryRun: false, confirmId: dry.confirmId });
    if (!a.ok) {
      setError({ text: a.error ?? "failed", sudoRefused: !!a.sudoRefused });
      setDone(a);
      setPhase("failed");
      onDone();
      return;
    }
    setDone(a);
    setPhase("done");
    onDone();
  }

  const title =
    ask.action === "journal-vacuum" ? "Remove old journal files" : ask.action === "truncate" ? `Empty ${ask.path}` : `Remove ${ask.paths.length === 1 ? ask.paths[0] : `${ask.paths.length} rotated logs`}`;
  const busy = phase === "checking" || phase === "running";
  const out = (phase === "done" || phase === "failed" ? done?.output : null) ?? dry?.output ?? null;
  const total = out?.total ?? null;
  const verb = ask.action === "truncate" ? "Empty it" : `Remove ${total?.count ?? 0} file${total?.count === 1 ? "" : "s"}`;

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      {/* (one column no wider than the dialog: the journal's long file names are cut short, not widening it) */}
      <DialogContent className="grid-cols-[minmax(0,1fr)] sm:max-w-xl" showCloseButton={!busy} data-testid="trim-dialog">
        <DialogHeader>
          <DialogTitle className="break-all">{title}</DialogTitle>
          <DialogDescription>
            {phase === "choose"
              ? `Archived journal files are removed, oldest first; the active ones and any written in the last ${floorDays} days never are. A dry run shows what would go before anything does.`
              : phase === "done"
                ? "Done, and recorded on the Trims tab."
                : `Nothing is removed before you confirm what the dry run lists. The last ${floorDays} days are always kept.`}
          </DialogDescription>
        </DialogHeader>

        {phase === "choose" && (
          <form
            className="grid gap-3 sm:grid-cols-2"
            onSubmit={(e) => {
              e.preventDefault();
              void dryRun();
            }}
          >
            <div className="space-y-1">
              <Label htmlFor="trim-keep">Keep the last (days)</Label>
              <Input id="trim-keep" inputMode="numeric" value={keepDays} onChange={(e) => setKeepDays(e.target.value)} placeholder={String(floorDays)} />
              <p className="text-[11px] text-muted-foreground">At least {floorDays}. Empty: by size only.</p>
            </div>
            <div className="space-y-1">
              <Label htmlFor="trim-size">and keep it under</Label>
              <Input id="trim-size" value={maxSize} onChange={(e) => setMaxSize(e.target.value)} placeholder="e.g. 2G (optional)" />
              <p className="text-[11px] text-muted-foreground">
                K, M, G or T.{journalLimit ? ` journald's own limit is ${journalLimit} (not changed here).` : ""}
              </p>
            </div>
            <div className="space-y-2 sm:col-span-2">
              {formError && (
                <p className="text-xs text-destructive" role="alert" data-testid="trim-form-error">
                  {formError}
                </p>
              )}
              <Button type="submit" size="sm">
                Dry run
              </Button>
            </div>
          </form>
        )}

        {busy && (
          <p className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden />
            {phase === "checking" ? "Asking the helper what it would do…" : "Removing…"}
          </p>
        )}

        {(phase === "review" || phase === "done" || (phase === "failed" && out)) && out && (
          <TrimSummary out={out} root={root} past={phase === "done" || phase === "failed"} />
        )}

        {phase === "failed" && error && (
          <div className="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-destructive" role="alert">
            <p className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
              <span className="break-words">{error.text}</span>
            </p>
            {error.sudoRefused && (
              <p className="text-xs text-foreground">
                Run once, as root: <code className="font-mono break-all">{install}</code>
              </p>
            )}
          </div>
        )}

        <DialogFooter>
          {phase === "review" && total && total.count > 0 ? (
            <>
              <Button variant="outline" onClick={onClose}>
                Cancel
              </Button>
              <Button variant="destructive" onClick={() => void confirm()} data-testid="trim-confirm">
                {verb} · free {formatBytes(total.bytes)}
              </Button>
            </>
          ) : phase === "choose" ? (
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
          ) : (
            !busy && (
              <Button variant="outline" onClick={onClose}>
                Close
              </Button>
            )
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function TrimSummary({ out, root, past }: { out: TrimOutput; root: string; past: boolean }) {
  const shown = (p: string) => (p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p);
  const gone = out.lines.filter((l) => l.kind !== "keep");
  const kept = out.lines.filter((l) => l.kind === "keep");
  const reasons = new Map<string, { n: number; bytes: number }>();
  for (const k of kept) {
    const r = reasons.get(k.reason ?? "?") ?? { n: 0, bytes: 0 };
    r.n += 1;
    r.bytes += k.bytes;
    reasons.set(k.reason ?? "?", r);
  }
  const total = out.total;
  const truncate = gone.some((l) => l.kind === "truncate");
  return (
    <div className="space-y-3" data-testid="trim-summary">
      <p className="flex items-center gap-2 font-medium">
        {past && <Check className="size-4 text-emerald-600 dark:text-emerald-400" aria-hidden />}
        {total && total.count > 0
          ? `${past ? (truncate ? "Emptied" : "Removed") : truncate ? "Would empty" : "Would remove"} ${truncate ? "it" : `${total.count} file${total.count === 1 ? "" : "s"}`}, ${past ? "freeing" : "to free"} ${formatBytes(total.bytes)}.`
          : "Nothing to remove: everything asked for is kept."}
      </p>
      {gone.length > 0 && <PathList lines={gone} shown={shown} />}
      {reasons.size > 0 && (
        <div className="text-xs text-muted-foreground">
          <p className="font-medium text-foreground">Kept</p>
          <ul className="mt-1 space-y-0.5">
            {[...reasons].map(([r, v]) => (
              <li key={r}>
                {v.n} file{v.n === 1 ? "" : "s"} ({formatBytes(v.bytes)}): {KEEP_REASONS[r] ?? r}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function PathList({ lines, shown }: { lines: TrimLine[]; shown: (p: string) => string }) {
  const [all, setAll] = useState(false);
  const list = all ? lines : lines.slice(0, LIST_MAX);
  return (
    <div className="max-h-56 overflow-auto rounded-md border bg-muted/20">
      <ul className="divide-y text-xs">
        {list.map((l) => (
          <li key={l.path} className="flex items-baseline justify-between gap-3 px-2.5 py-1.5">
            <span className="min-w-0 truncate font-mono" title={shown(l.path)}>
              {shown(l.path)}
            </span>
            <span className="shrink-0 tabular-nums text-muted-foreground">{formatBytes(l.bytes)}</span>
          </li>
        ))}
      </ul>
      {lines.length > LIST_MAX && !all && (
        <button type="button" className="w-full px-2.5 py-1.5 text-left text-xs text-muted-foreground hover:bg-muted/60" onClick={() => setAll(true)}>
          and {lines.length - LIST_MAX} more…
        </button>
      )}
    </div>
  );
}
