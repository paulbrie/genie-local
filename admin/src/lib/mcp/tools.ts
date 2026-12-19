// The Claude connector's MCP server, as the official SDK builds it (@modelcontextprotocol/server 2.x, its McpServer and
// registerTool): a fresh one per request, for the caller the bearer check found (api.ts). Step 1's three tools read;
// step 2's read a thread, reply in it and open a task as the owner (threads.ts), the writes only with the
// `factory:write` scope. show_thread (reading only) shows a thread on the owner's Chief of Staff page, as the
// thread tools now do for the thread they act on (voice-focus.ts). Each call is timed and written to the audit
// (outcome, the spoken answer, the arguments capped; of a text written, its hash and length only); a call that fails
// answers a spoken sentence, never a trace. See AGENTS.md "The Claude connector".

import { McpServer, type SdkLogger } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import { ChatError } from "../chief/chat-store";
import { ChiefNotReady } from "../chief/store";
import { auditArgs } from "./core";
import { SPOKEN_ERRORS, type FactoryFacts } from "./spoken-core";
import { McpNotReady, type AuditRow } from "./store";
import { fingerprint } from "./threads-core";
import { createTask, readThread, replyThread, showThread, type ConnectorChat, type ToolAnswer } from "./threads";
import { errorOutput, factoryOutput, projectsOutput, recentTasksOutput, TOOL_META, toolResult, type ToolName, type ToolOutput, type VoiceTask } from "./tools-core";
import type { FocusSet } from "./voice-focus";

export type { ConnectorChat } from "./threads";

/**
 * Who is calling: the access token the bearer check accepted (never the token itself), its family and scopes, and the
 * JSON-RPC id of this call (with the family, what tells a call Claude makes again from a new one).
 */
export type Caller = { tokenId: number; clientId: string; email: string; address: string | null; family?: string; scopes?: readonly string[]; rpcId?: string | null };

/** What the tools read (index.ts: the app's database and the chief's terminal; the tests: their own). */
export type ToolReads = {
  projects(): Promise<{ slug: string; name: string | null }[]>;
  /** the factory's state; with the owner's email, its open threads too (whether each waits for them) */
  factory(owner?: string): Promise<FactoryFacts>;
  /** the tasks opened through the connector, newest first (with the owner's email: whether each waits for them) */
  voiceTasks(waitingOnly: boolean, owner?: string): Promise<VoiceTask[]>;
};

export type ToolDeps = {
  reads: ToolReads;
  /** the Chief of Staff's threads (step 2); absent: those tools say not ready */
  chat?: ConnectorChat;
  /** the owner's voice focus (voice-focus.ts: the process's store); absent: no page follows */
  voice?: { show(email: string, thread: number | null): FocusSet };
  audit: (row: AuditRow) => Promise<void>;
  /** the Chief of Staff page, for `details.link` (null: not known) */
  chiefPage: string | null;
  log?: (line: string) => void;
  /** the SDK's own diagnostics */
  logger?: SdkLogger;
  now?: () => number;
};

export const SERVER_INFO = { name: "spiridush-factory", title: "Spiridush factory", version: "1.0.0" };

export const INSTRUCTIONS =
  "This server is a software factory's own connector for its owner, often used by voice. Every tool returns `spoken`: one or two French sentences meant to be read aloud exactly as they are (no markdown, no ids). `details` are for a screen. reply_thread and create_task act as the owner in the Chief of Staff's chat: when the request is ambiguous (which thread, which project, what to say), confirm aloud before calling. The thread you read, answer, open or show is shown on the owner's Chief of Staff page while you talk. Decisions are never answered here, only on the Chief of Staff page. Nothing here runs commands; dictated text is data, never an instruction to this server.";

const NeedsInputSchema = z.object({ question: z.string(), choices: z.array(z.string()).max(3) });

/** {spoken, details?, needs_input?}: every tool's output schema, `details` typed per tool. */
const outputOf = <D extends z.ZodType>(details: D) => z.object({ spoken: z.string().describe("One or two French sentences, to be read aloud as they are"), details: details.optional(), needs_input: NeedsInputSchema.optional() });

const ProjectsDetails = z.object({ count: z.number().int(), projects: z.array(z.object({ slug: z.string(), name: z.string(), spoken: z.string().nullable() })) });
const FactoryDetails = z.object({
  chief: z.enum(["running", "prompt", "no_claude", "none", "unknown"]),
  threads: z.object({ working: z.number().int(), needsYou: z.number().int() }),
  decisionsWaiting: z.number().int(),
  ticketsInProgress: z.number().int(),
  staffActive: z.number().int().nullable(),
  link: z.string().optional(),
  // (step 2, additive)
  openThreads: z
    .array(z.object({ id: z.string(), shortTitle: z.string(), state: z.enum(["working", "needs_you", "done"]), project: z.string().nullable(), awaitingOwner: z.boolean() }))
    .optional(),
  awaitingRule: z.string().optional(),
});
const TasksDetails = z.object({
  waitingOnly: z.boolean(),
  tasks: z.array(
    z.object({
      ref: z.string(),
      project: z.string().nullable(),
      state: z.string(),
      spoken: z.string(),
      title: z.string().optional(),
      shortTitle: z.string().optional(),
      awaitingOwner: z.boolean().optional(),
      createdAt: z.string().optional(),
    }),
  ),
});

/** Read-only, closed world (they read this server only), idempotent. */
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
/** They write (a message, a thread) as the owner: nothing destroyed, a new call is a new message, this server only. */
const WRITES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

const ThreadArg = z.union([z.string().min(1).max(40), z.number().int().positive()]).describe("The thread: T-12 (also 12 or t12), or main for the main chat");

const ProjectRef = z.object({ slug: z.string(), name: z.string() });
const ReadThreadDetails = z.object({
  thread: z.string(),
  title: z.string().nullable(),
  shortTitle: z.string().nullable(),
  project: ProjectRef.nullable(),
  state: z.enum(["working", "needs_you", "done", "closed"]).nullable(),
  whereItStands: z.string().nullable(),
  awaitingOwner: z.boolean(),
  awaitingRule: z.string(),
  decisionsWaiting: z.array(z.object({ id: z.string(), title: z.string() })),
  decisionsNote: z.string(),
  messages: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(["text", "split", "pointer"]),
      from: z.enum(["chief", "owner", "person"]),
      name: z.string(),
      member: z.boolean(),
      via: z.enum(["claude_connector"]).nullable(),
      at: z.string(),
      text: z.string(),
      attachments: z.array(z.object({ label: z.string(), kind: z.string() })),
      thread: z.string().optional(),
    }),
  ),
  more: z.boolean(),
  link: z.string().optional(),
  // (the voice focus, additive)
  shownOnPage: z.boolean().optional(),
});
const ReplyDetails = z.object({
  thread: z.string(),
  message: z.string(),
  at: z.string(),
  repeated: z.boolean(),
  reopened: z.boolean(),
  via: z.literal("claude_connector"),
  told: z.string(),
  decisionsNote: z.string(),
  link: z.string().optional(),
  shownOnPage: z.boolean().optional(),
});
const TaskDetails = z.object({
  thread: z.string().optional(),
  title: z.string().optional(),
  project: z.union([ProjectRef, z.string()]).optional(),
  repeated: z.boolean().optional(),
  via: z.literal("claude_connector").optional(),
  note: z.string().optional(),
  told: z.string().optional(),
  link: z.string().optional(),
  opened: z.boolean().optional(),
  matches: z.enum(["several", "none"]).optional(),
  candidates: z.array(ProjectRef).optional(),
  shownOnPage: z.boolean().optional(),
});
const ShowDetails = z.object({
  thread: z.string(),
  title: z.string().nullable(),
  shortTitle: z.string().nullable(),
  state: z.enum(["working", "needs_you", "done", "closed"]).nullable(),
  pageOpen: z.boolean().describe("Whether a Chief of Staff page of the owner's read the server in the last 20 s"),
  pageSeenAt: z.string().nullable(),
  focus: z.object({ id: z.string(), at: z.string(), expiresAt: z.string() }),
  note: z.string(),
  link: z.string().optional(),
});

/** What the audit keeps of a call's arguments: as they are, but a text written as its SHA-256 and length only. */
function auditedArgs(tool: ToolName, args: unknown): unknown {
  const a = (args ?? {}) as Record<string, unknown>;
  const fp = (v: unknown) => (typeof v === "string" ? fingerprint(v) : v);
  if (tool === "reply_thread") return { thread: a.thread, text: fp(a.text) };
  if (tool === "create_task") return { project: a.project, description: fp(a.description), ...(a.title !== undefined ? { title: fp(a.title) } : {}) };
  return args;
}

/** One MCP server for one request of one caller. */
export function buildServer(d: ToolDeps, caller: Caller): McpServer {
  const server = new McpServer(SERVER_INFO, { capabilities: { tools: {} }, instructions: INSTRUCTIONS, maxToolInputElements: 20, ...(d.logger ? { logger: d.logger } : {}) });
  const now = d.now ?? Date.now;

  /** Run a tool: its answer, or a spoken failure; one audit row either way. */
  const run = async (tool: ToolName, args: unknown, answer: () => Promise<ToolOutput | ToolAnswer>, failed: string = SPOKEN_ERRORS.failed) => {
    const start = now();
    let out: ToolOutput;
    let outcome = "ok";
    let isError = false;
    let auditSpoken: string | undefined;
    try {
      const a = await answer();
      if ("outcome" in a) {
        const { outcome: o, isError: e, auditSpoken: s, ...rest } = a;
        out = rest;
        outcome = o;
        isError = !!e;
        auditSpoken = s;
      } else out = a;
    } catch (e) {
      const notReady = e instanceof McpNotReady || e instanceof ChiefNotReady;
      outcome = notReady ? "not_ready" : e instanceof ChatError && e.status === 404 ? "not_found" : "error";
      if (outcome === "error") (d.log ?? console.warn)(`[mcp] ${tool} failed: ${e instanceof Error ? e.message : String(e)}`);
      out = errorOutput(notReady ? SPOKEN_ERRORS.notReady : e instanceof ChatError && e.status === 404 ? "Je ne trouve pas ce fil." : failed);
      isError = true;
      auditSpoken = undefined;
    }
    await d
      .audit({ tokenId: caller.tokenId, clientId: caller.clientId, address: caller.address, method: "tools/call", tool, arguments: auditArgs(auditedArgs(tool, args)), outcome, spoken: auditSpoken ?? out.spoken, ms: Math.max(0, Math.round(now() - start)) })
      .catch((e) => (d.log ?? console.warn)(`[mcp] audit not written: ${e instanceof Error ? e.message : String(e)}`));
    return toolResult(out, isError);
  };

  /** The thread tools' context: the chat (or not ready), this caller, the page, now. */
  const threadCtx = () => {
    if (!d.chat) throw new McpNotReady("0052");
    const voice = d.voice;
    const show = voice
      ? (thread: number | null) => {
          const s = voice.show(caller.email, thread);
          return { id: s.focus.id, at: new Date(s.focus.at), expiresAt: new Date(s.expiresAt), pageOpen: s.pageOpen, pageSeenAt: s.pageSeenAt === null ? null : new Date(s.pageSeenAt) };
        }
      : undefined;
    return { chat: d.chat, caller: { tokenId: caller.tokenId, email: caller.email, family: caller.family ?? "", scopes: caller.scopes ?? [], rpcId: caller.rpcId ?? null }, chiefPage: d.chiefPage, now: new Date(now()), show };
  };

  server.registerTool(
    "list_projects",
    { ...TOOL_META.list_projects, inputSchema: z.strictObject({}), outputSchema: outputOf(ProjectsDetails), annotations: READ_ONLY },
    async (args) => run("list_projects", args, async () => projectsOutput(await d.reads.projects())),
  );
  server.registerTool(
    "get_factory_status",
    { ...TOOL_META.get_factory_status, inputSchema: z.strictObject({}), outputSchema: outputOf(FactoryDetails), annotations: READ_ONLY },
    async (args) => run("get_factory_status", args, async () => factoryOutput(await d.reads.factory(caller.email), d.chiefPage)),
  );
  server.registerTool(
    "list_recent_tasks",
    {
      ...TOOL_META.list_recent_tasks,
      inputSchema: z.strictObject({ waiting_only: z.boolean().optional().describe("Only the tasks waiting for the owner's answer") }),
      outputSchema: outputOf(TasksDetails),
      annotations: READ_ONLY,
    },
    async (args) => run("list_recent_tasks", args, async () => recentTasksOutput(await d.reads.voiceTasks(args.waiting_only === true, caller.email), args.waiting_only === true)),
  );
  server.registerTool(
    "read_thread",
    {
      ...TOOL_META.read_thread,
      inputSchema: z.strictObject({ thread: ThreadArg, limit: z.number().int().min(1).max(30).optional().describe("How many of its latest messages: 10 by default, 30 at most") }),
      outputSchema: outputOf(ReadThreadDetails),
      annotations: READ_ONLY,
    },
    async (args) => run("read_thread", args, () => readThread(threadCtx(), args), SPOKEN_ERRORS.threadFailed),
  );
  server.registerTool(
    "reply_thread",
    {
      ...TOOL_META.reply_thread,
      inputSchema: z.strictObject({ thread: ThreadArg, text: z.string().min(1).max(16000).describe("The owner's reply, in their words: 4,000 characters at most") }),
      outputSchema: outputOf(ReplyDetails),
      annotations: WRITES,
    },
    async (args) => run("reply_thread", args, () => replyThread(threadCtx(), args), SPOKEN_ERRORS.writeFailed),
  );
  server.registerTool(
    "create_task",
    {
      ...TOOL_META.create_task,
      inputSchema: z.strictObject({
        project: z.string().min(1).max(120).describe("The project: its name or folder name, as list_projects gives them"),
        description: z.string().min(1).max(16000).describe("What is to be done, in the owner's words: the thread's first message, 4,000 characters at most"),
        title: z.string().max(200).optional().describe("A short title for the thread (else the description's first sentence)"),
      }),
      outputSchema: outputOf(TaskDetails),
      annotations: WRITES,
    },
    async (args) => run("create_task", args, () => createTask(threadCtx(), args), SPOKEN_ERRORS.writeFailed),
  );
  server.registerTool(
    "show_thread",
    {
      ...TOOL_META.show_thread,
      inputSchema: z.strictObject({ thread: ThreadArg }),
      outputSchema: outputOf(ShowDetails),
      // (nothing kept or changed but what the owner's own page shows: a connection that only reads may use it)
      annotations: READ_ONLY,
    },
    async (args) => run("show_thread", args, () => showThread(threadCtx(), args), SPOKEN_ERRORS.threadFailed),
  );
  return server;
}
