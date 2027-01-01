"use client";

import { Check } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { ChatData, ThreadDetail } from "@/lib/chief/chat-api";

import { call, errorOf } from "./chat-client";

type Ready = Extract<ChatData, { ready: true }>;

/** The page asks for the picker by this event (the column's name, the header's button, the phone's sheet); the host answers it. */
export const MOVE_PROJECT_EVENT = "chief-move-project";
/** Other tabs of this browser are told a thread moved, so they read again at once (the poll would take 5 s). */
const MOVED_CHANNEL = "chief-thread-moved";

export const openMoveProject = (thread: number) => window.dispatchEvent(new CustomEvent(MOVE_PROJECT_EVENT, { detail: { thread } }));

/** What a person types, matched against a project's folder name and its display name. */
export function projectMatches(p: { slug: string; name: string | null }, q: string): boolean {
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hay = `${p.slug} ${p.name ?? ""}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

type Option = { value: string | null; slug: string; label: string; sub: string | null };

/** The one-line warning when the thread's ticket stays with its own project, or null. */
export function ticketLine(check: { ticket: { number: number; project: string | null; stays: boolean } | null } | null): string | null {
  const t = check?.ticket;
  return t?.stays && t.project ? `Its ticket #${t.number} stays on ${t.project}; only the thread moves.` : null;
}

/**
 * "Move to project…": a searchable list of this server's projects (not archived) and "No project", for a thread. An
 * admin's (the server checks), PATCH /api/chief/threads/<id> {action: "project"}. When the thread's ticket belongs to
 * another project than the one picked, one line says so and the move waits for a second click. After it, a notice with
 * Undo; every open tab of this browser reads again at once, others at their next poll.
 */
export function MoveProjectHost({ chat, reload }: { chat: Ready; reload: () => void }) {
  const [id, setId] = useState<number | null>(null);
  useEffect(() => {
    const open = (e: Event) => {
      const n = (e as CustomEvent<{ thread: number }>).detail?.thread;
      if (Number.isInteger(n)) setId(n);
    };
    window.addEventListener(MOVE_PROJECT_EVENT, open);
    return () => window.removeEventListener(MOVE_PROJECT_EVENT, open);
  }, []);
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const ch = new BroadcastChannel(MOVED_CHANNEL);
    ch.onmessage = () => reload();
    return () => ch.close();
  }, [reload]);
  const tell = useCallback(() => {
    reload();
    if (typeof BroadcastChannel === "undefined") return;
    const ch = new BroadcastChannel(MOVED_CHANNEL);
    ch.postMessage("moved");
    ch.close();
  }, [reload]);
  const thread = id === null ? null : chat.thread?.id === id ? chat.thread : null;
  const summary = id === null ? null : (chat.threads.find((t) => t.id === id) ?? null);
  const t = thread ?? summary;
  return <MoveProjectDialog key={id ?? 0} thread={t} projects={chat.projects} onClose={() => setId(null)} onMoved={tell} />;
}

function MoveProjectDialog({ thread, projects, onClose, onMoved }: { thread: Pick<ThreadDetail, "id" | "title" | "project" | "ticket"> | null; projects: Ready["projects"]; onClose: () => void; onMoved: () => void }) {
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<{ option: Option; line: string } | null>(null);
  const listId = useId();
  const listRef = useRef<HTMLUListElement>(null);
  const current = thread?.project ?? null;

  const options = useMemo<Option[]>(() => {
    const none: Option[] = q.trim() && !"no project".includes(q.trim().toLowerCase()) ? [] : [{ value: null, slug: "", label: "No project", sub: "the thread belongs to none" }];
    const list = projects.filter((p) => projectMatches(p, q)).map((p) => ({ value: p.slug, slug: p.slug, label: p.name && p.name !== p.slug ? p.name : p.slug, sub: p.name && p.name !== p.slug ? p.slug : null }));
    return [...none, ...list];
  }, [projects, q]);
  const shown = Math.min(active, Math.max(0, options.length - 1));

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${shown}"]`)?.scrollIntoView({ block: "nearest" });
  }, [shown]);

  const name = (slug: string | null) => (slug ? (projects.find((p) => p.slug === slug)?.name || slug) : "no project");

  const move = async (o: Option) => {
    if (!thread || busy) return;
    setBusy(true);
    const from = thread.project;
    const r = await call(`/api/chief/threads/${thread.id}`, "PATCH", { action: "project", project: o.value });
    setBusy(false);
    if (!r.ok) {
      toast.error(errorOf(r));
      return;
    }
    onMoved();
    onClose();
    if (!r.json.changed) return;
    toast.success(o.value ? `T-${thread.id} moved to ${name(o.value)}.` : `T-${thread.id} has no project now.`, {
      duration: 10_000,
      action: {
        label: "Undo",
        onClick: () => {
          void call(`/api/chief/threads/${thread.id}`, "PATCH", { action: "project", project: from }).then((u) => {
            if (!u.ok) toast.error(errorOf(u));
            else toast.success(from ? `T-${thread.id} is back on ${name(from)}.` : `T-${thread.id} has no project again.`);
            onMoved();
          });
        },
      },
    });
  };

  const choose = async (o: Option) => {
    if (!thread || busy) return;
    if (o.value === current) {
      onClose();
      return;
    }
    if (thread.ticket) {
      setBusy(true);
      const r = await call(`/api/chief/threads/${thread.id}`, "PATCH", { action: "project-check", project: o.value });
      setBusy(false);
      if (!r.ok) {
        toast.error(errorOf(r));
        return;
      }
      const line = ticketLine(r.json as never);
      if (line) {
        setPending({ option: o, line });
        return;
      }
    }
    await move(o);
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive(Math.min(options.length - 1, shown + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive(Math.max(0, shown - 1));
    } else if (e.key === "Enter" && options[shown]) {
      e.preventDefault();
      void choose(options[shown]);
    }
  };

  return (
    <Dialog open={!!thread} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="chf-mv" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>Move T-{thread?.id} to a project</DialogTitle>
          <DialogDescription>
            {thread ? `"${thread.title}" is on ${name(current)} now.` : ""} Its tickets and decisions keep their own project.
          </DialogDescription>
        </DialogHeader>
        {pending ? (
          <div className="chf-mv-confirm">
            <p role="status">{pending.line}</p>
            <div className="chf-mv-actions">
              <Button variant="outline" size="sm" onClick={() => setPending(null)} disabled={busy}>
                Back
              </Button>
              <Button size="sm" autoFocus onClick={() => void move(pending.option)} disabled={busy}>
                Move to {pending.option.value ? pending.option.label : "no project"}
              </Button>
            </div>
          </div>
        ) : (
          <>
            <Input
              autoFocus
              role="combobox"
              aria-expanded
              aria-controls={listId}
              aria-activedescendant={options[shown] ? `${listId}-${shown}` : undefined}
              aria-label="Search projects"
              placeholder="Search projects…"
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setActive(0);
              }}
              onKeyDown={onKey}
              autoComplete="off"
            />
            <ul ref={listRef} id={listId} role="listbox" aria-label="Projects" className="chf-mv-list">
              {options.map((o, i) => (
                <li
                  key={o.value ?? "\u0000none"}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === shown}
                  data-index={i}
                  data-active={i === shown ? "" : undefined}
                  className="chf-mv-opt"
                  onPointerMove={() => i !== shown && setActive(i)}
                  onClick={() => void choose(o)}
                >
                  <span className="chf-mv-label">{o.label}</span>
                  {o.sub && <span className="chf-mv-sub">{o.sub}</span>}
                  {o.value === current && <Check className="chf-mv-check" aria-label="its project now" />}
                </li>
              ))}
              {!options.length && <li className="chf-mv-none">No project matches.</li>}
            </ul>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
