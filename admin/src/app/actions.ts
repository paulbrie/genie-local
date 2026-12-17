"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { TASK_STATUSES, type TaskStatus } from "@/db/schema";
import type {
  PermissionMode,
  RunConfig,
  RunProgress,
  RunSummary,
} from "@/lib/agent-run-types";
import {
  type Agent,
  type AgentFields,
  type AgentKind,
  deleteAgentSource,
  duplicateAgentSource,
  interpolatePrompt,
  isValidAgentSlug,
  listAgents,
  listPipelines,
  MAX_AGENT_BYTES,
  PERMISSION_MODES,
  type Pipeline,
  type PipelineFields,
  readAgentParsed,
  writeAgentFields,
} from "@/lib/agents";
import {
  clearFinishedRuns,
  deleteRun,
  listRuns,
  readProgress,
  rerunRun,
  runStatus,
  startAgentRun,
  startPipelineRun,
  stopRun,
} from "@/lib/agent-runner";
import {
  addNote,
  clearProduction,
  getProduction,
  setProduction,
  addTask,
  addTaskComment,
  deleteNote,
  deleteTask,
  deleteTaskAttachment,
  deleteTaskComment,
  getTaskComment,
  commentFileCount,
  commentFilePaths,
  taskInProject,
  getTask,
  assignTask,
  getAppRunTarget,
  getProjectIdBySlug,
  reorderNotes,
  reorderTasks,
  setProjectArchived,
  moveTask,
  setTaskStatus,
  updateAppPort,
  updateAppRunCommand,
  updateAppRunSettings,
  updateNote,
  updateTask,
} from "@/lib/data";
import {
  type DeployStatus,
  deployStatus,
  startDeploy,
} from "@/lib/deploy";
import {
  applyNginx,
  portTakenBy,
  previewPortChange,
  type NginxApplyResult,
  type PortChangePreview,
} from "@/lib/nginx";
import { discoveryBlockReason } from "@/lib/portal/discovery";
import { projectLockReason } from "@/lib/project-lock";
import { IMAGE_RE, RUN_ISOLATIONS } from "@/lib/run-isolation";
import { nextDependency, removeNextDir } from "@/lib/next-dir";
import {
  listeningPortPids,
  restartApp,
  startApp,
  statusFor,
  statusForWithPort,
  stopApp,
  type RunStatus,
} from "@/lib/runner";
import {
  archiveDiagram,
  createDiagram,
  DIAGRAM_FORMATS,
  MAX_DIAGRAM_BYTES,
  purgeDiagram,
  renameDiagram,
  restoreDiagram,
  updateDiagram,
} from "@/lib/diagrams";
import { requireAdmin } from "@/lib/require-admin";
import { getProjectDetail, rescanProject, scanAndPersist } from "@/lib/scan";
import { listTerminals } from "@/lib/terminals";
import { readScripts } from "@/lib/signals";
import { checkRunCommand } from "@/lib/app-command-core";
import { hasPackageJson, scriptToRun } from "@/lib/app-command";
import {
  NEW_AGENT,
  newAgentName,
  startAgent,
  clearContext,
  commentBrief,
  delegateBrief,
  delegateTarget,
  delegateTargets,
  inTurn,
  sendBrief,
  tuneAgent,
  typeBrief,
  type DelegateTarget,
} from "@/lib/task-delegate";
import {
  batchNote,
  delegateManyBrief,
  delegateRule,
  EFFORTS,
  MODELS,
  type Effort,
  type Model,
  type TicketRef,
} from "@/lib/delegate-options";
import {
  removeAttachmentFile,
  removeTaskAttachmentDir,
} from "@/lib/task-attachments";

const slugSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^/\\]+$/, "slug must not contain path separators");

async function requireProjectId(slug: string): Promise<number> {
  const parsed = slugSchema.parse(slug);
  const id = await getProjectIdBySlug(parsed);
  if (id === null) throw new Error(`Unknown project: ${parsed}`);
  return id;
}

/**
 * Refresh a project's pages after a change: the layout (header, tab counts)
 * and every tab under /projects/<slug>/… (scripts, tasks, notes, git).
 */
function revalidateProject() {
  revalidatePath("/projects/[slug]", "layout");
}

export async function rescanAllAction() {
  await requireAdmin();
  await scanAndPersist();
  revalidatePath("/");
}

export async function rescanProjectAction(slug: string) {
  await requireAdmin();
  const parsed = slugSchema.parse(slug);
  await rescanProject(parsed);
  revalidateProject();
  revalidatePath("/");
}

/**
 * "Delete" a project = archive it: remove it from the dashboard/scan without
 * touching the files on disk. The DB row + history are kept so it can be
 * restored. Reversible via restoreProjectAction.
 */
export async function deleteProjectAction(slug: string) {
  await requireAdmin();
  const id = await requireProjectId(slug);
  await setProjectArchived(id, true);
  revalidatePath("/");
  revalidateProject();
}

/** Restore a previously-archived project so the scan tracks it again. */
export async function restoreProjectAction(slug: string) {
  await requireAdmin();
  const id = await requireProjectId(slug);
  await setProjectArchived(id, false);
  revalidatePath("/");
  revalidateProject();
}

// ── Production (the project's Production tab) ──

const productionUrl = z
  .string()
  .trim()
  .min(1, "the production URL is needed")
  .max(2000)
  .transform((u) => (/^[a-z][a-z0-9+.-]*:\/\//i.test(u) ? u : `https://${u}`))
  .refine((u) => {
    try {
      return ["http:", "https:"].includes(new URL(u).protocol);
    } catch {
      return false;
    }
  }, "not a web address");

export async function saveProductionAction(slug: string, url: string, notes: string) {
  await requireAdmin();
  const id = await requireProjectId(slug);
  const parsed = productionUrl.safeParse(url);
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "invalid URL" };
  await setProduction(id, new URL(parsed.data).toString(), z.string().max(20_000).parse(notes ?? ""));
  revalidateProject();
  return { ok: true as const };
}

export async function clearProductionAction(slug: string) {
  await requireAdmin();
  await clearProduction(await requireProjectId(slug));
  revalidateProject();
}

/** Is the production URL up: its HTTP status (redirects followed) and how long it took. */
export async function checkProductionAction(slug: string) {
  await requireAdmin();
  const row = await getProduction(await requireProjectId(slug));
  if (!row) return { error: "no production URL saved" };
  const started = Date.now();
  try {
    const res = await fetch(row.url, { redirect: "follow", signal: AbortSignal.timeout(15_000), headers: { "User-Agent": "Spiridush production check" } });
    await res.body?.cancel();
    return { status: res.status, ok: res.ok, ms: Date.now() - started, finalUrl: res.url };
  } catch (e) {
    const err = e as Error & { cause?: { code?: string; message?: string } };
    return { error: err.name === "TimeoutError" ? "no answer within 15 s" : (err.cause?.code ?? err.cause?.message ?? err.message), ms: Date.now() - started };
  }
}

export async function addNoteAction(slug: string, formData: FormData) {
  await requireAdmin();
  const id = await requireProjectId(slug);
  const body = z.string().trim().min(1).max(5000).parse(formData.get("body"));
  await addNote(id, body);
  revalidateProject();
}

export async function updateNoteAction(
  slug: string,
  noteId: number,
  body: string,
) {
  await requireAdmin();
  const id = await requireProjectId(slug);
  const parsedNoteId = z.number().int().positive().parse(noteId);
  const parsedBody = z.string().trim().min(1).max(5000).parse(body);
  await updateNote(id, parsedNoteId, parsedBody);
  revalidateProject();
}

export async function deleteNoteAction(slug: string, noteId: number) {
  await requireAdmin();
  const id = await requireProjectId(slug);
  const parsedNoteId = z.number().int().positive().parse(noteId);
  await deleteNote(id, parsedNoteId);
  revalidateProject();
}

export async function reorderNotesAction(slug: string, orderedIds: number[]) {
  await requireAdmin();
  const id = await requireProjectId(slug);
  const ids = z.array(z.number().int().positive()).max(1000).parse(orderedIds);
  await reorderNotes(id, ids);
  revalidateProject();
}

export async function addTaskAction(slug: string, formData: FormData) {
  await requireAdmin();
  const id = await requireProjectId(slug);
  const title = z.string().trim().min(1).max(500).parse(formData.get("title"));
  const rawDesc = formData.get("description");
  const description = z
    .string()
    .trim()
    .max(5000)
    .optional()
    .parse(typeof rawDesc === "string" && rawDesc.trim() ? rawDesc : undefined);
  const taskId = await addTask(id, title, description ?? null);
  revalidateProject();
  // The caller uploads any files picked or pasted in the form to this task next.
  return taskId;
}

const taskStatusSchema = z.enum(TASK_STATUSES);
// A git object name, abbreviated (≥ 4) or full (40, or 64 for SHA-256 repos).
const COMMIT_SHA_RE = /^[0-9a-f]{4,64}$/i;

/** A board drop: the task's new column and the project's new top→bottom order. */
export async function moveTaskAction(
  slug: string,
  taskId: number,
  status: TaskStatus,
  orderedIds: number[],
) {
  await requireAdmin();
  const id = await requireProjectId(slug);
  await moveTask(
    id,
    z.number().int().positive().parse(taskId),
    taskStatusSchema.parse(status),
    z.array(z.number().int().positive()).max(1000).parse(orderedIds),
  );
  revalidateProject();
}

export async function updateTaskAction(
  slug: string,
  taskId: number,
  fields: {
    title: string;
    description: string | null;
    status: TaskStatus;
    commitSha: string | null;
  },
) {
  await requireAdmin();
  const id = await requireProjectId(slug);
  const parsedTaskId = z.number().int().positive().parse(taskId);
  const trimmedDesc = fields.description?.trim() ?? "";
  const sha = fields.commitSha?.trim() ?? "";
  await updateTask(id, parsedTaskId, {
    title: z.string().trim().min(1).max(500).parse(fields.title),
    description: z.string().max(5000).nullable().parse(trimmedDesc || null),
    status: taskStatusSchema.parse(fields.status),
    commitSha: sha ? parseCommitSha(sha) : null,
  });
  revalidateProject();
}

// Thrown as a plain message: the dialog shows it as is (a ZodError would print as JSON).
function parseCommitSha(sha: string): string {
  if (!COMMIT_SHA_RE.test(sha)) {
    throw new Error("Commit must be a git sha (4 to 64 hex characters)");
  }
  return sha.toLowerCase();
}

/** Live Claude terminals for the ticket drawer's Delegate picker. */
export async function delegateTargetsAction(
  slug: string,
): Promise<DelegateTarget[]> {
  await requireAdmin();
  await requireProjectId(slug);
  return delegateTargets(slug);
}

/**
 * Delegate a ticket to a Claude terminal: type a one-line brief into it (it
 * reads the ticket through the local-genie MCP) and record the assignee.
 */
export async function delegateTaskAction(
  slug: string,
  taskId: number,
  terminal: string,
  note: string | null,
  /** /clear the terminal's Claude first, so it starts the ticket on a clean slate (idle terminals only) */
  freshContext = false,
  /** how hard it thinks on it (`/effort`, before the brief); null: as it is */
  effort: Effort | null = null,
  /** the model it works with (`/model`, before the brief); null: as it is */
  model: Model | null = null,
): Promise<{ ok: true; queued: boolean; kept: boolean } | { ok: false; error: string }> {
  await requireAdmin();
  const id = await requireProjectId(slug);
  const task = await getTask(id, z.number().int().positive().parse(taskId));
  if (!task) return { ok: false, error: `No task ${taskId} in project ${slug}` };
  const name = z.string().trim().min(1).max(100).parse(terminal);
  const trimmedNote = z.string().max(2000).parse(note ?? "").trim() || null;
  const level = z.enum(EFFORTS).nullable().parse(effort);
  const family = z.enum(MODELS).nullable().parse(model);
  const fresh = z.boolean().parse(freshContext);
  // Who takes it now (delegateRule): an agent already on another ticket isn't given this one, the Chief of Staff is,
  // whatever it's doing; nobody at a prompt.
  const target = await delegateTarget(name);
  if (!target) return { ok: false, error: `Terminal "${name}" is gone` };
  const { terminal: term, holding } = target;
  const verdict = delegateRule({ name, status: term.status, chief: term.chief, holding }, [task.id], { fresh, tune: !!(family || level) });
  if (verdict.reason) return { ok: false, error: verdict.reason };
  // One ticket at a time, where the project says so (its Access tab): another one under way is the answer.
  const locked = task.status === "in_progress" ? null : await projectLockReason(id, task.id);
  if (locked) return { ok: false, error: locked };
  // A request from the portal still being planned, or its plan not yet approved (src/lib/portal/discovery.ts).
  const planned = task.status === "in_progress" ? null : await discoveryBlockReason(task.id);
  if (planned) return { ok: false, error: planned };
  const how = verdict.tune ? { model: family, effort: level } : {};
  // Returned, not thrown: in production a thrown action error reaches the page redacted.
  try {
    // (in its turn: nothing else typed into it between the /clear, /model, /effort and the brief)
    const status = await inTurn(name, async () => {
      if (fresh) await clearContext(name);
      await tuneAgent(name, how);
      return typeBrief(name, delegateBrief(slug, task, trimmedNote, holding.filter((x) => x.id !== task.id)));
    });
    await assignTask(id, task.id, name, trimmedNote, fresh, how);
    revalidateProject();
    // A working terminal holds the brief until its current turn ends.
    return { ok: true, queued: status === "claude-working", kept: verdict.kept };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Delegate a ticket to a new agent: a fresh Claude terminal named
 * "<project>-<ticket id>", started in the project's folder with the brief as
 * its first prompt (Opus, high effort unless `model` / `effort` say otherwise, auto permissions, as the team's agents).
 */
export async function delegateToNewAgentAction(
  slug: string,
  taskId: number,
  effort: Effort | null = null,
  model: Model | null = null,
): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
  await requireAdmin();
  const id = await requireProjectId(slug);
  const task = await getTask(id, z.number().int().positive().parse(taskId));
  const detail = await getProjectDetail(slug);
  if (!task || !detail) return { ok: false, error: `No task ${taskId} in project ${slug}` };
  const name = newAgentName(slug, task.id);
  const level = z.enum(EFFORTS).nullable().parse(effort) ?? NEW_AGENT.effort;
  const family = z.enum(MODELS).nullable().parse(model) ?? NEW_AGENT.model;
  if ((await listTerminals()).some((t) => t.name === name)) {
    return { ok: false, error: `A terminal "${name}" already exists: pick it under Delegate to` };
  }
  const locked = task.status === "in_progress" ? null : await projectLockReason(id, task.id);
  if (locked) return { ok: false, error: locked };
  const planned = task.status === "in_progress" ? null : await discoveryBlockReason(task.id);
  if (planned) return { ok: false, error: planned };
  try {
    await startAgent(name, detail.project.path, delegateBrief(slug, task, null), { model: family, effort: level });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  await assignTask(id, task.id, name, `a new agent (${family}, ${level} effort) in ${detail.project.path}`);
  revalidateProject();
  return { ok: true, name };
}

/**
 * Delegate several open tickets to one agent, to do one after the other in the order given: a live Claude terminal
 * (`terminal`; a /clear, /model, /effort first as delegateTaskAction does), or a new one (`terminal` null: named after
 * the first ticket, started in the project's folder with the whole list as its first prompt). Every ticket becomes
 * the agent's, its thread saying its place in the batch; the agent moves them to in_progress one at a time.
 */
export async function delegateManyToOneAction(
  slug: string,
  taskIds: number[],
  terminal: string | null,
  note: string | null,
  freshContext = false,
  effort: Effort | null = null,
  model: Model | null = null,
): Promise<{ ok: true; name: string; queued: boolean; kept: boolean } | { ok: false; error: string }> {
  await requireAdmin();
  const id = await requireProjectId(slug);
  const ids = [...new Set(z.array(z.number().int().positive()).min(1).max(30).parse(taskIds))];
  const tasksInOrder = [];
  for (const taskId of ids) {
    const task = await getTask(id, taskId);
    if (!task) return { ok: false, error: `No task ${taskId} in project ${slug}` };
    tasksInOrder.push(task);
  }
  const trimmedNote = z.string().max(2000).parse(note ?? "").trim() || null;
  const level = z.enum(EFFORTS).nullable().parse(effort);
  const family = z.enum(MODELS).nullable().parse(model);
  const fresh = z.boolean().parse(freshContext);
  const name = terminal === null ? newAgentName(slug, ids[0]) : z.string().trim().min(1).max(100).parse(terminal);
  // A live agent as for one ticket (delegateRule): not one on another ticket, the Chief of Staff whatever it's doing.
  let verdict = { tune: true, kept: false };
  let others: TicketRef[] = [];
  if (terminal !== null) {
    const target = await delegateTarget(name);
    if (!target) return { ok: false, error: `Terminal "${name}" is gone` };
    const v = delegateRule({ name, status: target.terminal.status, chief: target.terminal.chief, holding: target.holding }, ids, { fresh, tune: !!(family || level) });
    if (v.reason) return { ok: false, error: v.reason };
    verdict = v;
    others = target.holding.filter((x) => !ids.includes(x.id));
  } else if ((await listTerminals()).some((t) => t.name === name)) {
    return { ok: false, error: `A terminal "${name}" already exists: pick it as the agent instead` };
  }
  // The project's one-at-a-time lock, and a request still being planned (as for one ticket).
  for (const task of tasksInOrder) {
    if (task.status === "in_progress") continue;
    const locked = await projectLockReason(id, task.id);
    if (locked) return { ok: false, error: locked };
    const planned = await discoveryBlockReason(task.id);
    if (planned) return { ok: false, error: `#${task.id}: ${planned}` };
  }
  const brief = delegateManyBrief(slug, tasksInOrder, trimmedNote, others);
  const how =
    terminal === null
      ? { model: family ?? NEW_AGENT.model, effort: level ?? NEW_AGENT.effort }
      : verdict.tune
        ? { model: family, effort: level }
        : {};
  let queued = false;
  try {
    if (terminal === null) {
      const detail = await getProjectDetail(slug);
      if (!detail) return { ok: false, error: `No project ${slug}` };
      await startAgent(name, detail.project.path, brief, { model: family ?? NEW_AGENT.model, effort: level ?? NEW_AGENT.effort });
    } else {
      const status = await inTurn(name, async () => {
        if (fresh) await clearContext(name);
        await tuneAgent(name, how);
        return typeBrief(name, brief);
      });
      queued = status === "claude-working";
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  for (const [i, task] of tasksInOrder.entries()) {
    await assignTask(id, task.id, name, batchNote(i, ids, trimmedNote), terminal !== null && fresh, how);
  }
  revalidateProject();
  return { ok: true, name, queued, kept: verdict.kept };
}

export async function deleteTaskAction(slug: string, taskId: number) {
  await requireAdmin();
  const id = await requireProjectId(slug);
  const parsedTaskId = z.number().int().positive().parse(taskId);
  await deleteTask(id, parsedTaskId);
  await removeTaskAttachmentDir(parsedTaskId);
  revalidateProject();
}

export async function deleteTaskAttachmentAction(
  slug: string,
  attachmentId: number,
) {
  await requireAdmin();
  const id = await requireProjectId(slug);
  const rel = await deleteTaskAttachment(
    id,
    z.number().int().positive().parse(attachmentId),
  );
  if (rel) await removeAttachmentFile(rel);
  revalidateProject();
}

/** What happened to the assignee's notification when a comment was posted. */
export type CommentNotice =
  | { terminal: null }
  /** reopened: the ticket was done and is back in progress while the agent works on the comment */
  | { terminal: string; sent: true; queued: boolean; reopened: boolean }
  | { terminal: string; sent: false; reason: string };

/**
 * Comment on a ticket as the user. If the ticket is delegated to a terminal,
 * the comment is also typed into it (commentBrief) so the agent reads it now;
 * a terminal that can't take it (gone, waiting on a prompt) doesn't block the
 * comment: the reply says why it wasn't told. A done ticket whose agent was
 * told goes back to in progress (the agent sets it done again when finished);
 * one whose agent couldn't be told stays done: nobody is working on it.
 */
export async function addTaskCommentAction(
  slug: string,
  taskId: number,
  body: string,
  /** files follow (uploaded by the page): the agent is told after, by notifyCommentAction */
  withFiles = false,
): Promise<{ commentId: number; notice: CommentNotice | null }> {
  await requireAdmin();
  const id = await requireProjectId(slug);
  const parsedTaskId = z.number().int().positive().parse(taskId);
  const parsedBody = z.string().trim().min(1).max(5000).parse(body);
  const commentId = await addTaskComment(id, parsedTaskId, parsedBody);
  if (commentId == null) throw new Error(`No task ${parsedTaskId} in project ${slug}`);
  revalidateProject();
  if (z.boolean().parse(withFiles)) return { commentId, notice: null };
  return { commentId, notice: await notifyAssignee(id, slug, parsedTaskId, parsedBody, 0) };
}

/** Tell the ticket's agent about a comment whose files have been uploaded since. */
export async function notifyCommentAction(
  slug: string,
  taskId: number,
  commentId: number,
): Promise<CommentNotice> {
  await requireAdmin();
  const id = await requireProjectId(slug);
  const parsedTaskId = z.number().int().positive().parse(taskId);
  const comment = await getTaskComment(parsedTaskId, z.number().int().positive().parse(commentId));
  if (!comment || !(await taskInProject(id, parsedTaskId))) throw new Error(`No comment ${commentId} on task ${taskId}`);
  return notifyAssignee(id, slug, parsedTaskId, comment.body, await commentFileCount(comment.id));
}

async function notifyAssignee(
  projectId: number,
  slug: string,
  taskId: number,
  body: string,
  files: number,
): Promise<CommentNotice> {
  const id = projectId;
  const task = await getTask(id, taskId);
  if (!task?.assignee) return { terminal: null };
  const reopen = task.status === "done";
  try {
    const status = await sendBrief(task.assignee, commentBrief(slug, task, body, reopen, files));
    if (reopen) {
      await setTaskStatus(id, task.id, "in_progress");
      revalidateProject();
    }
    return { terminal: task.assignee, sent: true, queued: status === "claude-working", reopened: reopen };
  } catch (err) {
    return {
      terminal: task.assignee,
      sent: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function deleteTaskCommentAction(slug: string, commentId: number) {
  await requireAdmin();
  const id = await requireProjectId(slug);
  const parsed = z.number().int().positive().parse(commentId);
  const files = await commentFilePaths(parsed);
  // Its files leave with it, from disk too (the rows go by cascade).
  if (await deleteTaskComment(id, parsed)) {
    await Promise.all(files.map((f) => removeAttachmentFile(f).catch(() => {})));
  }
  revalidateProject();
}

export async function reorderTasksAction(slug: string, orderedIds: number[]) {
  await requireAdmin();
  const id = await requireProjectId(slug);
  const ids = z.array(z.number().int().positive()).max(1000).parse(orderedIds);
  await reorderTasks(id, ids);
  revalidateProject();
}

/**
 * Update an app's port, then regenerate + reload Nginx so the change takes
 * effect immediately. Returns the Nginx apply result for UI feedback. Refuses a
 * port another app already has (T241/T242: two apps on one port means one
 * server answers for both), before touching the DB.
 */
export async function setAppPortAction(
  slug: string,
  appId: number,
  port: number | null,
): Promise<NginxApplyResult> {
  await requireAdmin();
  const projectId = await requireProjectId(slug);
  const parsedAppId = z.number().int().positive().parse(appId);
  const parsedPort =
    port === null
      ? null
      : z.number().int().min(1).max(65535).parse(port);

  const taken = await portTakenBy(parsedAppId, parsedPort);
  if (taken) return { ok: false, message: taken };
  await updateAppPort(projectId, parsedAppId, parsedPort);
  const result = await applyNginx();
  revalidateProject();
  revalidatePath("/nginx");
  return result;
}

/**
 * What giving an app a port would do, without doing it (T242): the conflicts
 * (another app's port, a live process's, outside the range, a running app to
 * restart) and the generated include's diff, for the Nginx page's confirm step.
 */
export async function previewAppPortAction(
  slug: string,
  appId: number,
  port: number | null,
): Promise<PortChangePreview> {
  await requireAdmin();
  await requireProjectId(slug);
  const parsedAppId = z.number().int().positive().parse(appId);
  const parsedPort =
    port === null
      ? null
      : z.number().int().min(1).max(65535).parse(port);
  return previewPortChange(parsedAppId, parsedPort);
}

const appIdSchema = z.number().int().positive();
// npm script names: letters/digits and the usual separators (dev, build:prod…).
const scriptNameSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9:._-]+$/, "invalid script name");

/** Load the app's run target (dir/port/slugs), scoped to the owning project. */
async function requireAppTarget(slug: string, appId: number) {
  const projectId = await requireProjectId(slug);
  const parsedAppId = appIdSchema.parse(appId);
  const target = await getAppRunTarget(projectId, parsedAppId);
  if (!target) throw new Error(`Unknown app ${parsedAppId} in project ${slug}`);
  return target;
}

/**
 * Validate a script name AND that the app has it: in its package.json, or, with none, the command set for it
 * (app-command.ts). Returns the command to run in place of `npm run` (null for an npm script).
 */
async function requireScript(
  target: { path: string; projectSlug: string; appSlug: string; runCommand: string | null },
  script: string,
): Promise<{ script: string; command: string | null }> {
  return scriptToRun(target, scriptNameSchema.parse(script));
}

/** Start one app+script (detached, logs to /tmp/projects/<app>-<script>.log). */
export async function startAppAction(
  slug: string,
  appId: number,
  script: string,
): Promise<RunStatus> {
  await requireAdmin();
  const t = await requireAppTarget(slug, appId);
  const parsed = await requireScript(t, script);
  const status = await startApp({
    dir: t.path,
    projectSlug: t.projectSlug,
    appSlug: t.appSlug,
    port: t.port,
    script: parsed.script,
    command: parsed.command,
    run: t.run,
  });
  revalidateProject();
  return status;
}

export async function stopAppAction(
  slug: string,
  appId: number,
  script: string,
): Promise<RunStatus> {
  await requireAdmin();
  const t = await requireAppTarget(slug, appId);
  // Stopping only needs a well-formed name (the unit may be a since-removed script).
  const parsedScript = scriptNameSchema.parse(script);
  const status = await stopApp(t.projectSlug, t.appSlug, parsedScript);
  revalidateProject();
  return status;
}

export async function restartAppAction(
  slug: string,
  appId: number,
  script: string,
): Promise<RunStatus> {
  await requireAdmin();
  const t = await requireAppTarget(slug, appId);
  const parsed = await requireScript(t, script);
  const status = await restartApp({
    dir: t.path,
    projectSlug: t.projectSlug,
    appSlug: t.appSlug,
    port: t.port,
    script: parsed.script,
    command: parsed.command,
    run: t.run,
  });
  revalidateProject();
  return status;
}

/**
 * Set (or clear, with null) the command an app with no package.json runs, by someone signed in (a proposal from its
 * folder is only shown until then: app-command-core.ts). With `port`, an app that has none gets it too, checked as
 * the Port field checks one. Then the include is regenerated and nginx reloaded: an app with a command is routed with
 * its prefix stripped and only for those signed in to the admin, one without as before. A run under way keeps going
 * with the command it was started with.
 */
export async function setAppCommandAction(
  slug: string,
  appId: number,
  command: string | null,
  port?: number | null,
): Promise<NginxApplyResult> {
  await requireAdmin();
  const projectId = await requireProjectId(slug);
  const t = await requireAppTarget(slug, appId);
  const parsedCommand = command === null ? null : checkRunCommand(command);
  if (parsedCommand !== null && (await hasPackageJson(t.path))) {
    return { ok: false, message: `${t.projectSlug}/${t.appSlug || "(root)"} has a package.json: its scripts are what runs.` };
  }
  const parsedPort = port == null ? null : z.number().int().min(1).max(65535).parse(port);
  if (parsedPort !== null && t.port === null) {
    const taken = await portTakenBy(appIdSchema.parse(appId), parsedPort);
    if (taken) return { ok: false, message: taken };
    await updateAppPort(projectId, appIdSchema.parse(appId), parsedPort);
  }
  await updateAppRunCommand(projectId, appIdSchema.parse(appId), parsedCommand);
  const result = await applyNginx();
  revalidateProject();
  revalidatePath("/nginx");
  return result;
}

const runSettingsSchema = z.object({
  isolation: z.enum(RUN_ISOLATIONS),
  image: z.string().trim().regex(IMAGE_RE, "not an image reference").nullable(),
  memMaxMb: z.number().int().min(64).max(1_048_576).nullable(),
  cpus: z.number().min(0.1).max(512).nullable(),
});

/** How an app's scripts run (on the box or in Docker, with caps): taken at each script's next start. */
export async function setAppRunSettingsAction(slug: string, appId: number, settings: unknown): Promise<void> {
  await requireAdmin();
  const projectId = await requireProjectId(slug);
  const run = runSettingsSchema.parse(settings);
  await updateAppRunSettings(projectId, appIdSchema.parse(appId), run);
  revalidateProject();
}

/**
 * Delete a Next.js app's `.next` (its build output and caches). The app's scripts running from here are stopped first
 * (a `next dev` loses its files from under it) and started again after, the delete done or not.
 */
export async function deleteNextDirAction(slug: string, appId: number): Promise<{ restarted: string[] }> {
  await requireAdmin();
  const t = await requireAppTarget(slug, appId);
  if ((await nextDependency(t.path)) === null) {
    throw new Error(`${t.projectSlug}/${t.appSlug || "(root)"} doesn't use Next.js`);
  }
  const scripts = Object.keys(await readScripts(t.path)).filter((s) => scriptNameSchema.safeParse(s).success);
  const statuses = await Promise.all(scripts.map((s) => statusFor(t.projectSlug, t.appSlug, s)));
  const running = scripts.filter((_, i) => statuses[i].running);
  await Promise.all(running.map((s) => stopApp(t.projectSlug, t.appSlug, s)));
  try {
    await removeNextDir(t.path);
  } finally {
    for (const script of running) {
      await startApp({ dir: t.path, projectSlug: t.projectSlug, appSlug: t.appSlug, port: t.port, script, run: t.run });
    }
    revalidateProject();
  }
  return { restarted: running };
}

/**
 * Poll the live run status of all of an app's scripts in one call (no
 * revalidation). One call per app, not per script: the client runs server
 * actions one at a time, so per-script polling on an app with dozens of scripts
 * kept the queue full and starved every other action on the page (Add task…).
 */
export async function appStatusesAction(
  slug: string,
  appId: number,
  scripts: string[],
): Promise<Record<string, RunStatus>> {
  await requireAdmin();
  const t = await requireAppTarget(slug, appId);
  const parsed = z.array(scriptNameSchema).max(500).parse(scripts);
  // Port fallback (see statusForWithPort) so these dots agree with the dashboard
  // when the pid file is stale or the server was started outside the runner.
  const portPids = await listeningPortPids();
  const statuses = await Promise.all(
    parsed.map((s) =>
      statusForWithPort(t.projectSlug, t.appSlug, s, t.port, portPids),
    ),
  );
  return Object.fromEntries(parsed.map((s, i) => [s, statuses[i]]));
}

// ---------------------------------------------------------------------------
// Deploy — build the prod bundle from the current source and restart /admin.
// Dev (/admin-dev) start/stop lives on the Services page (plain systemctl).
// ---------------------------------------------------------------------------

/** Build + deploy prod (optionally running migrations first). Detached. */
export async function deployProdAction(
  migrate: boolean,
): Promise<{ ok: boolean; output?: string; error?: string }> {
  await requireAdmin();
  const result = await startDeploy(z.boolean().parse(migrate));
  revalidatePath("/services");
  return result;
}

/** Poll prod/dev service state + last deploy outcome (no revalidation). */
export async function deployStatusAction(): Promise<DeployStatus> {
  await requireAdmin();
  return deployStatus();
}

// ---------------------------------------------------------------------------
// Agents & pipelines — run markdown-defined agents/pipelines via `claude -p`.
// ---------------------------------------------------------------------------

// One input value per declared input; generous cap for pasted context.
const inputsSchema = z.record(z.string(), z.string().max(50_000));

/** Keep only the values the target actually declares as inputs. */
function pickInputs(
  declared: string[],
  provided: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of declared) out[key] = provided[key] ?? "";
  return out;
}

// A run id is filesystem-safe by construction (see agent-runner newRunId).
const runIdSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._-]+$/, "invalid run id");

const permissionModeSchema = z.enum(
  PERMISSION_MODES as unknown as [PermissionMode, ...PermissionMode[]],
);

// Per-launch overrides from the Run dialog. All optional; null/absent → the
// agent's frontmatter (then a built-in default) decides.
const runConfigSchema = z
  .object({
    maxTurns: z.number().int().min(1).max(1000).nullable().optional(),
    timeoutSec: z.number().int().min(1).max(86_400).nullable().optional(),
    permissionMode: permissionModeSchema.nullable().optional(),
    cwd: z.string().max(1000).nullable().optional(),
  })
  .optional();

/** Start a single agent run (detached). Returns the new run id. */
export async function runAgentAction(
  slug: string,
  inputs: Record<string, string>,
  config?: RunConfig,
): Promise<string> {
  await requireAdmin();
  const parsedSlug = slugSchema.parse(slug);
  const parsedInputs = inputsSchema.parse(inputs);
  const parsedConfig = runConfigSchema.parse(config);
  const agent = (await listAgents()).find((a) => a.slug === parsedSlug);
  if (!agent) throw new Error(`Unknown agent: ${parsedSlug}`);
  return startAgentRun(agent, pickInputs(agent.inputs, parsedInputs), parsedConfig);
}

/** Start a pipeline run (detached). Returns the new run id. */
export async function runPipelineAction(
  slug: string,
  inputs: Record<string, string>,
  config?: RunConfig,
): Promise<string> {
  await requireAdmin();
  const parsedSlug = slugSchema.parse(slug);
  const parsedInputs = inputsSchema.parse(inputs);
  const parsedConfig = runConfigSchema.parse(config);
  const pipeline = (await listPipelines()).find((p) => p.slug === parsedSlug);
  if (!pipeline) throw new Error(`Unknown pipeline: ${parsedSlug}`);
  return startPipelineRun(
    pipeline,
    pickInputs(pipeline.inputs, parsedInputs),
    parsedConfig,
  );
}

/** Re-run a past run with the same inputs (and optional new overrides). */
export async function rerunRunAction(
  runId: string,
  config?: RunConfig,
): Promise<string> {
  await requireAdmin();
  return rerunRun(runIdSchema.parse(runId), runConfigSchema.parse(config));
}

/** One resolved prompt for the dry-run preview. */
export type PromptPreview = { label: string; agent: string; prompt: string };

/**
 * Build the exact prompt(s) a run would send, WITHOUT spawning anything. For a
 * pipeline, later steps show their `{{output}}` placeholders unresolved (those
 * values don't exist until earlier steps run).
 */
export async function previewRunAction(
  kind: AgentKind,
  slug: string,
  inputs: Record<string, string>,
): Promise<PromptPreview[]> {
  await requireAdmin();
  const k = kindSchema.parse(kind);
  const parsedSlug = slugSchema.parse(slug);
  const parsedInputs = inputsSchema.parse(inputs);
  const agents = await listAgents();
  const bodyOf = (agentSlug: string) =>
    agents.find((a) => a.slug === agentSlug)?.body ?? null;

  if (k === "agent") {
    const agent = agents.find((a) => a.slug === parsedSlug);
    if (!agent) throw new Error(`Unknown agent: ${parsedSlug}`);
    const ctx = pickInputs(agent.inputs, parsedInputs);
    return [
      { label: agent.name || agent.slug, agent: agent.slug, prompt: interpolatePrompt(agent.body, ctx) },
    ];
  }

  const pipeline = (await listPipelines()).find((p) => p.slug === parsedSlug);
  if (!pipeline) throw new Error(`Unknown pipeline: ${parsedSlug}`);
  const ctx = pickInputs(pipeline.inputs, parsedInputs);
  return pipeline.steps.map((s) => {
    const body = bodyOf(s.agent);
    return {
      label: s.as ? `${s.as} · ${s.agent}` : s.agent,
      agent: s.agent,
      prompt: body == null ? `⚠ agent "${s.agent}" not found` : interpolatePrompt(body, ctx),
    };
  });
}

/** Stop an in-flight run by id. */
export async function stopRunByIdAction(runId: string): Promise<RunStatus> {
  await requireAdmin();
  return stopRun(runIdSchema.parse(runId));
}

/** Poll a run's live status + structured step progress (for the run console). */
export async function runProgressByIdAction(
  runId: string,
): Promise<{ status: RunStatus; progress: RunProgress | null }> {
  await requireAdmin();
  const id = runIdSchema.parse(runId);
  const [status, progress] = await Promise.all([runStatus(id), readProgress(id)]);
  return { status, progress };
}

/** The run history + currently-active runs, newest first. */
export async function listRunsAction(): Promise<RunSummary[]> {
  await requireAdmin();
  return listRuns();
}

/** Delete a finished run's files (removes it from history). */
export async function deleteRunAction(runId: string): Promise<void> {
  await requireAdmin();
  await deleteRun(runIdSchema.parse(runId));
}

/** Delete every finished (not-running) run. Returns how many were removed. */
export async function clearFinishedRunsAction(): Promise<number> {
  await requireAdmin();
  return clearFinishedRuns();
}

// ---------------------------------------------------------------------------
// Agent/pipeline authoring — CRUD on the raw markdown files.
// ---------------------------------------------------------------------------

const kindSchema = z.enum(["agent", "pipeline"]);
const agentSlugSchema = z
  .string()
  .refine(isValidAgentSlug, "slug must be kebab-case (a-z, 0-9, -)");

// Frontmatter list items (tool/input/output/step names): safe, no separators.
const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]+$/, "invalid name");
// Scalar (single line) values, no newlines to keep the frontmatter intact.
const oneLineSchema = z
  .string()
  .max(1000)
  .refine((s) => !/\r?\n/.test(s), "must be a single line");

// A cwd path: no newlines, and disallow the obvious traversal footgun.
const cwdSchema = z
  .string()
  .max(1000)
  .refine((s) => !/\r?\n/.test(s), "must be a single line")
  .nullable();

const agentFieldsSchema: z.ZodType<AgentFields> = z.object({
  name: oneLineSchema,
  description: oneLineSchema,
  model: oneLineSchema.nullable(),
  tools: z.array(tokenSchema).max(64).nullable(),
  inputs: z.array(tokenSchema).max(64),
  outputs: z.array(tokenSchema).max(64),
  body: z.string().max(MAX_AGENT_BYTES),
  maxTurns: z.number().int().min(1).max(1000).nullable(),
  timeoutSec: z.number().int().min(1).max(86_400).nullable(),
  permissionMode: permissionModeSchema.nullable(),
  cwd: cwdSchema,
});

const pipelineFieldsSchema: z.ZodType<PipelineFields> = z.object({
  name: oneLineSchema,
  description: oneLineSchema,
  inputs: z.array(tokenSchema).max(64),
  steps: z
    .array(z.object({ agent: tokenSchema, as: tokenSchema.nullable() }))
    .min(1)
    .max(64),
  body: z.string().max(MAX_AGENT_BYTES),
});

/** Structured fields of one agent/pipeline (for the visual editor). */
export async function getAgentDefAction(
  kind: AgentKind,
  slug: string,
): Promise<Agent | Pipeline> {
  await requireAdmin();
  return readAgentParsed(kindSchema.parse(kind), agentSlugSchema.parse(slug));
}

/** Create or update an agent/pipeline from structured fields, then refresh. */
export async function saveAgentDefAction(
  kind: AgentKind,
  slug: string,
  fields: AgentFields | PipelineFields,
  create: boolean,
): Promise<void> {
  await requireAdmin();
  const k = kindSchema.parse(kind);
  const parsed =
    k === "pipeline"
      ? pipelineFieldsSchema.parse(fields)
      : agentFieldsSchema.parse(fields);
  await writeAgentFields(k, agentSlugSchema.parse(slug), parsed, {
    create: z.boolean().parse(create),
  });
  revalidatePath("/agents");
}

/** Delete an agent/pipeline file, then refresh the page. */
export async function deleteAgentSourceAction(
  kind: AgentKind,
  slug: string,
): Promise<void> {
  await requireAdmin();
  await deleteAgentSource(kindSchema.parse(kind), agentSlugSchema.parse(slug));
  revalidatePath("/agents");
}

const diagramTitleSchema = z.string().trim().min(1).max(200);
const diagramSourceSchema = z.string().min(1).max(MAX_DIAGRAM_BYTES);
const diagramFormatSchema = z.enum(DIAGRAM_FORMATS).default("mermaid");
const diagramIdSchema = z.number().int().positive();

/** Create a diagram from title + source, then refresh the list. */
export async function createDiagramAction(input: {
  title: string;
  source: string;
  format?: string;
}): Promise<number> {
  await requireAdmin();
  const row = await createDiagram({
    title: diagramTitleSchema.parse(input.title),
    source: diagramSourceSchema.parse(input.source),
    format: diagramFormatSchema.parse(input.format),
  });
  revalidatePath("/diagrams");
  return row.id;
}

/** Update a diagram's title/source, then refresh the list. */
export async function updateDiagramAction(
  id: number,
  patch: { title: string; source: string },
): Promise<void> {
  await requireAdmin();
  await updateDiagram(diagramIdSchema.parse(id), {
    title: diagramTitleSchema.parse(patch.title),
    source: diagramSourceSchema.parse(patch.source),
  });
  revalidatePath("/diagrams");
}

/** Rename a diagram (title only), then refresh the list. */
export async function renameDiagramAction(
  id: number,
  title: string,
): Promise<void> {
  await requireAdmin();
  await renameDiagram(diagramIdSchema.parse(id), diagramTitleSchema.parse(title));
  revalidatePath("/diagrams");
}

/** Soft-delete (archive) a diagram, then refresh the list. */
export async function deleteDiagramAction(id: number): Promise<void> {
  await requireAdmin();
  await archiveDiagram(diagramIdSchema.parse(id));
  revalidatePath("/diagrams");
}

/** Restore a soft-deleted diagram, then refresh the list. */
export async function restoreDiagramAction(id: number): Promise<void> {
  await requireAdmin();
  await restoreDiagram(diagramIdSchema.parse(id));
  revalidatePath("/diagrams");
}

/** Permanently delete a diagram, then refresh the list. */
export async function purgeDiagramAction(id: number): Promise<void> {
  await requireAdmin();
  await purgeDiagram(diagramIdSchema.parse(id));
  revalidatePath("/diagrams");
}

/** Duplicate an agent/pipeline to a new slug, then refresh the page. */
export async function duplicateAgentAction(
  kind: AgentKind,
  fromSlug: string,
  toSlug: string,
): Promise<void> {
  await requireAdmin();
  await duplicateAgentSource(
    kindSchema.parse(kind),
    agentSlugSchema.parse(fromSlug),
    agentSlugSchema.parse(toSlug),
  );
  revalidatePath("/agents");
}
