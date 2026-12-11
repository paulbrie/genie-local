"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Check, Loader2, Undo2 } from "lucide-react";
import { toast } from "sonner";

import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { BASE_PATH } from "@/lib/config";
import { formatRelativeTime } from "@/lib/format";
import { type Plan, planText, STAGE_LABELS } from "@/lib/portal/discovery-core";

type Planning = { stage: keyof typeof STAGE_LABELS; round: number; asked: number; pending: { n: number; text: string }[]; decisions: string[]; plan: Plan | null; busy: boolean; lastError: string | null; updatedAt: string };

/**
 * The ticket drawer's "Plan" section, on a request from the portal (src/lib/portal/discovery.ts): where the planning
 * conversation stands (its turns are in the thread below, as Claude's), what was settled, and once written the plan
 * itself, with Approve (it goes onto the ticket, work can start), Send back (with a note: the planning goes on) and
 * Skip (the request stands as written). Nothing for a ticket without one.
 */
export function TaskPlan({ slug, taskId }: { slug: string; taskId: number }) {
  const router = useRouter();
  const [planning, setPlanning] = useState<Planning | null | undefined>(undefined);
  const [note, setNote] = useState("");
  const [sendingBack, setSendingBack] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    () =>
      fetch(`${BASE_PATH}/api/projects/${encodeURIComponent(slug)}/tasks/${taskId}/discovery`, { cache: "no-store" })
        .then((res) => (res.ok ? (res.json() as Promise<{ planning: Planning | null }>) : Promise.reject(new Error(String(res.status)))))
        .then((r) => setPlanning(r.planning))
        .catch(() => setPlanning(null)),
    [slug, taskId],
  );
  useEffect(() => {
    void load();
  }, [load]);
  // (while the questions are open or a turn runs, keep up with it)
  useEffect(() => {
    if (!planning || planning.stage !== "asking") return;
    const t = setInterval(() => void load(), 10_000);
    return () => clearInterval(t);
  }, [planning, load]);

  if (!planning) return null;

  const act = async (action: "approve" | "sendback" | "skip", body: Record<string, unknown> = {}) => {
    setBusy(true);
    try {
      const res = await fetch(`${BASE_PATH}/api/projects/${encodeURIComponent(slug)}/tasks/${taskId}/discovery`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...body }),
      });
      const data = (await res.json()) as { error?: string; planning?: Planning | null };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setPlanning(data.planning ?? null);
      setSendingBack(false);
      setNote("");
      toast.success(action === "approve" ? "Plan approved: the ticket can be delegated" : action === "sendback" ? "Sent back: the planning goes on" : "Planning skipped: the request stands as written");
      router.refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const stage = planning.stage;
  return (
    <section className="space-y-2">
      <h3 className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
        Plan
        <span className={`rounded-full px-1.5 py-px text-[10px] font-medium normal-case tracking-normal ${stage === "ready" ? "bg-sky-100 text-sky-800 dark:bg-sky-500/20 dark:text-sky-300" : stage === "asking" ? "bg-violet-100 text-violet-800 dark:bg-violet-500/20 dark:text-violet-300" : "bg-muted text-muted-foreground"}`}>
          {STAGE_LABELS[stage]}
        </span>
      </h3>
      <div className="space-y-3 rounded-md border p-3 text-sm">
        {stage === "asking" && (
          <p className="text-muted-foreground">
            {planning.busy ? (
              <span className="inline-flex items-center gap-1.5"><Loader2 className="size-3.5 animate-spin" /> Claude is looking at the project and writing its next turn…</span>
            ) : planning.pending.length ? (
              `Waiting for the person's answers (${planning.pending.length === 1 ? "one question" : `${planning.pending.length} questions`} open, turn ${planning.round}).`
            ) : planning.lastError ? (
              `The last turn failed (${planning.lastError}); it is tried again on their next message.`
            ) : planning.round === 0 ? (
              "The first turn comes within a minute."
            ) : (
              `Turn ${planning.round}: waiting.`
            )}{" "}
            The conversation is in the thread below. Delegating waits for the plan.
          </p>
        )}
        {planning.decisions.length > 0 && (
          <div>
            <p className="mb-1 text-xs font-medium text-muted-foreground">Settled with them</p>
            <ul className="list-disc space-y-0.5 pl-5 text-xs">
              {planning.decisions.map((d, i) => (
                <li key={i}>{d}</li>
              ))}
            </ul>
          </div>
        )}
        {planning.plan && (
          <div className="rounded-md bg-muted/40 px-3 py-2 text-sm [&>div>*:first-child]:mt-0 [&>div>*:last-child]:mb-0">
            <Markdown source={planText(planning.plan)} breaks />
          </div>
        )}
        {stage === "ready" && !sendingBack && (
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={busy} onClick={() => void act("approve")}>
              <Check className="size-3.5" /> Approve
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setSendingBack(true)}>
              <Undo2 className="size-3.5" /> Send back
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act("skip")}>
              Skip the planning
            </Button>
            <span className="text-xs text-muted-foreground">Approved, the plan goes onto the ticket and it can be delegated.</span>
          </div>
        )}
        {stage === "ready" && sendingBack && (
          <div className="space-y-2">
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} maxLength={2000} placeholder="What should change? Claude takes it up with them." aria-label="Note for the planning" autoFocus />
            <div className="flex gap-2">
              <Button size="sm" disabled={busy || !note.trim()} onClick={() => void act("sendback", { note })}>
                Send back
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setSendingBack(false)}>
                Cancel
              </Button>
            </div>
          </div>
        )}
        {stage === "asking" && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act("skip")}>
            Skip the planning
          </Button>
        )}
        {(stage === "approved" || stage === "skipped") && (
          <p className="text-xs text-muted-foreground">
            {stage === "approved" ? "Approved: the plan is in the ticket's description." : "Skipped: the request stands as written."} {formatRelativeTime(planning.updatedAt)}.
          </p>
        )}
      </div>
    </section>
  );
}
