// The conversation with the chief of staff, out of its session's transcript as the admin's
// GET /api/claude/sessions/transcript renders it (lib/claude.ts getTranscript: one entry per message, each a list of
// text, thinking, tool_use and tool_result blocks). What the owner said, what the chief of staff said, its tool calls
// folded between its words, and the notes that are neither's (machine.ts: an agent's hand-back, a task's end, another
// session's message, a compaction, a command the owner ran), in the order they happened: the transcript writes a
// message typed while the chief of staff worked after later words, with its own time. Each once. Tool results,
// thinking and the harness's own notes are left out. Pure, so conversation.test.ts runs it directly.

import { safe, safeLine } from "./clean.ts";
import { classifyMessage, type Said } from "./machine.ts";
import type { Note, Part, Step, Turn } from "./model.ts";
import type { AgentCall } from "./names.ts";

export type TranscriptBlock = { kind: "text" | "thinking" | "tool_use" | "tool_result"; text: string; name?: string };
export type TranscriptMessage = { uuid: string | null; role: "user" | "assistant" | "system"; timestamp: string | null; blocks: TranscriptBlock[] };

/** The few words a tool call is about: an agent's description, a command's, a file, a pattern, an address. */
export function stepOf(name: string, input: string): Step {
  let o: Record<string, unknown> = {};
  try {
    const v = JSON.parse(input);
    if (v && typeof v === "object") o = v as Record<string, unknown>;
  } catch {
    /* not JSON: its text then */
  }
  const s = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : "");
  const first = (v: string) => v.split("\n").find((l) => l.trim()) ?? "";
  let text: string;
  let tool = name;
  if (name === "Agent" || name === "Task") {
    const model = s("model");
    text = [s("description") || first(s("prompt")), model ? `(${model})` : ""].filter(Boolean).join(" ");
    tool = "Agent";
  } else if (name === "Bash") text = s("description") || first(s("command"));
  else if (name === "TodoWrite") text = "updated its to-do list";
  else if (name === "SendMessage") text = first(s("message")) || s("to");
  else if (name.startsWith("mcp__")) {
    const parts = name.split("__");
    tool = `${parts[1] ?? "mcp"} ${parts.slice(2).join(" ")}`.trim();
    const firstString = Object.values(o).find((v) => typeof v === "string") as string | undefined;
    text = first(firstString ?? "");
  } else {
    text = s("file_path") || s("notebook_path") || s("pattern") || s("url") || s("query") || s("skill") || s("path") || first(input);
  }
  return { tool: safeLine(tool, 40), text: safeLine(text, 200) };
}

/** A small hash of a turn's content, so a refresh tells a changed turn from the same one. */
function hashOf(parts: Part[]): number {
  let h = 0x811c9dc5;
  const feed = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
  };
  for (const p of parts) {
    if (p.kind === "text") feed(p.text);
    else for (const st of p.steps) feed(st.tool + st.text);
    feed("|");
  }
  return h >>> 0;
}

const TASK_STATUS: Record<string, Note["status"]> = { completed: "done", done: "done", failed: "failed", error: "failed", killed: "stopped", stopped: "stopped", cancelled: "stopped" };

/** A note for what a user message was, or null for the owner's words and the harness's noise. */
export function noteOf(said: Said): Note | null {
  switch (said.kind) {
    case "handback":
      return { kind: "handback", title: safeLine(said.name ?? "An agent", 120), body: said.report ? safe(said.report) : null, agent: null };
    case "task":
      return {
        kind: "task",
        title: safeLine(said.name ?? said.summary, 160),
        body: said.result ? safe(said.result) : null,
        status: TASK_STATUS[said.status.toLowerCase()] ?? "done",
        agent: null,
      };
    case "peer":
      return { kind: "peer", title: safeLine(said.from ?? "another session", 80), body: said.text ? safe(said.text) : null };
    case "compact":
      return { kind: "compact", title: "context compacted", body: null };
    case "command":
      return { kind: "command", title: safeLine(said.text, 200), body: null };
    case "shell":
      return { kind: "shell", title: safeLine(said.text, 200), body: null };
    case "interrupt":
      return { kind: "interrupt", title: "interrupted", body: null };
    default:
      return null;
  }
}

/** When a message was written, ms; a message without a time takes the one before it. */
function timesOf(messages: readonly TranscriptMessage[]): number[] {
  let last = 0;
  return messages.map((m) => {
    const t = m.timestamp ? Date.parse(m.timestamp) || 0 : 0;
    if (t) last = t;
    return t || last;
  });
}

/**
 * The transcript as turns, in time order: each of the owner's messages, the chief of staff's words and steps between
 * them, and the notes. A message seen twice (by its id, or the same words at the same moment: a compaction keeps the
 * last ones verbatim) is shown once.
 */
export function turnsOf(messages: readonly TranscriptMessage[]): Turn[] {
  const times = timesOf(messages);
  const seen = new Set<string>();
  const order = messages
    .map((m, i) => ({ m, i, at: times[i] }))
    .filter(({ m, at }) => {
      const words = m.blocks.map((b) => `${b.kind}:${b.name ?? ""}:${b.text.length}:${b.text.slice(0, 200)}`).join("|");
      const keys = [m.uuid ? `id:${m.uuid}` : "", `at:${m.role}:${at}:${words}`].filter(Boolean);
      if (keys.some((k) => seen.has(k))) return false;
      for (const k of keys) seen.add(k);
      return true;
    })
    // stable: messages of the same moment keep the transcript's order
    .sort((a, b) => a.at - b.at || a.i - b.i);

  const turns: Turn[] = [];
  let cos: Turn | null = null;
  let lastOwner: { text: string; at: number } | null = null;
  for (const { m, i, at } of order) {
    if (m.role === "user") {
      const texts = m.blocks.filter((b) => b.kind === "text").map((b) => b.text);
      if (!texts.length) continue;
      const said = classifyMessage(texts);
      if (said.kind === "owner") {
        const text = safe(said.text).trim();
        if (!text) continue;
        // the same words again within seconds (a retry, a copy): once
        if (lastOwner && sameMessage(lastOwner.text, text) && Math.abs(at - lastOwner.at) < 10_000) continue;
        lastOwner = { text, at };
        cos = null;
        turns.push({ id: m.uuid ?? `u${i}`, role: "owner", at, parts: [{ kind: "text", text }], rev: 0 });
        continue;
      }
      const note = noteOf(said);
      if (!note) continue;
      cos = null;
      turns.push({ id: m.uuid ?? `n${i}`, role: "note", at, parts: note.body ? [{ kind: "text", text: note.body }] : [], rev: 0, note });
      continue;
    }
    if (m.role !== "assistant") continue;
    for (const b of m.blocks) {
      if (b.kind !== "text" && b.kind !== "tool_use") continue;
      if (b.kind === "text" && !b.text.trim()) continue;
      // its own synthetic words ("No response requested.", an API error it ended on) aren't a reply
      if (b.kind === "text" && /^(?:No response requested\.?|API Error: .*)$/s.test(b.text.trim())) continue;
      if (!cos) {
        cos = { id: m.uuid ?? `a${i}`, role: "cos", at, parts: [], rev: 0 };
        turns.push(cos);
      }
      const last = cos.parts[cos.parts.length - 1];
      if (b.kind === "text") {
        const text = safe(b.text).trim();
        if (last?.kind === "text") last.text += `\n\n${text}`;
        else cos.parts.push({ kind: "text", text });
      } else {
        const step = stepOf(b.name ?? "tool", b.text);
        if (last?.kind === "steps") last.steps.push(step);
        else cos.parts.push({ kind: "steps", steps: [step] });
      }
    }
  }
  for (const t of turns) t.rev = hashOf(t.parts) ^ (t.note ? hashOf([{ kind: "text", text: `${t.note.kind}|${t.note.title}|${t.note.status ?? ""}|${t.note.agent ?? ""}` }]) : 0);
  return turns;
}

/** The chief of staff's Agent calls: the description it gave each, and the first line of the brief (its prompt). */
export function agentCallsOf(messages: readonly TranscriptMessage[]): AgentCall[] {
  const times = timesOf(messages);
  const out: AgentCall[] = [];
  messages.forEach((m, i) => {
    if (m.role !== "assistant") return;
    for (const b of m.blocks) {
      if (b.kind !== "tool_use" || (b.name !== "Agent" && b.name !== "Task")) continue;
      let o: Record<string, unknown> = {};
      try {
        const v = JSON.parse(b.text);
        if (v && typeof v === "object") o = v as Record<string, unknown>;
      } catch {
        continue;
      }
      const description = typeof o.description === "string" ? safeLine(o.description, 120) : "";
      const prompt = typeof o.prompt === "string" ? o.prompt.replace(/<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g, "") : "";
      const brief = prompt.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
      if (description && brief) out.push({ description, brief: safeLine(brief, 300), at: times[i] });
    }
  });
  return out;
}

/** Whitespace-insensitive: what a message sent here looks like once it is in the transcript. */
export const sameMessage = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
