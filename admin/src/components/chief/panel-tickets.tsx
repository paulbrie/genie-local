"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { toast } from "sonner";
import type { TicketLine } from "@/components/boards/task-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useMentions } from "@/components/mentions/use-mentions";
import { BASE_PATH } from "@/lib/config";
import { call, errorOf } from "./chat-client";

const path = (slug: string) => `/api/projects/${encodeURIComponent(slug)}/tasks`;
const labels = { open: "To do", in_progress: "In progress", done: "Done" };

export function NewTicket({ slug, cancel, created }: { slug: string; cancel: () => void; created: (id: number) => void }) {
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  // (an @ in the description lists this project's files to mention)
  const { attach: attachMention, popup: mentionPopup } = useMentions(slug);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!title.trim() || busy) return;
    const body = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      const result = await fetch(BASE_PATH + path(slug), { method: "POST", body });
      const data = await result.json();
      if (!result.ok || !Number.isInteger(data.id)) {
        setError(data.error || "Could not create ticket.");
        return;
      }
      toast.success(`Created #${data.id} in ${slug} · To do`);
      created(data.id);
    } catch {
      setError("Could not confirm creation. Check All tickets before retrying.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="grid gap-2 rounded-lg border p-2" aria-label={`New ticket for ${slug}`} onSubmit={submit}>
      <Input ref={input} name="title" aria-label="Ticket title" placeholder="Ticket title" required maxLength={500}
        value={title} onChange={event => setTitle(event.target.value)} disabled={busy} />
      <Textarea ref={attachMention} name="description" aria-label="Ticket description" placeholder="Description (optional); @ mentions a file" maxLength={5000} disabled={busy} />
      {mentionPopup}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={cancel}>Cancel</Button>
        <Button type="submit" size="sm" disabled={busy || !title.trim()}>{busy ? "Creating…" : "Create ticket"}</Button>
      </div>
    </form>
  );
}

// Follow the panel's existing refresh cycle. Only read the full board while expanded.
export function AllTickets({ slug, updated, created }: { slug: string; updated: string; created: number | null }) {
  const [tasks, setTasks] = useState<TicketLine[] | null>(null);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let current = true;
    void call(path(slug), "GET").then(result => {
      if (!current) return;
      if (!result.ok || !Array.isArray(result.json.tasks)) {
        setError(result.ok ? "Could not read tickets." : errorOf(result));
        return;
      }
      setError("");
      setTasks(result.json.tasks as TicketLine[]);
    });
    return () => { current = false; };
  }, [slug, updated, retry, created]);

  const needle = query.trim().toLowerCase();
  const shown = tasks?.filter(t => (!status || status === t.status) &&
    `#${t.id} ${t.title} ${t.assignee ?? ""}`.toLowerCase().includes(needle));
  return (
    <div className="grid min-w-0 gap-2">
      <div className="flex gap-2">
        <Input type="search" className="h-8 min-w-0 text-xs" aria-label="Search tickets" placeholder="Title, # or assignee" value={query} onChange={e => setQuery(e.target.value)} />
        <select className="rounded-md border bg-background px-2 text-xs" aria-label="Ticket status" value={status} onChange={e => setStatus(e.target.value)}>
          <option value="">All statuses</option>
          {Object.entries(labels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </div>
      {error && <p role="alert" className="text-xs text-destructive">{error} <button className="underline" onClick={() => setRetry(n => n + 1)}>Retry</button></p>}
      {!shown && !error && <p className="chf-pp-none">Loading tickets…</p>}
      {shown?.length === 0 && <p className="chf-pp-none">{tasks?.length ? "No matching tickets." : "No tickets yet."}</p>}
      <ul className="max-h-72 divide-y overflow-y-auto" aria-label="Project tickets">
        {shown?.map(t => (
          <li key={t.id} className={`flex items-baseline gap-2 py-1.5 text-xs ${t.id === created ? "bg-muted" : ""}`}>
            <span className="font-mono text-muted-foreground">#{t.id}</span>
            <span className="min-w-0 flex-1 break-words">{t.title}
              {t.assignee && <span className="block text-muted-foreground">{t.assignee}</span>}
            </span>
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px]">{labels[t.status]}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
