"use client";

import { useState } from "react";
import { ChevronRight, GitBranch } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { elapsed } from "@/lib/chief/chat-core";
import type { WorkerView } from "@/lib/chief/chat-api";
import type { MemberState, TeamMember } from "@/lib/chief/team-core";
import { formatDateTime } from "@/lib/format";
import { StaffState } from "./chat-parts";

const bars = {
  running: "bg-violet-500", waiting: "bg-amber-500", quiet: "bg-amber-500",
  finished: "bg-foreground/40", failed: "bg-destructive", stopped: "bg-muted-foreground",
};

type Assignment = Pick<TeamMember, "key" | "name" | "state" | "since" | "endedAt" | "brief" | "note" | "doing" | "model" | "thread"> & {
  updatedAt?: string;
};

// Thread reports persist after the live team has dropped a worker.
export function reportedWork(w: WorkerView, member: TeamMember | null): Assignment {
  return {
    key: w.name, name: w.name, state: w.state, since: w.startedAt, updatedAt: w.updatedAt,
    endedAt: w.state === "finished" || w.state === "failed" ? w.updatedAt : null,
    note: w.note, brief: member?.brief ?? null, doing: member?.doing ?? null,
    model: member?.model ?? w.model ?? null, thread: null,
  };
}

export function WorkBar({ states, compact = false }: { states: MemberState[]; compact?: boolean }) {
  return (
    <span aria-hidden className={`flex gap-0.5 overflow-hidden rounded-full ${compact ? "mt-1 h-1" : "h-1.5"}`}>
      {states.map((state, index) => <span key={index} className={`flex-1 ${bars[state]}`} />)}
    </span>
  );
}

export function DelegatedWork({ workers, now, title, inline = false }: { workers: Assignment[]; now: string; title: string; inline?: boolean }) {
  const [expanded, setExpanded] = useState(true);
  if (!workers.length) return null;
  const counts = new Map<MemberState, number>();
  for (const w of workers) counts.set(w.state, (counts.get(w.state) ?? 0) + 1);
  const summary = Array.from(counts, ([state, count]) => count + " " + state).join(" · ");
  const progress = <WorkBar states={workers.map(w => w.state)} />;
  const tree = (
    <ul className="ml-2 border-l pl-4">
      {workers.map(w => (
        <li key={w.key} className="relative pt-2 before:absolute before:top-7 before:-left-4 before:w-4 before:border-t">
          <details className="group rounded-lg border open:bg-muted/30">
            <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg p-2 hover:bg-muted">
              <ChevronRight aria-hidden className="size-4 shrink-0 group-open:rotate-90" />
              <span className="min-w-0 flex-1">
                <strong className="font-medium">{w.name}</strong>
                <span className="block text-xs text-muted-foreground">
                  {[w.model, w.since && elapsed(w.since, new Date(w.endedAt ?? now))].filter(Boolean).join(" · ")}
                </span>
              </span>
              <StaffState state={w.state} />
            </summary>
            <dl className="grid gap-2 border-t p-3 text-xs">
              {[
                ["Thread", w.thread && `T-${w.thread.id} · ${w.thread.title}`],
                ["Brief", w.brief], ["Chief’s note", w.note], ["Worker update", w.doing],
                ["Started", w.since && formatDateTime(w.since)],
                ["Last report", w.updatedAt && formatDateTime(w.updatedAt)],
                ["Ended", !w.updatedAt && w.endedAt && formatDateTime(w.endedAt)],
              ].map(([label, value]) => value && (
                <div key={String(label)}>
                  <dt className="font-medium text-muted-foreground">{label}</dt>
                  <dd className="whitespace-pre-wrap">{value}</dd>
                </div>
              ))}
            </dl>
          </details>
        </li>
      ))}
    </ul>
  );
  if (inline) {
    return (
      <section className="shrink-0 [overflow-wrap:anywhere]" aria-label="Delegated work">
        <button type="button" className="grid w-full cursor-pointer gap-2 rounded-md py-1 text-left text-xs hover:bg-muted"
          aria-expanded={expanded} onClick={() => setExpanded(open => !open)}>
          <span className="flex items-center gap-2">
            <ChevronRight aria-hidden className={expanded ? "size-4 shrink-0 rotate-90" : "size-4 shrink-0"} />
            <strong className="chf-h">Delegated work</strong>
            <span className="ml-auto text-right text-muted-foreground">{summary}</span>
          </span>
          {progress}
        </button>
        <div hidden={!expanded}>{tree}</div>
      </section>
    );
  }
  return (
    <Dialog>
      <DialogTrigger className="grid min-w-0 shrink-0 cursor-pointer gap-1 rounded-md border px-2 py-1 text-xs hover:bg-muted">
        <span className="flex items-center gap-2">
          <GitBranch aria-hidden className="size-3.5 shrink-0" />
          <strong>Delegated work</strong>
          <span className="ml-auto text-muted-foreground">{summary}</span>
          <ChevronRight aria-hidden className="size-3.5 shrink-0" />
        </span>
        {progress}
      </DialogTrigger>
      <DialogContent className="max-h-[85dvh] grid-rows-[auto_minmax(0,1fr)] sm:max-w-xl">
        <div className="grid min-w-0 gap-2">
          <DialogTitle>Delegated work</DialogTitle>
          <DialogDescription>{summary}</DialogDescription>
          {progress}
        </div>
        <div className="min-w-0 overflow-y-auto overscroll-contain pr-1 [overflow-wrap:anywhere]">
          <h3 className="flex items-center gap-2 font-medium"><GitBranch aria-hidden className="size-4 shrink-0" />{title}</h3>
          {tree}
        </div>
      </DialogContent>
    </Dialog>
  );
}
