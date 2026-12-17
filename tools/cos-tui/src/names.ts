// What an agent is called, and whether it is still at work. The admin names an agent by its brief's first line ("You
// are the advisor on a desi…", "Two improvements to sp, the Spiridus…"); the chief of staff gave each a short
// description when it started it (the Agent call's `description`: "sp: clearer focus, nicer box stats"), which its
// transcript holds, and which a hand-back or a task's notification names again. That is the name, where it is known;
// else a few words made from the brief. And an agent that handed back its report is finished, whatever the admin's
// reading of its transcript says. Pure, so names.test.ts runs it directly.

import type { Agent, Turn } from "./model.ts";

/** A brief's first line, or a name, as a key: lower case, quotes and spaces made plain, at most 72 characters. */
export function keyOf(s: string): string {
  return s
    .toLowerCase()
    .replace(/[“”«»„]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/…$/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 72);
}

/** Whether a title (maybe cut, with "…") and a brief's first line are the same. */
export function sameBrief(title: string, firstLine: string): boolean {
  const a = keyOf(title);
  const b = keyOf(firstLine);
  if (!a || !b) return false;
  const n = Math.min(a.length, b.length);
  return n >= 12 && a.slice(0, n) === b.slice(0, n);
}

const ROLE_ADDRESS =
  /^(?:you\s+are|you're|you\s+will\s+be|act\s+as)\s+(?:advising\s+(?:the\s+chief\s+of\s+staff\s+|me\s+)?(?:on|about)\s+|(?:(?:the|an?|my|our)\s+)?(?:[\w-]+\s+){0,2}?(?:advis(?:or|er)|reviewer|worker|agent|assistant|helper)\s+(?:on|for|to|about|of|in)\s+)/i;

const MAX = 46;

/**
 * A few words for an agent from its brief's first line, when the chief of staff's description of it isn't known:
 * the way it was addressed dropped ("You are the advisor on …"), what's in brackets dropped, its first clause, and at
 * most about 46 characters, cut at a comma or between words.
 */
export function shortName(title: string): string {
  let t = title.replace(/\s+/g, " ").trim().replace(/…$/, "");
  t = t.replace(ROLE_ADDRESS, "").replace(/^(?:goal|task|context|brief|job|mission|ticket)\s*:\s*/i, "").replace(/^(?:a|an|the)\s+/i, "");
  // a path or an address by its last part: "in the app at /opt/project/projects/armata" → "in the app at armata"
  t = t.replace(/(?:https?:\/\/[^\s/]+)?(?:~|\.{1,2})?\/(?:[\w.@-]+\/)*([\w.@-]+)\/?/g, "$1");
  // what's in brackets, an unclosed one (a title cut short) to its end
  t = t.replace(/\s*\([^)]*\)/g, "").replace(/\s*\[[^\]]*\]/g, "").replace(/\s*[([][^)\]]*$/, "");
  // the first clause: to a full stop, a semicolon or a dash; to a colon only past a few words ("Design question:
  // which colours" says more than "Design question")
  let clause = t;
  for (const m of t.matchAll(/[.;!?](?=\s|$)|:(?=\s)|\s[—–-]\s/g)) {
    if (m.index >= (m[0] === ":" ? 24 : 8)) {
      clause = t.slice(0, m.index);
      break;
    }
  }
  t = clause.replace(/[,.:;\s]+$/, "");
  if (t.length > MAX) {
    const comma = t.lastIndexOf(", ", MAX);
    if (comma >= 16) t = t.slice(0, comma);
    else {
      const space = t.lastIndexOf(" ", MAX - 1);
      t = `${t.slice(0, space > 16 ? space : MAX - 1).replace(/[,.:;]+$/, "")}…`;
    }
  }
  return t ? t[0].toUpperCase() + t.slice(1) : title;
}

/** An Agent call of the chief of staff's: the description it gave, and its brief's first line. */
export type AgentCall = { description: string; brief: string; at: number };

/**
 * Names for the agents: the description of the call that started each (by its brief), else the name a hand-back or a
 * task's notification gave it (by its report), else one made from its brief.
 */
export function nameAgents(agents: readonly Agent[], calls: readonly AgentCall[], known: ReadonlyMap<string, string> = new Map()): Agent[] {
  return agents.map((a) => {
    const call = calls.find((c) => c.description && sameBrief(a.title, c.brief));
    const name = call?.description ?? known.get(keyOf(a.title)) ?? shortName(a.title);
    return a.name === name ? a : { ...a, name };
  });
}

/** Mid-task and silent this long: it isn't at work any more, whatever its last line was (a session gone, a hang). */
export const GONE_QUIET_MS = 3 * 3600_000;
/** What the admin says a running agent is doing when its last step was handing back its report. */
const HANDED_BACK = /^handed back its report\b/i;

/**
 * The agents as they are: one the admin still counts at work is finished when its last step was its hand-back, when
 * the conversation holds its hand-back or its task's end (after it started), or when it has been silent for hours.
 */
export function settleAgents(agents: readonly Agent[], turns: readonly Turn[], now: number): Agent[] {
  const ends = turns.filter((t) => t.role === "note" && (t.note?.kind === "handback" || (t.note?.kind === "task" && t.note.status)));
  return agents.map((a) => {
    if (a.state !== "running" && a.state !== "quiet") return a;
    const end = ends.find(
      (t) =>
        t.at >= (a.startedAt ?? 0) &&
        (t.note!.agent === a.id || (t.note!.title && (keyOf(t.note!.title) === keyOf(a.name) || sameBrief(a.title, t.note!.title)))),
    );
    const report = end?.note?.body ? firstLine(end.note.body) : null;
    if (end) {
      const state = end.note!.kind === "task" && end.note!.status !== "done" ? (end.note!.status ?? "done") : "done";
      return { ...a, state, lastAt: end.at, durationMs: Math.max(0, end.at - (a.startedAt ?? end.at)), doing: report ?? a.doing };
    }
    if (a.doing && HANDED_BACK.test(a.doing)) return { ...a, state: "done", durationMs: Math.max(0, (a.lastAt ?? now) - (a.startedAt ?? now)) };
    if (a.lastAt && now - a.lastAt > GONE_QUIET_MS) return { ...a, state: "stopped", durationMs: Math.max(0, a.lastAt - (a.startedAt ?? a.lastAt)), doing: "Went silent mid-task" };
    return a;
  });
}

/** A text's first line with words in it, without Markdown's heading and list marks. */
export function firstLine(text: string): string | null {
  const line = text
    .split("\n")
    .map((l) => l.replace(/^\s*(?:#{1,6}\s+|[-*+•]\s+|\d+[.)]\s+|>\s*)/, "").trim())
    .find(Boolean);
  return line ?? null;
}
