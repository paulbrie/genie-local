// The real chief of staff, through what the admin already offers (no file of Claude's is read here):
//   GET  /api/terminals                       its terminal: the one marked Chief of Staff, its state, its background
//   GET  /api/terminals/<name>                its screen, only while it shows a choice, to show what the choice is
//   GET  /api/claude/team?terminal=<n>&strict=1   its agents, and its session's id (the admin's registry)
//   GET  /api/claude/team?session=&agent=&story=1 an agent's story, only while its panel is open
//   GET  /api/claude/sessions/transcript?project=&id=  the conversation (the whole transcript: see README, "Live")
//   GET  /api/widgets/tickets                 tickets in progress
//   POST /api/terminals/<name> {text} {key}   a message the owner submitted, typed and then Enter
// The box's memory, CPU and disk are read here. Polls are spaced by what is going on: quicker while the chief of staff
// works or agents run, slower when nothing moves. `readOnly` sends nothing, ever: no POST leaves this process.

import { cleanLine, safe, safeLine } from "../clean.ts";
import { agentCallsOf, sameMessage, type TranscriptMessage, turnsOf } from "../conversation.ts";
import type { Agent, AgentStory, Cos, CosStatus, ModelFamily, Snapshot, Source, Ticket, Turn } from "../model.ts";
import { emptyBox, emptyTickets } from "../model.ts";
import { type AgentCall, firstLine, keyOf, nameAgents, sameBrief, settleAgents } from "../names.ts";
import { promptLines } from "../screen.ts";
import { createBoxSampler } from "../sys.ts";
import { type Admin, AdminError, createAdmin } from "./admin.ts";

type TermRow = { name: string; status: string; chief?: boolean; dead?: boolean; cwd?: string; background?: string | null };
type TeamAgentRow = {
  id: string;
  title: string;
  family: string;
  role: string;
  state: string;
  startedAt: string | null;
  lastAt: string | null;
  durationMs: number | null;
  doing: string | null;
  parent?: string | null;
  toolCalls?: number;
  tokens?: { context?: number };
};
type TeamAnswer = {
  team: { session: { id: string; project: string; cwd: string | null }; agents: TeamAgentRow[] } | null;
  terminal?: { name: string; session: string | null; hasAgents: boolean };
};
type TicketsAnswer = {
  open: number;
  tasks: { id: number; slug: string; title: string; status: string; assignee: string | null }[];
  done: { id: number; slug: string; title: string; status: string; assignee: string | null; at: string }[];
};

export type LiveOptions = {
  admin?: Admin;
  terminal?: string;
  now?: () => number;
  boxSampler?: () => import("../model.ts").Box;
  /** nothing is sent: `send` refuses, and the admin is never asked to POST */
  readOnly?: boolean;
  /** names learnt in earlier runs (a brief's key → the chief of staff's description of it); told of new ones */
  names?: ReadonlyMap<string, string>;
  onNames?: (names: Map<string, string>) => void;
};

const STATUS: Record<string, CosStatus> = {
  "claude-working": "working",
  "claude-idle": "ready",
  "claude-background": "background",
  "claude-input": "prompt",
  idle: "not-claude",
  busy: "not-claude",
};

const FAMILIES = new Set(["fable", "opus", "sonnet", "haiku"]);
const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) || null : null);
/** Claude Code's folder for a working directory: every character but letters and digits as a dash. */
export const projectSlug = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, "-");

export function agentOf(a: TeamAgentRow): Agent {
  const state = (["running", "quiet", "done", "failed", "stopped"].includes(a.state) ? a.state : "stopped") as Agent["state"];
  const title = safeLine(a.title, 200) || "(no brief)";
  return {
    id: String(a.id),
    title,
    name: title,
    family: (FAMILIES.has(a.family) ? a.family : "other") as ModelFamily,
    role: a.role === "advisor" ? "advisor" : "worker",
    state,
    startedAt: ms(a.startedAt),
    lastAt: ms(a.lastAt),
    durationMs: a.durationMs ?? 0,
    doing: a.doing ? safeLine(a.doing, 300) : null,
    parent: a.parent ?? null,
    toolCalls: a.toolCalls ?? 0,
    context: a.tokens?.context ?? 0,
  };
}

/** Each note of an agent's end tied to its agent: by the name the chief of staff gave it, its brief, or its report. */
export function tieNotes(turns: readonly Turn[], agents: readonly Agent[]): Turn[] {
  return turns.map((t) => {
    if (t.role !== "note" || (t.note?.kind !== "handback" && t.note?.kind !== "task") || t.note.agent) return t;
    const n = t.note;
    const report = n.body ? firstLine(n.body) : null;
    const before = agents.filter((a) => (a.startedAt ?? 0) <= t.at + 60_000);
    const a =
      before.find((x) => keyOf(x.name) === keyOf(n.title)) ??
      before.find((x) => sameBrief(x.title, n.title)) ??
      (report ? before.find((x) => x.doing && keyOf(x.doing) === keyOf(report)) : undefined);
    return a ? { ...t, note: { ...n, agent: a.id } } : t;
  });
}

export function createLiveSource(o: LiveOptions = {}): Source {
  const base = o.admin ?? createAdmin();
  // read-only: the admin it is given can't POST either, whatever calls it
  const admin: Admin = o.readOnly
    ? {
        ...base,
        post: () => Promise.reject(new Error("read-only: nothing is sent")),
      }
    : base;
  const now = o.now ?? Date.now;
  const sampleBox = o.boxSampler ?? createBoxSampler();
  let changed: () => void = () => {};
  let rev = 1;
  let stopped = true;
  const timers = new Set<NodeJS.Timeout>();
  const bump = () => {
    rev++;
    changed();
  };

  const cos: Cos = { name: o.terminal ?? "", status: "unknown", since: now(), background: null, prompt: null };
  let cwd: string | null = null;
  let session: string | null = null;
  let project: string | null = null;
  let turns: Turn[] = [];
  /** messages sent from here, shown until the transcript has them */
  const pending: Turn[] = [];
  let agents: Agent[] = [];
  /** the chief of staff's Agent calls seen, and the names learnt (a brief's key → its description) */
  let calls: AgentCall[] = [];
  const names = new Map(o.names ?? []);
  let tickets = emptyTickets();
  let box = emptyBox();
  let conn: Snapshot["conn"] = { state: "connecting", message: null, at: null };
  const missing: Snapshot["missing"] = { conversation: "Reading the conversation…", team: "Reading the team…", tickets: null, box: null };
  let transcriptSig = "";
  let sentAt = 0;

  const fail = (e: unknown) => {
    conn = { state: "error", message: safeLine(e instanceof Error ? e.message : String(e), 200), at: conn.at };
  };
  const ok = () => {
    conn = { state: "ok", message: null, at: now() };
  };

  /** A poll: runs `fn`, then again after `delay()`. Its kick runs it now (or right after the run under way). */
  function every(fn: () => Promise<unknown>, delay: () => number) {
    let running = false;
    let again = false;
    let next: NodeJS.Timeout | null = null;
    const run = async () => {
      if (stopped) return;
      if (next) {
        clearTimeout(next);
        timers.delete(next);
        next = null;
      }
      if (running) {
        again = true;
        return;
      }
      running = true;
      try {
        await fn();
      } catch (e) {
        fail(e);
        bump();
      } finally {
        running = false;
      }
      if (stopped) return;
      if (again) {
        again = false;
        return void run();
      }
      const t = setTimeout(() => {
        timers.delete(t);
        next = null;
        void run();
      }, delay());
      next = t;
      timers.add(t);
    };
    return run;
  }
  const noop = async () => {};
  const polls = { terminal: noop, team: noop, transcript: noop, tickets: noop, box: noop };

  async function readTerminal() {
    const { terminals } = await admin.get<{ terminals: TermRow[] }>("/api/terminals");
    ok();
    const t = o.terminal ? terminals.find((x) => x.name === o.terminal) : terminals.find((x) => x.chief);
    const before = cos.status;
    if (!t) {
      cos.name = o.terminal ?? "";
      cos.status = "missing";
      // nothing to read until there is one: say so, not "reading…"
      if (!turns.length) missing.conversation = o.terminal ? `No terminal called "${o.terminal}".` : "No terminal is marked Chief of Staff. Set one in the admin (a terminal's menu: Set as Chief of Staff).";
      if (!agents.length) missing.team = "No chief of staff, no team.";
    } else {
      // found it: its team (and through it, its conversation) now, not at the team's next turn
      if (cos.name !== t.name) setTimeout(() => void polls.team(), 0);
      if (before === "missing") {
        if (!turns.length) missing.conversation = "Reading the conversation…";
        if (!agents.length) missing.team = "Reading the team…";
      }
      cos.name = t.name;
      cwd = t.cwd ?? cwd;
      cos.status = t.dead ? "not-claude" : (STATUS[t.status] ?? "unknown");
      cos.background = t.background && t.background !== "work" ? safeLine(t.background, 60) : null;
    }
    if (cos.status !== before) {
      cos.since = now();
      void polls.transcript(); // the turn it just finished, or the one it started
    }
    if (cos.status === "prompt" && t) {
      const screen = await admin.get<{ content: string }>(`/api/terminals/${encodeURIComponent(t.name)}`);
      cos.prompt = promptLines(screen.content ?? "").map((l) => safeLine(l, 300));
    } else cos.prompt = null;
    bump();
  }

  async function readTeam() {
    if (!cos.name) return;
    const answer = await admin.get<TeamAnswer>(`/api/claude/team?terminal=${encodeURIComponent(cos.name)}&strict=1`);
    ok();
    const sid = answer.terminal?.session ?? answer.team?.session.id ?? null;
    const newSession = sid !== session;
    if (newSession) {
      session = sid;
      transcriptSig = "";
    }
    project = answer.team?.session.project ?? (answer.team?.session.cwd ? projectSlug(answer.team.session.cwd) : cwd ? projectSlug(cwd) : project);
    agents = (answer.team?.agents ?? []).map(agentOf);
    missing.team = null;
    if (!session) missing.conversation = `The admin doesn't know which Claude session runs in "${cos.name}", so its conversation can't be read.`;
    bump();
    if (newSession && session) setTimeout(() => void polls.transcript(), 0);
  }

  async function transcript() {
    if (!session || !project) return;
    const answer = await admin.get<{ messages: TranscriptMessage[] }>(
      `/api/claude/sessions/transcript?project=${encodeURIComponent(project)}&id=${encodeURIComponent(session)}`,
    );
    ok();
    const messages = answer.messages ?? [];
    const all = turnsOf(messages).slice(-400);
    // the descriptions it gave its agents: kept past the transcript's window, and between runs
    const seen = agentCallsOf(messages);
    if (seen.length) {
      calls = [...calls.filter((c) => !seen.some((x) => x.brief === c.brief)), ...seen].slice(-300);
      let learnt = false;
      for (const c of seen) {
        const key = keyOf(c.brief);
        if (names.get(key) !== c.description) {
          names.set(key, c.description);
          learnt = true;
        }
      }
      if (learnt) o.onNames?.(names);
    }
    const sig = all.map((t) => `${t.id}:${t.rev}`).join(",");
    missing.conversation = null;
    if (sig === transcriptSig) return;
    transcriptSig = sig;
    turns = all;
    // a message sent from here, once the transcript has it, is shown from there
    for (const p of [...pending]) {
      const text = p.parts[0]?.kind === "text" ? p.parts[0].text : "";
      if (turns.some((t) => t.role === "owner" && t.at >= p.at - 60_000 && sameMessage(t.parts[0]?.kind === "text" ? t.parts[0].text : "", text))) {
        pending.splice(pending.indexOf(p), 1);
      }
    }
    bump();
  }

  async function readTickets() {
    try {
      const t = await admin.get<TicketsAnswer>("/api/widgets/tickets");
      const of = (r: TicketsAnswer["tasks"][number], at: string | null): Ticket => ({
        id: r.id,
        project: cleanLine(r.slug),
        title: safeLine(r.title, 200),
        status: r.status === "done" ? "done" : r.status === "open" ? "open" : "in_progress",
        assignee: r.assignee ? cleanLine(r.assignee) : null,
        at: ms(at),
      });
      tickets = {
        inProgress: t.tasks.filter((r) => r.status === "in_progress").map((r) => of(r, null)),
        open: t.open,
        done: t.done.map((r) => of(r, r.at)),
        known: true,
      };
      missing.tickets = null;
    } catch (e) {
      missing.tickets = e instanceof AdminError ? safeLine(e.message, 160) : "Tickets can't be read.";
    }
    bump();
  }

  const live = () => agents.some((a) => a.state === "running" || a.state === "quiet");

  /**
   * The conversation and the team as they are: named, tied, settled, the messages sent from here in their place (by
   * time, not after everything). Made again when something changed, or a minute on (an agent silent for hours).
   */
  let made: { key: string; v: { turns: Turn[]; agents: Agent[] } } | null = null;
  function current(): { turns: Turn[]; agents: Agent[] } {
    const key = `${rev}|${Math.floor(now() / 60_000)}`;
    if (made?.key === key) return made.v;
    const named = nameAgents(agents, calls, names);
    const tied = tieNotes(turns, named);
    const settled = settleAgents(named, tied, now());
    const all = pending.length ? [...tied, ...pending].sort((a, b) => a.at - b.at) : tied;
    made = { key, v: { turns: all, agents: settled } };
    return made.v;
  }

  return {
    mode: "live",
    multiline: false,
    get target() {
      if (o.readOnly) return "nowhere: read-only, nothing is sent";
      return cos.name ? `the "${cos.name}" terminal, through the admin` : "the chief of staff's terminal, through the admin";
    },
    snapshot: () => ({
      mode: "live",
      cos: { ...cos },
      ...current(),
      tickets,
      box,
      conn,
      missing: { ...missing },
      rev,
    }),
    start(cb) {
      changed = cb;
      stopped = false;
      polls.terminal = every(readTerminal, () => (cos.status === "working" ? 2000 : 3000));
      polls.team = every(readTeam, () => (live() ? 5000 : 15_000));
      polls.transcript = every(transcript, () => (now() - sentAt < 30_000 ? 1500 : cos.status === "working" ? 4000 : 15_000));
      polls.tickets = every(readTickets, () => 30_000);
      polls.box = every(
        async () => {
          box = sampleBox();
          bump();
        },
        () => 2000,
      );
      for (const run of Object.values(polls)) void run();
    },
    stop() {
      stopped = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
    },
    async send(text) {
      if (o.readOnly) return { ok: false, reason: "read-only (--read-only): nothing is sent from here." };
      // fresh: never type on what was true three seconds ago
      let terms: TermRow[];
      try {
        terms = (await admin.get<{ terminals: TermRow[] }>("/api/terminals")).terminals;
      } catch (e) {
        return { ok: false, reason: safeLine((e as Error).message, 200) };
      }
      const t = o.terminal ? terms.find((x) => x.name === o.terminal) : terms.find((x) => x.chief);
      if (!t || t.dead) return { ok: false, reason: "There's no chief of staff terminal to send to." };
      if (!t.status.startsWith("claude-")) return { ok: false, reason: `"${t.name}" isn't running Claude, so nothing was sent.` };
      if (t.status === "claude-input") {
        return { ok: false, reason: "It is waiting on a choice in its terminal (a permission or a question). Answer that there first; your message is kept." };
      }
      // the admin's route types text as keys: a line break would submit it there and then
      const line = text.replace(/\s*\n\s*/g, " ").trim();
      if (line.length > 10_000) return { ok: false, reason: "Too long for the admin's route (10,000 characters at most)." };
      const path = `/api/terminals/${encodeURIComponent(t.name)}`;
      try {
        const typed = await admin.post<{ status?: string }>(path, { text: line });
        // a choice that came up while it was being typed: leave Enter unpressed
        if (typed.status === "claude-input") {
          return { ok: false, reason: "A choice came up in its terminal as the message was typed: it is typed there but not sent. Look at its terminal." };
        }
        await admin.post(path, { key: "Enter" });
      } catch (e) {
        return { ok: false, reason: safeLine((e as Error).message, 200) };
      }
      sentAt = now();
      pending.push({ id: `sent-${sentAt}`, role: "owner", at: sentAt, parts: [{ kind: "text", text: line }], rev: 1, delivery: "sent" });
      bump();
      setTimeout(() => void polls.transcript(), 1200);
      return { ok: true, note: text.includes("\n") ? "Its line breaks were sent as spaces." : undefined };
    },
    async story(agentId) {
      if (!session) return null;
      try {
        const { agent } = await admin.get<{
          agent: {
            brief: string | null;
            words: string | null;
            state: string;
            steps: { text: string }[];
            story?: { lines: string[]; now: string | null; note: string };
          };
        }>(`/api/claude/team?session=${encodeURIComponent(session)}&agent=${encodeURIComponent(agentId)}&story=1`);
        return {
          lines: (agent.story?.lines ?? []).map((l) => safeLine(l, 400)),
          now: agent.story?.now ? safeLine(agent.story.now, 300) : null,
          note: safeLine(agent.story?.note ?? "", 200),
          // its own line breaks kept, escapes and secrets out
          brief: agent.brief ? safe(agent.brief).slice(0, 4000) : null,
          report: agent.state === "done" && agent.words ? safe(agent.words).slice(0, 8000) : null,
          steps: (agent.steps ?? []).map((s) => safeLine(s.text, 200)),
        } satisfies AgentStory;
      } catch {
        return null;
      }
    },
  };
}
