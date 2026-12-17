// What the terminal shows, whatever it comes from: the chief of staff (its terminal's state), the conversation with it,
// its team of agents, the tickets in progress and the box. A source (demo or live) keeps a Snapshot up to date and
// sends what the owner submits; the app only reads snapshots. Every text in a snapshot is already cleaned
// (clean.ts) by the source that made it.

/** What the chief of staff's terminal is doing, as the admin reads its pane. */
export type CosStatus =
  | "working" // mid-turn ("esc to interrupt")
  | "ready" // at its prompt
  | "background" // at its prompt, with agents or shells it started still running
  | "prompt" // blocked on a choice in its terminal: a permission, a plan, a question with options
  | "not-claude" // its terminal is open but Claude isn't running there
  | "missing" // no chief of staff terminal
  | "unknown"; // not read yet, or the admin can't be reached

export type Cos = {
  /** its terminal's name, which is where a message goes */
  name: string;
  status: CosStatus;
  /** when this status was first seen, ms */
  since: number;
  /** what runs in its background, as its footer counts it: "2 agents, 1 shell" */
  background: string | null;
  /** while status is "prompt": the lines of its screen that ask, newest last */
  prompt: string[] | null;
};

/** A tool call of the chief of staff's, folded between its words: the tool, and what it worked on. */
export type Step = { tool: string; text: string };

export type Part = { kind: "text"; text: string } | { kind: "steps"; steps: Step[] };

/**
 * What the transcript holds that neither the owner nor the chief of staff said: an agent handing back its report, a
 * background task ending, another session's message, a compaction; and what the owner did in its terminal rather than
 * said (a slash command, a shell command, an interruption). Shown as one line, never as the owner's words.
 */
export type NoteKind = "handback" | "task" | "peer" | "compact" | "command" | "shell" | "interrupt";
export type Note = {
  kind: NoteKind;
  /** a few words: the agent's or the task's name, who wrote, the command */
  title: string;
  /** what it says, as Markdown (a report, a result, a message): shown when it is opened */
  body: string | null;
  /** how a task ended */
  status?: "done" | "failed" | "stopped";
  /** the agent it is about, when known (by its id) */
  agent?: string | null;
};

/** One turn of the conversation: what the owner said, what the chief of staff said and did until the next one, or a note. */
export type Turn = {
  id: string;
  role: "owner" | "cos" | "note";
  at: number;
  parts: Part[];
  /** bumped whenever its parts change, so its laid-out rows are made again */
  rev: number;
  /** its words are still arriving */
  streaming?: boolean;
  /** a message typed here: on its way, delivered, or refused (with why) */
  delivery?: "sending" | "sent" | "failed";
  error?: string;
  /** role "note": what it is */
  note?: Note;
};

export type ModelFamily = "fable" | "opus" | "sonnet" | "haiku" | "other";
export type AgentRole = "advisor" | "worker";
export type AgentState = "running" | "quiet" | "done" | "failed" | "stopped";

export type Agent = {
  id: string;
  /** its brief's first line */
  title: string;
  /** a few words for it: the description the chief of staff gave it, else made from its brief (names.ts) */
  name: string;
  family: ModelFamily;
  role: AgentRole;
  state: AgentState;
  startedAt: number | null;
  /** its last line, ms */
  lastAt: number | null;
  /** start to its last line; to now while it runs */
  durationMs: number;
  /** what it is doing (running), its report's first line (done), the error (failed) */
  doing: string | null;
  /** the agent that started it, when shown too; null: the chief of staff's own */
  parent: string | null;
  toolCalls: number;
  /** how full its context is, tokens */
  context: number;
};

/** An agent's story, for its panel: a few sentences, what it does now, its brief and its report. */
export type AgentStory = {
  lines: string[];
  now: string | null;
  /** which layer: a model's summary, or its own notes and commands; and why */
  note: string;
  brief: string | null;
  report: string | null;
  steps: string[];
};

export type Ticket = { id: number; project: string; title: string; status: "in_progress" | "open" | "done"; assignee: string | null; at: number | null };

export type Tickets = { inProgress: Ticket[]; open: number; done: Ticket[]; known: boolean };

export type Box = {
  memTotal: number;
  memAvailable: number;
  /** the share of all cores in use, 0–1, oldest first, one a sample (every 2 s) */
  cpu: number[];
  /** the same, a minute a value, oldest first, from the box's stats history (NaN: a minute not recorded); [] for none */
  cpuMinutes: number[];
  cores: number;
  load: number;
  /** the root file system, bytes; null where it can't be read */
  disk: { total: number; free: number; used: number } | null;
  known: boolean;
};

export type Conn = { state: "ok" | "connecting" | "error"; message: string | null; at: number | null };

/** What a part of the screen has to show, and when it can't, why. */
export type Coverage = { conversation: string | null; team: string | null; tickets: string | null; box: string | null };

export type Snapshot = {
  mode: "demo" | "live";
  cos: Cos;
  turns: Turn[];
  agents: Agent[];
  tickets: Tickets;
  box: Box;
  conn: Conn;
  /** null where the part is shown; else a sentence saying why it can't be */
  missing: Coverage;
  /** bumped on every change */
  rev: number;
};

export type SendResult = { ok: true; note?: string } | { ok: false; reason: string };

/**
 * Where the data comes from and where messages go. A source calls `changed` whenever its snapshot changed; the app
 * reads `snapshot()` when it draws. `send` is called only with what the owner typed and submitted.
 */
export interface Source {
  readonly mode: "demo" | "live";
  /** whether a message keeps its line breaks on the way; when false they become spaces, and the composer says so */
  readonly multiline: boolean;
  /** where a message goes, in a few words ("the Chief of Staff terminal, through the admin") */
  readonly target: string;
  snapshot(): Snapshot;
  start(changed: () => void): void;
  stop(): void;
  send(text: string): Promise<SendResult>;
  story(agentId: string): Promise<AgentStory | null>;
}

export const emptyBox = (): Box => ({ memTotal: 0, memAvailable: 0, cpu: [], cpuMinutes: [], cores: 0, load: 0, disk: null, known: false });
export const emptyTickets = (): Tickets => ({ inProgress: [], open: 0, done: [], known: false });
