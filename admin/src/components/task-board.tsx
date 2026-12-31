"use client";

import { Bot, Check, Cpu, Eraser, Gauge, GitCommitHorizontal, MessageSquare, Paperclip, Send, UserPlus, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { toast } from "sonner";
import { useSubject } from "subjecto/react";

import {
  addTaskAction,
  delegateTargetsAction,
  delegateTaskAction,
  delegateToNewAgentAction,
  deleteTaskAction,
  moveTaskAction,
} from "@/app/actions";
import { ChiefMark } from "@/components/chief-mark";
import { ClaudeGlyph, claudeGlyphState } from "@/components/claude-glyph";
import { DELEGATE_EFFORT_KEY, DELEGATE_MODEL_KEY, DelegateManyDialog, keepChoice, savedChoice } from "@/components/delegate-many-dialog";
import { DictationControls } from "@/components/dictation";
import { filesFromPaste, spillLongText, uploadTaskFiles } from "@/components/task-attachments";
import { STATUS_LABEL, TaskDrawer } from "@/components/task-drawer";
import { LastTicket } from "@/components/last-ticket";
import { useTaskLive } from "@/components/use-task-live";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Input } from "@/components/ui/input";
import { StatusDot } from "@/components/ui/status-dot";
import { Textarea } from "@/components/ui/textarea";
import { useMentions } from "@/components/mentions/use-mentions";
import {
  TASK_STATUSES,
  type Task,
  type TaskAttachment,
  type TaskComment,
  type TaskStatus,
} from "@/db/schema";
import { CHIEF_TITLE } from "@/lib/chief-of-staff";
import { delegateRule, EFFORT_LABEL, EFFORTS, isEffort, isModel, MODEL_LABEL, MODELS, type Effort, type Model } from "@/lib/delegate-options";
import { formatBytes, formatRelativeTime } from "@/lib/format";
import { PLANNING_STATE_LABELS, type PlanningState } from "@/lib/portal/discovery-core";
import type { DelegateTarget } from "@/lib/task-delegate";
import { liveTerminals, openTerminal } from "@/store/terminals";

/** A drag in progress (or a drop being saved): the board as it will be. */
type Draft = { order: number[]; status: Record<number, TaskStatus> };

function groupBy<T extends { taskId: number }>(rows: T[]) {
  const map = new Map<number, T[]>();
  for (const r of rows) {
    const list = map.get(r.taskId);
    if (list) list.push(r);
    else map.set(r.taskId, [r]);
  }
  return map;
}

/**
 * The project's tasks as a kanban board (Open / In progress / Done). Drag a
 * card to reorder it or move it to another column; click it to open the ticket
 * (fields, status, commit, files, comments).
 */
export function TaskBoard({
  slug,
  tasks,
  comments,
  attachments,
  planning = {},
  openFirst,
}: {
  slug: string;
  tasks: Task[];
  comments: TaskComment[];
  attachments: TaskAttachment[];
  /** The planning conversations on the requests from the portal, by ticket id: where each stands (src/lib/portal/discovery.ts, planningState). */
  planning?: Record<number, PlanningState>;
  /** A ticket to open straight away (`?task=<id>`, as a board's Task card links). */
  openFirst?: number;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const commentsByTask = useMemo(() => groupBy(comments), [comments]);
  // The terminals' live status (kept fresh app-wide by the terminal dock): an
  // in-progress card shows its assignee's Claude state.
  const [terms] = useSubject(liveTerminals);
  // An agent's claim with a lease still running (claim_task, local-genie): until when; the clock moves a minute at a
  // time, so a lease that runs out leaves its card.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  const leaseOf = (t: Task) =>
    t.status !== "done" && t.claimedUntil && new Date(t.claimedUntil).getTime() > now ? new Date(t.claimedUntil) : null;
  const agentState = (assignee: string | null): AgentState => {
    if (!assignee) return null;
    const t = terms.find((x) => x.name === assignee);
    // An empty list = not loaded yet: don't call the terminal gone.
    if (!t) return terms.length ? "gone" : null;
    return t.status;
  };
  const attachmentsByTask = useMemo(() => groupBy(attachments), [attachments]);

  // --- a selection of open tickets (their checkboxes): "Delegate N…" in the column's header opens the dialog that
  // gives them all to one agent, in an order, or each to an agent of its own. A ticket leaving Open leaves it
  // (`picked` is the selection among the open ones; the raw set may hold ids that left).
  const [chosen, setChosen] = useState<ReadonlySet<number>>(() => new Set());
  const [delegating, setDelegating] = useState(false);
  const select = (id: number, on: boolean) =>
    setChosen((s) => {
      const next = new Set(s);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  // --- new task form (files picked, dropped or pasted wait here until created)
  const formRef = useRef<HTMLFormElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [newFiles, setNewFiles] = useState<File[]>([]);
  const removeNewFile = (i: number) =>
    setNewFiles((all) => {
      dropThumb(all[i]);
      return all.filter((_, j) => j !== i);
    });

  function onAdd(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const formData = new FormData(form);
    if (!(formData.get("title") as string)?.trim()) return;
    // A too-long description (pasted data) goes to a .txt attachment; the ticket keeps an excerpt.
    const spilled = spillLongText(String(formData.get("description") ?? ""), "description");
    formData.set("description", spilled.text);
    const files = spilled.file ? [...newFiles, spilled.file] : newFiles;
    startTransition(async () => {
      try {
        const taskId = await addTaskAction(slug, formData);
        if (files.length) {
          await uploadTaskFiles(slug, taskId, files);
          router.refresh();
        }
        form.reset();
        newFiles.forEach(dropThumb);
        setNewFiles([]);
        toast.success(
          spilled.file
            ? `Task #${taskId} added; its long description is attached as ${spilled.file.name}`
            : `Task #${taskId} added`,
        );
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    });
  }

  // --- optimistic delete with a 5 s undo window
  const [removed, setRemoved] = useState<Set<number>>(new Set());
  const deleteTimers = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());
  useEffect(() => {
    const timers = deleteTimers.current;
    return () => {
      for (const t of timers.values()) clearTimeout(t);
    };
  }, []);

  function restore(id: number) {
    setRemoved((r) => {
      const next = new Set(r);
      next.delete(id);
      return next;
    });
  }

  function remove(task: Task) {
    setOpenId(null);
    setRemoved((r) => new Set(r).add(task.id));
    const timer = setTimeout(() => {
      deleteTimers.current.delete(task.id);
      startTransition(async () => {
        try {
          await deleteTaskAction(slug, task.id);
        } catch (err) {
          restore(task.id);
          toast.error(err instanceof Error ? err.message : String(err));
        }
      });
    }, 5000);
    deleteTimers.current.set(task.id, timer);
    toast(`Task #${task.id} deleted`, {
      duration: 5000,
      action: {
        label: "Undo",
        onClick: () => {
          clearTimeout(deleteTimers.current.get(task.id));
          deleteTimers.current.delete(task.id);
          restore(task.id);
        },
      },
    });
  }

  // --- drag and drop
  const [draft, setDraft] = useState<Draft | null>(null);
  const dragId = useRef<number | null>(null);
  const [draggingId, setDraggingId] = useState<number | null>(null);
  const dropped = useRef(false);
  // Live updates from elsewhere wait while a card is being dragged.
  const { live, flush } = useTaskLive(slug, () => dragId.current != null);

  const visible = useMemo(() => {
    const live = tasks.filter((t) => !removed.has(t.id));
    if (!draft) return live;
    const rank = new Map(draft.order.map((id, i) => [id, i]));
    return live
      .map((t) => ({ ...t, status: draft.status[t.id] ?? t.status }))
      .sort((a, b) => (rank.get(a.id) ?? -1) - (rank.get(b.id) ?? -1));
  }, [tasks, removed, draft]);

  const columns = useMemo(() => {
    const cols: Record<TaskStatus, Task[]> = { open: [], in_progress: [], done: [] };
    for (const t of visible) (cols[t.status as TaskStatus] ?? cols.open).push(t);
    return cols;
  }, [visible]);
  const selected = useMemo(() => new Set([...chosen].filter((id) => columns.open.some((t) => t.id === id))), [chosen, columns]);

  function onDragStart(e: React.DragEvent, id: number) {
    dragId.current = id;
    setDraggingId(id);
    dropped.current = false;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", String(id)); // Firefox needs data to drag
    setDraft({ order: visible.map((t) => t.id), status: {} });
  }

  function onDragEnd() {
    dragId.current = null;
    setDraggingId(null);
    if (!dropped.current) {
      setDraft(null);
      flush();
    }
  }

  /** Move the dragged card into `status`, before `beforeId` (or to the column's end). */
  function moveDragged(status: TaskStatus, beforeId: number | null) {
    const from = dragId.current;
    if (from == null || from === beforeId) return;
    setDraft((d) => {
      if (!d) return d;
      const statusOf = (id: number) =>
        d.status[id] ?? (tasks.find((t) => t.id === id)?.status as TaskStatus);
      if (beforeId == null && statusOf(from) === status) return d;
      const order = d.order.filter((id) => id !== from);
      let at: number;
      if (beforeId != null) {
        at = order.indexOf(beforeId);
      } else {
        const lastInCol = order.findLastIndex((id) => statusOf(id) === status);
        at = lastInCol + 1 || order.length;
      }
      order.splice(at < 0 ? order.length : at, 0, from);
      const next = { order, status: { ...d.status, [from]: status } };
      return next.order.join() === d.order.join() && statusOf(from) === status ? d : next;
    });
  }

  function onDrop(e: React.DragEvent) {
    e.preventDefault();
    const id = dragId.current;
    if (id == null || !draft) return;
    dropped.current = true;
    const original = tasks.find((t) => t.id === id);
    const status = draft.status[id] ?? (original?.status as TaskStatus);
    const order = draft.order;
    startTransition(async () => {
      try {
        await moveTaskAction(slug, id, status, order);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setDraft(null);
        flush();
      }
    });
  }

  // --- the open ticket
  const [openId, setOpenId] = useState<number | null>(openFirst ?? null);
  const openTask = openId == null ? null : tasks.find((t) => t.id === openId);
  // (an @ in the new ticket's description lists this project's files to mention)
  const { attach: attachMention, popup: mentionPopup } = useMentions(slug);

  return (
    <div className="space-y-4">
      <form
        ref={formRef}
        onSubmit={onAdd}
        onPaste={(e) => {
          const files = filesFromPaste(e);
          if (!files.length) return;
          e.preventDefault();
          setNewFiles((f) => [...f, ...files]);
        }}
        onDragOver={(e) => e.dataTransfer.types.includes("Files") && e.preventDefault()}
        onDrop={(e) => {
          if (!e.dataTransfer.files.length) return;
          e.preventDefault();
          setNewFiles((f) => [...f, ...e.dataTransfer.files]);
        }}
        className="space-y-2"
      >
        <Input name="title" placeholder="New task…" required />
        {/* Images picked, pasted or dropped: thumbnails, before they're uploaded with the task. */}
        {newFiles.some(isThumbable) && (
          <div className="flex flex-wrap gap-2">
            {newFiles.map((f, i) =>
              isThumbable(f) ? (
                <figure key={`${f.name}-${i}`} className="group/thumb relative" title={`${f.name} · ${formatBytes(f.size)}`}>
                  {/* eslint-disable-next-line @next/next/no-img-element -- a local blob: preview, not a static asset */}
                  <img src={thumbUrl(f)} alt={f.name} className="h-20 max-w-40 rounded-md border bg-muted object-cover" />
                  <button
                    type="button"
                    aria-label={`Remove ${f.name}`}
                    onClick={() => removeNewFile(i)}
                    className="absolute -top-1.5 -right-1.5 rounded-full border bg-background p-0.5 text-muted-foreground shadow-sm hover:text-destructive"
                  >
                    <X className="size-3" />
                  </button>
                </figure>
              ) : null,
            )}
          </div>
        )}
        <Textarea
          ref={attachMention}
          name="description"
          placeholder="Description (optional)… @ mentions a file; paste or drop files to attach them"
          rows={2}
          className="resize-y text-sm"
        />
        {mentionPopup}
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              const picked = [...(e.target.files ?? [])];
              setNewFiles((f) => [...f, ...picked]);
              e.target.value = "";
            }}
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => fileInputRef.current?.click()}
          >
            <Paperclip className="size-3.5" />
            Attach files
          </Button>
          {/* Voice input into the title or description, whichever has focus. */}
          <DictationControls scope={formRef} />
          {newFiles.map((f, i) => isThumbable(f) ? null : (
            <span
              key={`${f.name}-${i}`}
              className="flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs"
            >
              {f.name}
              <span className="text-muted-foreground">{formatBytes(f.size)}</span>
              <button
                type="button"
                aria-label={`Remove ${f.name}`}
                onClick={() => removeNewFile(i)}
                className="text-muted-foreground hover:text-destructive"
              >
                <X className="size-3" />
              </button>
            </span>
          ))}
          {/* Live updates: in the form row, clear of the columns. */}
          <span
            className="ml-auto flex items-center gap-1.5 text-[11px] text-muted-foreground"
            title={live ? "Changes from anywhere show up here as they happen" : "Reconnecting to live updates…"}
          >
            <StatusDot
              color={live ? "bg-emerald-500" : "bg-amber-500"}
              pulse={live}
              label={live ? "Live" : "Reconnecting"}
            />
            {live ? "Live" : "Reconnecting…"}
          </span>
          <Button type="submit" size="sm" disabled={isPending}>
            Add task
          </Button>
        </div>
      </form>

      <DelegateManyDialog
        slug={slug}
        tasks={columns.open.filter((t) => selected.has(t.id))}
        open={delegating}
        onClose={() => setDelegating(false)}
        onDone={() => {
          setDelegating(false);
          setChosen(new Set());
        }}
      />

      <div className="grid gap-3 md:grid-cols-3">
        {TASK_STATUSES.map((status) => (
          <section
            key={status}
            data-column={status}
            onDragOver={(e) => {
              if (dragId.current == null) return;
              e.preventDefault();
              moveDragged(status, null);
            }}
            onDrop={onDrop}
            // (min-w-0: a long word in a card never widens the column past the screen)
            className="flex min-h-40 min-w-0 flex-col gap-2 rounded-lg bg-muted/50 p-2"
          >
            <h3 className="flex h-5 items-center justify-between gap-2 px-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {STATUS_LABEL[status]}
              {status === "open" && selected.size > 0 ? (
                <span className="flex items-center gap-1 normal-case tracking-normal">
                  <button
                    type="button"
                    onClick={() => setDelegating(true)}
                    className="rounded-md bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground hover:bg-primary/90"
                  >
                    Delegate {selected.size}…
                  </button>
                  <button
                    type="button"
                    onClick={() => setChosen(new Set())}
                    aria-label="Clear the selection"
                    className="rounded p-0.5 hover:bg-muted hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                </span>
              ) : (
                <span className="tabular-nums">{columns[status].length}</span>
              )}
            </h3>
            {columns[status].map((t) => (
              t.status === "open" ? (
                // Right-click an open ticket: delegate it (optionally on a fresh context).
                <DelegateMenu key={t.id} slug={slug} task={t}>
                <TaskCard
                  slug={slug}
                  task={t}
                  comments={commentsByTask.get(t.id)}
                  attachmentCount={attachmentsByTask.get(t.id)?.length ?? 0}
                  dragging={draggingId === t.id}
                  planning={planning[t.id] ?? null}
                  agent={null}
                  selected={selected.has(t.id)}
                  selecting={selected.size > 0}
                  onSelect={(on) => select(t.id, on)}
                  assigneeLive={!!t.assignee && terms.some((x) => x.name === t.assignee)}
                  leaseUntil={leaseOf(t)}
                  onOpen={() => setOpenId(t.id)}
                  onDragStart={(e) => onDragStart(e, t.id)}
                  onDragEnd={onDragEnd}
                  onDragOver={(e) => {
                    if (dragId.current == null) return;
                    e.preventDefault();
                    e.stopPropagation();
                    moveDragged(status, t.id);
                  }}
                />
                </DelegateMenu>
              ) : (
                <TaskCard
                  key={t.id}
                  slug={slug}
                  task={t}
                  comments={commentsByTask.get(t.id)}
                  attachmentCount={attachmentsByTask.get(t.id)?.length ?? 0}
                  dragging={draggingId === t.id}
                  planning={planning[t.id] ?? null}
                  agent={t.status === "in_progress" ? agentState(t.assignee) : null}
                  assigneeLive={!!t.assignee && terms.some((x) => x.name === t.assignee)}
                  leaseUntil={leaseOf(t)}
                  onOpen={() => setOpenId(t.id)}
                  onDragStart={(e) => onDragStart(e, t.id)}
                  onDragEnd={onDragEnd}
                  onDragOver={(e) => {
                    if (dragId.current == null) return;
                    e.preventDefault();
                    e.stopPropagation();
                    moveDragged(status, t.id);
                  }}
                />
              )
            ))}
          </section>
        ))}
      </div>

      {openTask && (
        <TaskDrawer
          key={openTask.id}
          slug={slug}
          task={openTask}
          comments={commentsByTask.get(openTask.id) ?? []}
          attachments={attachmentsByTask.get(openTask.id) ?? []}
          onClose={() => setOpenId(null)}
          onDelete={remove}
        />
      )}
    </div>
  );
}

/** The planning pill's colours: violet while the conversation goes on, sky when the plan is with the owner, amber when stuck. */
const PLANNING_PILL: Record<PlanningState, string> = {
  thinking: "bg-violet-100 text-violet-800 dark:bg-violet-500/20 dark:text-violet-300",
  waiting: "bg-violet-50 text-violet-700 ring-1 ring-violet-200 dark:bg-violet-500/10 dark:text-violet-300 dark:ring-violet-500/30",
  ready: "bg-sky-100 text-sky-800 dark:bg-sky-500/20 dark:text-sky-300",
  stalled: "bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300",
};

function TaskCard({
  slug,
  task,
  comments,
  attachmentCount,
  dragging,
  planning,
  agent,
  selected = false,
  selecting = false,
  onSelect,
  assigneeLive,
  leaseUntil,
  onOpen,
  onDragStart,
  onDragEnd,
  onDragOver,
}: {
  slug: string;
  task: Task;
  comments: TaskComment[] | undefined;
  attachmentCount: number;
  dragging: boolean;
  /** an open card: picked for a delegation of several (its checkbox, shown on hover, or while any is picked) */
  selected?: boolean;
  selecting?: boolean;
  onSelect?: (on: boolean) => void;
  /** a request from the portal: where its planning conversation stands (Claude thinking, waiting for their answers, the plan ready…), or null */
  planning: PlanningState | null;
  /** For an in-progress card: its assignee terminal's state. */
  agent: AgentState;
  /** the assignee's terminal exists: its name (and glyph) open it */
  assigneeLive: boolean;
  /** an agent's claim whose lease is still running (an agent without a terminal of its own): until when */
  leaseUntil: Date | null;
  onOpen: () => void;
  onDragStart: (e: React.DragEvent) => void;
  onDragEnd: () => void;
  onDragOver: (e: React.DragEvent) => void;
}) {
  const commentCount = comments?.length ?? 0;
  // Orange when Claude had the last word: a reply is waiting to be read.
  const claudeLast = comments?.at(-1)?.author === "claude";
  const done = task.status === "done";

  return (
    <div
      role="button"
      tabIndex={0}
      draggable
      data-task={task.id}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onClick={onOpen}
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onOpen())}
      className={`group/card cursor-pointer space-y-1 rounded-md border bg-card p-2 text-sm shadow-xs transition hover:border-foreground/25 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none ${
        dragging ? "opacity-40" : ""
      } ${selected ? "border-primary/60 bg-primary/5" : ""}`}
    >
      <div className="flex gap-1.5">
        {onSelect && (
          // (its own clicks and keys: not the card's open, drag or menu)
          <span
            className={`flex shrink-0 items-center self-start pt-0.5 ${selected || selecting ? "" : "opacity-0 group-hover/card:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100"}`}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            draggable={false}
          >
            <Checkbox checked={selected} onCheckedChange={(v) => onSelect(!!v)} aria-label={`Select #${task.id}`} />
          </span>
        )}
        <span className="shrink-0 font-mono text-xs leading-5 text-muted-foreground tabular-nums">
          #{task.id}
        </span>
        <span className={`min-w-0 flex-1 font-medium break-words ${done ? "text-muted-foreground" : ""}`}>
          {task.title}
        </span>
        {agent &&
          (assigneeLive && task.assignee ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                openTerminal(task.assignee!);
              }}
              className="self-start rounded hover:bg-muted"
              title={`Open ${task.assignee}'s terminal`}
            >
              <AgentBadge name={task.assignee} state={agent} />
            </button>
          ) : (
            <AgentBadge name={task.assignee ?? ""} state={agent} />
          ))}
      </div>
      {/* (a request from the portal being planned: where that stands, on its own line so the title keeps its width) */}
      {!done && planning && (
        <div>
          <span
            className={`inline-flex max-w-full items-center gap-1 rounded-full px-1.5 py-px text-[10px] font-medium ${PLANNING_PILL[planning]}`}
            title={PLANNING_STATE_LABELS[planning].title}
          >
            {planning === "thinking" && <span className="relative flex size-1.5 shrink-0"><span className="absolute inline-flex size-full animate-ping rounded-full bg-violet-400 opacity-75" /><span className="relative inline-flex size-1.5 rounded-full bg-violet-500" /></span>}
            <span className="truncate">{PLANNING_STATE_LABELS[planning].label}</span>
          </span>
        </div>
      )}
      {task.description && (
        <p className="line-clamp-3 text-xs break-words whitespace-pre-wrap text-muted-foreground">
          {task.description}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-muted-foreground">
        <span>{formatRelativeTime(task.updatedAt)}</span>
        {task.assignee &&
          (assigneeLive ? (
            // the agent's terminal, not the drawer
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                openTerminal(task.assignee!);
              }}
              onKeyDown={(e) => e.stopPropagation()}
              className="flex min-w-0 items-center gap-0.5 hover:text-foreground hover:underline"
              title={`Delegated to ${task.assignee}: open its terminal`}
            >
              <Bot className="size-3 shrink-0" />
              <span className="truncate">{task.assignee}</span>
            </button>
          ) : (
            // (no terminal of its own: an agent's claim holds while its lease lasts, else another agent may claim it)
            <span
              className="flex min-w-0 items-center gap-0.5"
              title={
                leaseUntil
                  ? `Claimed by ${task.assignee} until ${leaseUntil.toLocaleString()} (the agent renews its claim)`
                  : `${task.assignee}'s terminal is gone${done ? "" : ": another agent may claim it"}`
              }
            >
              <Bot className="size-3 shrink-0" />
              <span className="truncate">{task.assignee}</span>
              {leaseUntil && (
                <span className="shrink-0" suppressHydrationWarning>
                  · until {leaseUntil.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                </span>
              )}
            </span>
          ))}
        {commentCount > 0 && (
          <span
            className={`flex items-center gap-0.5 ${
              claudeLast ? "font-medium text-orange-600 dark:text-orange-400" : ""
            }`}
            title={claudeLast ? "Claude replied" : "Comments"}
          >
            <MessageSquare className="size-3" />
            {commentCount}
          </span>
        )}
        {attachmentCount > 0 && (
          <span className="flex items-center gap-0.5" title="Files">
            <Paperclip className="size-3" />
            {attachmentCount}
          </span>
        )}
        {task.commitSha && (
          <Link
            href={`/projects/${encodeURIComponent(slug)}/git/${task.commitSha}`}
            onClick={(e) => e.stopPropagation()}
            className="flex items-center gap-0.5 font-mono hover:text-foreground hover:underline"
            title="Open the commit in the Git tab"
          >
            <GitCommitHorizontal className="size-3" />
            {task.commitSha.slice(0, 7)}
          </Link>
        )}
      </div>
    </div>
  );
}

/** Images previewed in the new-task form (no SVG: it would run on the admin's origin). */
const isThumbable = (f: File) => f.type.startsWith("image/") && f.type !== "image/svg+xml";
// One blob: URL per pending file, made on first render and freed when the file
// is removed or uploaded (not in an effect: strict mode would free it early).
const thumbs = new WeakMap<File, string>();
function thumbUrl(f: File): string {
  let url = thumbs.get(f);
  if (!url) thumbs.set(f, (url = URL.createObjectURL(f)));
  return url;
}
function dropThumb(f: File | undefined) {
  const url = f && thumbs.get(f);
  if (!url) return;
  URL.revokeObjectURL(url);
  thumbs.delete(f);
}

/** An assignee terminal's live state: a TermStatus, or "gone" (no such terminal any more). */
type AgentState = string | "gone" | null;

const AGENT_LABEL: Record<string, string> = {
  "claude-working": "Claude is working",
  "claude-input": "Claude is waiting for you",
  "claude-idle": "Claude is idle",
  "claude-background": "Claude is idle, work running in the background",
  busy: "running a command (not Claude)",
  idle: "at a shell prompt (Claude isn't running)",
  gone: "terminal gone",
};

/** The Claude glyph of the agent working an in-progress ticket: twinkling, "?" or a dim spark. */
function AgentBadge({ name, state }: { name: string; state: string }) {
  const label = `${name}: ${AGENT_LABEL[state] ?? state}`;
  const glyph = claudeGlyphState(state);
  return (
    <span role="img" aria-label={label} title={label} className="mt-0.5 flex shrink-0 items-center">
      {glyph ? (
        <ClaudeGlyph state={glyph} size="md" />
      ) : (
        // (the span carries the label: no second one inside)
        <StatusDot color="bg-muted-foreground/40" />
      )}
    </span>
  );
}

/**
 * An open ticket's right-click menu: Delegate to ▸ a live Claude terminal, or
 * Delegate with clear context ▸ (the terminal's Claude is /clear-ed first, so
 * it starts on a clean slate; only idle terminals can be cleared).
 */
/** Under the Model and Effort choices: what picking one does (in the submenu, where a tooltip would cover it). */
function OptionNote() {
  return (
    <p className="border-t px-2 pt-1.5 pb-1 text-[11px] leading-snug text-muted-foreground">
      A new agent starts with it. An idle agent gets /model or /effort before its brief, for its session only: your
      default for new sessions stays. The {CHIEF_TITLE} keeps its own.
    </p>
  );
}

// (the model and effort picked, kept for the next delegation: savedChoice / keepChoice in delegate-many-dialog.tsx)

function DelegateMenu({ slug, task, children }: { slug: string; task: Task; children: React.ReactNode }) {
  const [targets, setTargets] = useState<DelegateTarget[] | null>(null);
  // The model the agent works with and how hard it thinks (the Model and Effort submenus, at the end): kept for the
  // next delegation too.
  const [model, setModel] = useState<Model | null>(null);
  const [effort, setEffort] = useState<Effort | null>(null);
  const load = () => {
    setTargets(null);
    setModel(savedChoice(DELEGATE_MODEL_KEY, isModel));
    setEffort(savedChoice(DELEGATE_EFFORT_KEY, isEffort));
    delegateTargetsAction(slug).then(setTargets, () => setTargets([]));
  };
  const pickModel = (m: Model | null) => {
    setModel(m);
    keepChoice(DELEGATE_MODEL_KEY, m);
  };
  const pickEffort = (e: Effort | null) => {
    setEffort(e);
    keepChoice(DELEGATE_EFFORT_KEY, e);
  };
  const atEffort = `${model ? `, ${MODEL_LABEL[model]}` : ""}${effort ? `, ${effort} effort` : ""}`;

  async function delegate(name: string, fresh: boolean) {
    const pending = toast.loading(
      fresh ? `Clearing ${name}'s context, then delegating #${task.id}${atEffort}…` : `Delegating #${task.id} to ${name}${atEffort}…`,
    );
    const res = await delegateTaskAction(slug, task.id, name, null, fresh, effort, model);
    if (!res.ok) toast.error(res.error, { id: pending });
    else {
      // (the Chief of Staff keeps its own model and effort: delegateRule)
      const how = res.kept ? ", its own model and effort kept" : atEffort;
      toast.success(
        res.queued
          ? `Brief queued in ${name}: it starts after its current turn${how}`
          : `Delegated #${task.id} to ${name}${fresh ? " on a fresh context" : ""}${how}`,
        { id: pending },
      );
    }
  }

  // A new agent is named after the ticket: "<project>-<ticket id>".
  const newName = `${slug}-${task.id}`;
  const newExists = !!targets?.some((t) => t.name === newName);
  async function delegateNew() {
    const pending = toast.loading(`Starting ${newName} on #${task.id}…`);
    const res = await delegateToNewAgentAction(slug, task.id, effort, model);
    if (!res.ok) toast.error(res.error, { id: pending });
    else toast.success(`${res.name} started on #${task.id}: it's in Terminals`, { id: pending });
  }

  const list = (fresh: boolean) => {
    return !targets ? (
      <ContextMenuLabel>Loading…</ContextMenuLabel>
    ) : targets.length === 0 ? (
      <ContextMenuLabel>No Claude terminal is running</ContextMenuLabel>
    ) : (
      targets.map((t) => {
        // An agent already on another in-progress ticket isn't offered this one, the Chief of Staff is (it says what
        // it's on); a /clear, a /model or an /effort first: only an idle agent takes it (delegateRule).
        const { why, reason, note } = delegateRule(t, [task.id], { fresh, tune: effort !== null || model !== null });
        const glyph = claudeGlyphState(t.status);
        return (
          <ContextMenuItem
            key={t.name}
            disabled={!!why}
            onClick={() => void delegate(t.name, fresh)}
            title={reason ?? (t.chief ? `The ${CHIEF_TITLE}: it takes this whatever it's doing; its brief waits its turn. It keeps its own model and effort` : undefined)}
          >
            <span className="flex w-4 shrink-0 justify-center self-start pt-0.5">{glyph && <ClaudeGlyph state={glyph} />}</span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="flex items-center gap-1.5">
                <span className="truncate">{t.name}</span>
                {t.chief && <ChiefMark />}
                {t.inProject && (
                  <span className="shrink-0 rounded bg-emerald-500/15 px-1 text-[10px] text-emerald-700 dark:text-emerald-400">
                    this project
                  </span>
                )}
                {why && !t.chief && <span className="ml-auto shrink-0 text-xs text-muted-foreground">{why}</span>}
              </span>
              {/* (the Chief of Staff's, longer, go under its name, so the name keeps its room: what it's on, a fact) */}
              {t.chief && (why ?? note) && <span className="text-xs text-muted-foreground">{why ?? note}</span>}
              <LastTicket last={t.last} />
            </span>
          </ContextMenuItem>
        );
      })
    );
  };

  return (
    <ContextMenu onOpenChange={(open) => open && load()}>
      <ContextMenuTrigger>{children}</ContextMenuTrigger>
      <ContextMenuContent className="w-60">
        <ContextMenuLabel className="truncate">
          #{task.id} {task.title}
        </ContextMenuLabel>
        <ContextMenuSeparator />
        <ContextMenuItem
          disabled={newExists}
          onClick={() => void delegateNew()}
          title={`A fresh Claude (${MODEL_LABEL[model ?? "opus"]}, ${effort ?? "high"} effort, auto permissions) in this project's folder, starting on this ticket`}
        >
          <UserPlus />
          <span className="flex min-w-0 flex-1 flex-col">
            <span>New agent</span>
            <span className="truncate font-mono text-[11px] text-muted-foreground">
              {newName} · {model ?? "opus"}, {effort ?? "high"}
              {newExists ? " · exists" : ""}
            </span>
          </span>
        </ContextMenuItem>
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <Send />
            Delegate to
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="w-80">{list(false)}</ContextMenuSubContent>
        </ContextMenuSub>
        <ContextMenuSub>
          <ContextMenuSubTrigger title="/clear the agent first, so it starts this ticket on a clean slate">
            <Eraser />
            Delegate with clear context
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="w-80">{list(true)}</ContextMenuSubContent>
        </ContextMenuSub>
        <ContextMenuSeparator />
        {/* (picked, the menu stays open: then Delegate to, above) */}
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <Cpu />
            <span className="flex flex-1 items-center justify-between gap-2">
              Model
              <span className="text-xs text-muted-foreground">{model ? MODEL_LABEL[model] : "unchanged"}</span>
            </span>
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="w-64">
            <ContextMenuItem closeOnClick={false} onClick={() => pickModel(null)}>
              <Check className={model === null ? "" : "invisible"} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span>Unchanged</span>
                <span className="text-[11px] text-muted-foreground">the agent&apos;s own; a new agent: Opus</span>
              </span>
            </ContextMenuItem>
            {MODELS.map((m) => (
              <ContextMenuItem key={m} closeOnClick={false} onClick={() => pickModel(m)}>
                <Check className={model === m ? "" : "invisible"} />
                {MODEL_LABEL[m]}
              </ContextMenuItem>
            ))}
            <OptionNote />
          </ContextMenuSubContent>
        </ContextMenuSub>
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <Gauge />
            <span className="flex flex-1 items-center justify-between gap-2">
              Effort
              <span className="text-xs text-muted-foreground">{effort ? EFFORT_LABEL[effort] : "unchanged"}</span>
            </span>
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="w-64">
            <ContextMenuItem closeOnClick={false} onClick={() => pickEffort(null)}>
              <Check className={effort === null ? "" : "invisible"} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span>Unchanged</span>
                <span className="text-[11px] text-muted-foreground">the agent&apos;s own; a new agent: high</span>
              </span>
            </ContextMenuItem>
            {EFFORTS.map((e) => (
              <ContextMenuItem key={e} closeOnClick={false} onClick={() => pickEffort(e)}>
                <Check className={effort === e ? "" : "invisible"} />
                {EFFORT_LABEL[e]}
              </ContextMenuItem>
            ))}
            <OptionNote />
          </ContextMenuSubContent>
        </ContextMenuSub>
      </ContextMenuContent>
    </ContextMenu>
  );
}

