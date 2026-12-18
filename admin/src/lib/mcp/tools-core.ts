// The Claude connector's tools, their answers (tools-core.test.ts): each returns `{spoken, details?, needs_input?}`, the
// same object as structured content and as a JSON text block (MCP's tools page: a tool returning structured content
// SHOULD also return it serialised). `spoken` comes from spoken-core's templates and passes `spokenRefusal`; `details`
// are fixed fields for a screen. Pure. Step 1: three read-only tools. See AGENTS.md "The Claude connector".

import { factorySpoken, projectsSpoken, recentTasksSpoken, speakableName, SPOKEN_ERRORS, spokenRefusal, type FactoryFacts } from "./spoken-core";

export type NeedsInput = { question: string; choices: string[] };
export type ToolOutput = { spoken: string; details?: Record<string, unknown>; needs_input?: NeedsInput };

export type ToolName = "list_projects" | "get_factory_status" | "list_recent_tasks";

/** What each tool says of itself in tools/list. Read-only, closed world: Claude may allow them once and for all. */
export const TOOL_META: Record<ToolName, { title: string; description: string }> = {
  list_projects: {
    title: "Projets de l'usine",
    description:
      "List the projects this software factory knows, each with a short name. Returns `spoken`, one or two French sentences to read aloud as they are, and `details` (every project's slug and name) for a screen.",
  },
  get_factory_status: {
    title: "État de l'usine",
    description:
      "The software factory's state now: whether its Chief of Staff (the agent that runs the work) is running, its open threads and those waiting for the owner, decisions waiting, tickets in progress, staff at work. Returns `spoken` (French, to read aloud as it is) and `details`.",
  },
  list_recent_tasks: {
    title: "Tâches récentes",
    description:
      "The last 5 tasks started by voice through this connector, or (waiting_only) those waiting for the owner's answer. Returns `spoken` (French, to read aloud as it is) and `details`.",
  },
};

/** The answer a tool sends: the object as structured content and as a JSON text block. */
export function toolResult(out: ToolOutput, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(out) }],
    structuredContent: out,
    ...(isError ? { isError: true as const } : {}),
  };
}

/** A sentence that can't be read aloud never leaves: the error's own sentence instead (a bug in a template). */
function checked(spoken: string): string {
  return spokenRefusal(spoken) === null ? spoken : SPOKEN_ERRORS.failed;
}

export function projectsOutput(list: readonly { slug: string; name: string | null }[]): ToolOutput {
  const names = list.map((p) => p.name?.trim() || p.slug);
  return {
    spoken: checked(projectsSpoken(names)),
    details: { count: list.length, projects: list.map((p) => ({ slug: p.slug, name: p.name?.trim() || p.slug, spoken: speakableName(p.name?.trim() || p.slug) })) },
  };
}

export function factoryOutput(f: FactoryFacts, chiefPage: string | null): ToolOutput {
  return {
    spoken: checked(factorySpoken(f)),
    details: {
      chief: f.chief,
      threads: { working: f.threadsWorking, needsYou: f.threadsNeedYou },
      decisionsWaiting: f.decisionsWaiting,
      ticketsInProgress: f.ticketsInProgress,
      staffActive: f.staffActive,
      ...(chiefPage ? { link: chiefPage } : {}),
    },
  };
}

/** A voice task as list_recent_tasks shows it (from step 2: a thread with the Chief of Staff started by voice). */
export type VoiceTask = { ref: string; project: string | null; state: string; spoken: string };

export function recentTasksOutput(tasks: readonly VoiceTask[], waitingOnly: boolean): ToolOutput {
  return {
    spoken: checked(recentTasksSpoken(tasks.length, waitingOnly)),
    details: { waitingOnly, tasks: tasks.slice(0, 5) },
  };
}

/** A tool that couldn't answer: its sentence, as an error result. */
export const errorOutput = (spoken: string): ToolOutput => ({ spoken: checked(spoken) });
