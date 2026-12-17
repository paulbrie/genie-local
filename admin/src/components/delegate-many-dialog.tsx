"use client";

import { ArrowDown, ArrowUp, UserPlus } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { delegateManyToOneAction, delegateTargetsAction, delegateToNewAgentAction } from "@/app/actions";
import { ClaudeGlyph, claudeGlyphState } from "@/components/claude-glyph";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { Task } from "@/db/schema";
import { CHIEF_TITLE } from "@/lib/chief-of-staff";
import { delegateRule, EFFORT_LABEL, EFFORTS, isEffort, isModel, MODEL_LABEL, MODELS, type Effort, type Model } from "@/lib/delegate-options";
import type { DelegateTarget } from "@/lib/task-delegate";

/** The model and effort picked for a delegation (a ticket's menu, this dialog): kept for the next one; null leaves the agent's own. */
export const DELEGATE_MODEL_KEY = "admin.delegateModel";
export const DELEGATE_EFFORT_KEY = "admin.delegateEffort";
export function savedChoice<T>(key: string, is: (v: unknown) => v is T): T | null {
  try {
    const v = localStorage.getItem(key);
    return is(v) ? v : null;
  } catch {
    return null;
  }
}
export function keepChoice(key: string, v: string | null) {
  try {
    if (v) localStorage.setItem(key, v);
    else localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

type Mode = "one" | "each";
type Outcome = { id: number; ok: boolean; text: string };

const selectCls = "h-8 rounded-md border bg-background px-2 text-sm";

/**
 * Several open tickets picked on the board, delegated at once: either all to one agent, which does them one after
 * the other in the order set here (a new agent named after the first, or a live one, briefed with the whole list:
 * delegateManyToOneAction), or each to a new agent of its own ("<project>-<ticket id>", as a ticket's New agent:
 * delegateToNewAgentAction, one by one). The model and effort are the ones kept for delegations.
 */
export function DelegateManyDialog({
  slug,
  tasks,
  open,
  onClose,
  onDone,
}: {
  slug: string;
  /** the selection, in the column's order */
  tasks: Task[];
  open: boolean;
  onClose: () => void;
  /** every ticket went: the selection is spent */
  onDone: () => void;
}) {
  const [mode, setMode] = useState<Mode>("one");
  const [order, setOrder] = useState<number[]>([]);
  const [targets, setTargets] = useState<DelegateTarget[] | null>(null);
  const [agent, setAgent] = useState<string>("new");
  const [fresh, setFresh] = useState(false);
  const [model, setModel] = useState<Model | null>(null);
  const [effort, setEffort] = useState<Effort | null>(null);
  const [note, setNote] = useState("");
  const [running, setRunning] = useState(false);
  const [outcomes, setOutcomes] = useState<Outcome[]>([]);

  // Opened: the selection as the board shows it, the choices kept from the last delegation, the live agents.
  useEffect(() => {
    if (!open) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setOrder(tasks.map((t) => t.id));
    setOutcomes([]);
    setAgent("new");
    setFresh(false);
    setModel(savedChoice(DELEGATE_MODEL_KEY, isModel));
    setEffort(savedChoice(DELEGATE_EFFORT_KEY, isEffort));
    setTargets(null);
    delegateTargetsAction(slug).then(setTargets, () => setTargets([]));
    // (the selection at the moment of opening; a card leaving the column while the dialog is open keeps its place)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, slug]);

  const byId = new Map(tasks.map((t) => [t.id, t]));
  const ordered = order.map((id) => byId.get(id)).filter((t): t is Task => !!t);
  const first = ordered[0];
  const newName = first ? `${slug}-${first.id}` : "";
  const newExists = !!targets?.some((t) => t.name === newName);
  const pickModel = (m: Model | null) => {
    setModel(m);
    keepChoice(DELEGATE_MODEL_KEY, m);
  };
  const pickEffort = (e: Effort | null) => {
    setEffort(e);
    keepChoice(DELEGATE_EFFORT_KEY, e);
  };
  const move = (i: number, by: -1 | 1) =>
    setOrder((o) => {
      const j = i + by;
      if (j < 0 || j >= o.length) return o;
      const next = [...o];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });

  // An agent on another in-progress ticket, or at a prompt (or, with a /clear, a /model or an /effort first, not idle),
  // isn't offered; the Chief of Staff is, whatever it's doing (delegateRule).
  const verdict = (t: DelegateTarget) => delegateRule(t, order, { fresh, tune: model !== null || effort !== null });
  const chosen = agent === "new" ? null : (targets?.find((t) => t.name === agent) ?? null);
  const blocked = mode === "one" && (agent === "new" ? newExists : !chosen || !!verdict(chosen).why);

  async function start() {
    if (!ordered.length) return;
    setRunning(true);
    setOutcomes([]);
    try {
      if (mode === "one") {
        const res = await delegateManyToOneAction(slug, order, agent === "new" ? null : agent, note.trim() || null, fresh, effort, model);
        if (!res.ok) {
          toast.error(res.error);
          return;
        }
        toast.success(
          agent === "new"
            ? `${res.name} started on ${ordered.length} tickets, #${first.id} first: it's in Terminals`
            : res.queued
              ? `Brief queued in ${res.name}: it starts on #${first.id} after its current turn${res.kept ? ", its own model and effort kept" : ""}`
              : `${ordered.length} tickets delegated to ${res.name}, #${first.id} first${res.kept ? ", its own model and effort kept" : ""}`,
        );
        onDone();
        return;
      }
      // one new agent per ticket, one after the other (each a terminal to start)
      const got: Outcome[] = [];
      for (const t of ordered) {
        const res = await delegateToNewAgentAction(slug, t.id, effort, model);
        got.push(res.ok ? { id: t.id, ok: true, text: `${res.name} started` } : { id: t.id, ok: false, text: res.error });
        setOutcomes([...got]);
      }
      const failed = got.filter((o) => !o.ok);
      if (!failed.length) {
        toast.success(`${got.length} agents started, one per ticket: they're in Terminals`);
        onDone();
      } else {
        toast.error(`${failed.length} of ${got.length} didn't start: see the list`);
      }
    } finally {
      setRunning(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !running && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Delegate {tasks.length} tickets</DialogTitle>
          <DialogDescription>
            One agent takes them all, one after the other in the order below, or each ticket gets an agent of its own.
          </DialogDescription>
        </DialogHeader>

        {/* (min-w-0: the dialog's column must not grow to the longest title, which the rows truncate) */}
        <div className="flex min-w-0 flex-col gap-3 text-sm">
          <div className="flex gap-1 rounded-lg bg-muted p-[3px]" role="radiogroup" aria-label="How">
            {(
              [
                ["one", "One agent, in order"],
                ["each", "One agent per ticket"],
              ] as const
            ).map(([m, label]) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={mode === m}
                onClick={() => setMode(m)}
                disabled={running}
                className={`flex-1 rounded-md px-2 py-1 text-sm font-medium transition-colors ${mode === m ? "bg-background shadow-sm" : "text-muted-foreground hover:text-foreground"}`}
              >
                {label}
              </button>
            ))}
          </div>

          <ol className="flex max-h-64 flex-col gap-1 overflow-y-auto" aria-label={mode === "one" ? "Execution order" : "Tickets"}>
            {ordered.map((t, i) => {
              const outcome = outcomes.find((o) => o.id === t.id);
              return (
                <li key={t.id} className="flex items-center gap-2 rounded-md border px-2 py-1">
                  {mode === "one" ? (
                    <span className="w-5 shrink-0 text-center font-mono text-xs text-muted-foreground">{i + 1}</span>
                  ) : (
                    <UserPlus className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 flex-1 truncate" title={t.title}>
                    <span className="font-mono text-xs text-muted-foreground">#{t.id}</span> {t.title}
                  </span>
                  {mode === "one" ? (
                    <span className="flex shrink-0">
                      <button type="button" onClick={() => move(i, -1)} disabled={running || i === 0} aria-label={`Move #${t.id} up`} className="rounded p-0.5 hover:bg-muted disabled:opacity-30">
                        <ArrowUp className="size-3.5" />
                      </button>
                      <button type="button" onClick={() => move(i, 1)} disabled={running || i === ordered.length - 1} aria-label={`Move #${t.id} down`} className="rounded p-0.5 hover:bg-muted disabled:opacity-30">
                        <ArrowDown className="size-3.5" />
                      </button>
                    </span>
                  ) : (
                    <span className={`shrink-0 truncate font-mono text-[11px] ${outcome ? (outcome.ok ? "text-emerald-700 dark:text-emerald-400" : "text-destructive") : "text-muted-foreground"}`} title={outcome?.text}>
                      {outcome ? outcome.text : `${slug}-${t.id}${targets?.some((x) => x.name === `${slug}-${t.id}`) ? " · exists" : ""}`}
                    </span>
                  )}
                </li>
              );
            })}
          </ol>

          {mode === "one" && (
            <label className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">Agent</span>
              <select value={agent} onChange={(e) => setAgent(e.target.value)} disabled={running} className={selectCls}>
                <option value="new">
                  New agent · {newName}
                  {newExists ? " (exists)" : ""}
                </option>
                {targets?.map((t) => {
                  const { why, note } = verdict(t);
                  return (
                    <option key={t.name} value={t.name} disabled={!!why}>
                      {t.name}
                      {t.chief && t.name !== CHIEF_TITLE ? ` · ${CHIEF_TITLE}` : ""}
                      {t.inProject ? " · this project" : ""}
                      {why || note ? ` · ${why ?? note}` : ""}
                    </option>
                  );
                })}
              </select>
              {chosen && (
                <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  {claudeGlyphState(chosen.status) && <ClaudeGlyph state={claudeGlyphState(chosen.status)!} />}
                  {chosen.last ? `last on #${chosen.last.id} · ${chosen.last.title}` : "no ticket yet"}
                </span>
              )}
              {/* (why the one picked can't take them now, or what the Chief of Staff keeps) */}
              {chosen && (verdict(chosen).reason || verdict(chosen).kept) && (
                <span className="text-xs text-muted-foreground" data-testid="delegate-many-why">
                  {verdict(chosen).reason ?? `The ${CHIEF_TITLE} keeps its own model and effort.`}
                </span>
              )}
            </label>
          )}

          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">Model</span>
              <select value={model ?? ""} onChange={(e) => pickModel(isModel(e.target.value) ? e.target.value : null)} disabled={running} className={selectCls}>
                <option value="">{mode === "one" && chosen ? "unchanged" : "Opus (default)"}</option>
                {MODELS.map((m) => (
                  <option key={m} value={m}>
                    {MODEL_LABEL[m]}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">Effort</span>
              <select value={effort ?? ""} onChange={(e) => pickEffort(isEffort(e.target.value) ? e.target.value : null)} disabled={running} className={selectCls}>
                <option value="">{mode === "one" && chosen ? "unchanged" : "High (default)"}</option>
                {EFFORTS.map((e) => (
                  <option key={e} value={e}>
                    {EFFORT_LABEL[e]}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {mode === "one" && (
            <>
              {chosen && (
                <label className="flex items-center gap-2">
                  <Checkbox checked={fresh} onCheckedChange={(v) => setFresh(!!v)} disabled={running} />
                  <span>Clear its context first (only an idle agent)</span>
                </label>
              )}
              <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="A note for the agent (optional)" disabled={running} aria-label="Note" />
            </>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={running}>
            Cancel
          </Button>
          <Button onClick={() => void start()} disabled={running || !ordered.length || blocked}>
            {running ? "Starting…" : mode === "one" ? (agent === "new" ? `Start ${newName}` : `Send to ${agent}`) : `Start ${ordered.length} agents`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
