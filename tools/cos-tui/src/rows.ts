// The conversation laid out as rows for a width: each turn's label, the owner's words in a raised block with your
// colour's bar, the chief of staff's Markdown (tables, lists, code), its tool calls folded to one line, the notes
// (an agent's hand-back, a task's end, another session's message: one line each, opened in place), and between them,
// in time, the team's comings and goings. Times are in the viewer's zone. Each turn is laid out once per width and look
// (`RowCache`); only a turn that changed is laid out again.

import { createMarkdown, type Span, type Styles, truncate, widthOf, wrap } from "tui";

import { clean } from "./clean.ts";
import { duration } from "./format.ts";
import type { Ink } from "./ink.ts";
import type { Agent, Step, Turn } from "./model.ts";
import { clock, dayLabel, sameDay } from "./tz.ts";

export type Row = {
  /** where its spans start, from the body's left edge */
  x: number;
  spans: Span[];
  /** its text as drawn, for search */
  plain: string;
  /** a band behind the whole body width */
  fill: "owner" | "code" | null;
  /** a bar at the body's left edge, in this style */
  bar: number | null;
  /** in the gutter left of the body, when there is one */
  gutter: { text: string; style: number } | null;
  turn: string | null;
  kind: "label" | "body" | "steps" | "event" | "day" | "space" | "note";
  /** a note's first row: the turn a click or `o` opens and closes */
  opens?: string;
};

export type LayoutCtx = {
  width: number;
  styles: Styles;
  ink: Ink;
  md: ReturnType<typeof createMarkdown>;
  retone: (id: number) => number;
  showSteps: boolean;
  showEvents: boolean;
  gutter: boolean;
  now: number;
  /** the zone wall-clock times are shown in */
  zone: string;
  /** the notes opened (their turns' ids) */
  open: ReadonlySet<string>;
  /** the agents, for a note's mark in its model's colour */
  agents: readonly Agent[];
  /** what else the look depends on: the palette */
  look: string;
};

const row = (o: Partial<Row> & Pick<Row, "spans" | "kind">): Row => ({
  x: 0,
  plain: o.spans.map((s) => s.text).join(""),
  fill: null,
  bar: null,
  gutter: null,
  turn: null,
  ...o,
});

const space = (turn: string | null = null): Row => row({ spans: [], kind: "space", turn });

/** "4 steps · Agent ×3 · Read": a run of tool calls in a line. */
export function stepsSummary(steps: readonly Step[]): string {
  const counts = new Map<string, number>();
  for (const s of steps) counts.set(s.tool, (counts.get(s.tool) ?? 0) + 1);
  const tools = [...counts].map(([t, n]) => (n > 1 ? `${t} ×${n}` : t)).join(" · ");
  return `${steps.length} step${steps.length === 1 ? "" : "s"} · ${tools}`;
}

const FAMILY_NAME = { fable: "Fable", opus: "Opus", sonnet: "Sonnet", haiku: "Haiku", other: "" } as const;

/** "Opus worker", "Fable advisor", "agent". */
export function whoOf(a: Pick<Agent, "family" | "role">): string {
  const f = FAMILY_NAME[a.family];
  return f ? `${f} ${a.role}` : a.role;
}

function labelRows(turn: Turn, ctx: LayoutCtx): Row[] {
  const k = ctx.ink;
  const time = clock(turn.at, ctx.zone);
  const spans: Span[] = [];
  if (turn.role === "owner") {
    spans.push({ text: "you", style: k.accentBold });
    if (turn.delivery === "sending") spans.push({ text: " · sending…", style: k.faint });
    if (turn.delivery === "failed") spans.push({ text: " · not sent", style: k.badBold });
  } else {
    spans.push({ text: "◆ ", style: k.strong }, { text: "chief of staff", style: k.strong });
    if (turn.streaming) spans.push({ text: " · writing…", style: k.faint });
  }
  if (!ctx.gutter) spans.push({ text: ` · ${time}`, style: k.faint });
  const out = [row({ spans, kind: "label", turn: turn.id, gutter: ctx.gutter ? { text: time, style: k.faint } : null })];
  if (turn.delivery === "failed" && turn.error) {
    for (const line of wrap(turn.error, Math.max(10, ctx.width - 2))) out.push(row({ spans: [{ text: line, style: k.bad }], kind: "body", turn: turn.id }));
  }
  return out;
}

function ownerRows(turn: Turn, ctx: LayoutCtx): Row[] {
  const k = ctx.ink;
  const text = clean(turn.parts.map((p) => (p.kind === "text" ? p.text : "")).join("\n"));
  const inner = Math.max(8, ctx.width - 4);
  const out: Row[] = [];
  for (const line of wrap(text, inner)) {
    out.push(row({ x: 2, spans: [{ text: line, style: k.raisedStrong }], kind: "body", turn: turn.id, fill: "owner", bar: k.raisedAccent }));
  }
  return out;
}

function stepRows(steps: readonly Step[], ctx: LayoutCtx, turn: string): Row[] {
  const k = ctx.ink;
  if (!ctx.showSteps) {
    const t = truncate(stepsSummary(steps), Math.max(4, ctx.width - 2));
    return [row({ spans: [{ text: "▸ ", style: k.faint }, { text: t, style: k.faint }], kind: "steps", turn })];
  }
  const out = [row({ spans: [{ text: "▾ ", style: k.faint }, { text: `${steps.length} step${steps.length === 1 ? "" : "s"}`, style: k.faint }], kind: "steps", turn })];
  const toolW = Math.min(16, Math.max(...steps.map((s) => widthOf(s.tool))) + 1);
  for (const s of steps) {
    const tool = truncate(s.tool, toolW - 1);
    out.push(
      row({
        x: 2,
        spans: [
          { text: tool + " ".repeat(Math.max(1, toolW - widthOf(tool))), style: k.dim },
          { text: truncate(s.text, Math.max(4, ctx.width - 2 - toolW)), style: k.faint },
        ],
        kind: "steps",
        turn,
      }),
    );
  }
  return out;
}

function cosRows(turn: Turn, ctx: LayoutCtx): Row[] {
  const k = ctx.ink;
  const code = ctx.styles.style(ctx.ink.p.dark ? { fg: "#e8d5a8", bg: ctx.ink.p.code } : { fg: "#7a3e00", bg: ctx.ink.p.code });
  const out: Row[] = [];
  for (const part of turn.parts) {
    if (part.kind === "steps") {
      if (part.steps.length) out.push(...stepRows(part.steps, ctx, turn.id));
      continue;
    }
    // the sources clean what they read; this is the second net, for whatever a source missed
    const source = clean(part.text);
    if (!source.trim()) continue;
    const lines = ctx.md.lines(source, Math.max(10, ctx.width));
    const first = out.length;
    for (const line of lines) {
      // a code block's row: two cells of indent, then the code
      const isCode = line.length === 2 && line[0].style === 0 && line[0].text === "  " && isCodeStyle(ctx, line[1].style);
      if (isCode) {
        out.push(row({ x: 2, spans: [{ text: line[1].text, style: code }], kind: "body", turn: turn.id, fill: "code" }));
        continue;
      }
      out.push(row({ spans: line.map((s) => ({ text: s.text, style: ctx.retone(s.style) })), kind: "body", turn: turn.id }));
    }
    // a blank line inside a code block belongs to it
    for (let i = first + 1; i < out.length - 1; i++) {
      if (!out[i].fill && !out[i].plain.trim() && out[i - 1].fill === "code" && out[i + 1].fill === "code") {
        out[i] = row({ x: 2, spans: [], kind: "body", turn: turn.id, fill: "code" });
      }
    }
  }
  if (turn.streaming) {
    const last = out[out.length - 1];
    const caret = { text: "▍", style: k.accent };
    if (last && last.kind === "body" && !last.fill) {
      last.spans = [...last.spans, caret];
      last.plain += "▍";
    } else out.push(row({ spans: [caret], kind: "body", turn: turn.id }));
  }
  return out;
}

/** Whether a Markdown style is its code style (code blocks have it on their own row). */
function isCodeStyle(ctx: LayoutCtx, id: number): boolean {
  const bg = ctx.styles.backgrounds[id] ?? -1;
  const want = Number.parseInt(ctx.ink.p.code.slice(1), 16) | 0x1000000;
  return bg === want;
}

/** The words after a note's name: what happened. */
function noteWords(turn: Turn): string {
  const n = turn.note!;
  switch (n.kind) {
    case "handback":
      return "handed back its report";
    case "task": {
      const ended = n.status === "failed" ? "failed" : n.status === "stopped" ? "stopped" : "finished";
      return `${ended} in the background`;
    }
    case "peer":
      return "wrote";
    default:
      return "";
  }
}

/** A note: one line (its mark, its name, what happened, its time) and, opened, what it says. */
function noteRows(turn: Turn, ctx: LayoutCtx): Row[] {
  const k = ctx.ink;
  const n = turn.note!;
  const time = clock(turn.at, ctx.zone);
  const gutter = ctx.gutter ? { text: time, style: k.faint } : null;
  const tail: Span[] = ctx.gutter ? [] : [{ text: ` · ${time}`, style: k.faint }];
  if (n.kind === "compact") {
    const label = " context compacted: what came before is its summary ";
    const w = Math.max(0, Math.floor((ctx.width - widthOf(label)) / 2));
    return [row({ spans: [{ text: `${"─".repeat(Math.min(w, 20))}${label}${"─".repeat(Math.min(w, 20))}`, style: k.hair }], kind: "note", turn: turn.id, gutter })];
  }
  if (n.kind === "command" || n.kind === "shell" || n.kind === "interrupt") {
    const what = n.kind === "interrupt" ? "you interrupted it" : n.kind === "shell" ? `you ran $ ${n.title}` : `you ran ${n.title}`;
    return [row({ spans: [{ text: "  ", style: k.faint }, { text: truncate(what, Math.max(4, ctx.width - 2 - (ctx.gutter ? 0 : 8))), style: k.faint }, ...tail], kind: "note", turn: turn.id, gutter })];
  }
  const agent = n.agent ? ctx.agents.find((a) => a.id === n.agent) : undefined;
  const mark = n.kind === "peer" ? "✉" : n.status === "failed" ? "✕" : n.status === "stopped" ? "■" : "✓";
  const markStyle = n.status === "failed" ? k.bad : agent ? k.family(agent.family, "running") : n.kind === "peer" ? k.accent : k.ok;
  const opened = ctx.open.has(turn.id);
  const body = n.body?.trim() ?? "";
  const fold: Span[] = body ? [{ text: opened ? "  ▾" : "  ▸", style: k.faint }] : [];
  // the name first, whole where it fits; then what happened, in fewer words or none where it doesn't
  const room = Math.max(8, ctx.width - 4 - (ctx.gutter ? 0 : 8) - (body ? 3 : 0));
  const full = n.kind === "peer" && body ? `wrote: ${body.replace(/\s+/g, " ")}` : noteWords(turn);
  const short = n.kind === "handback" ? "handed back" : n.kind === "peer" ? "wrote" : n.status === "failed" ? "failed" : "finished";
  const title = widthOf(n.title);
  const after = n.kind === "peer" || title + 2 + widthOf(full) <= room ? full : title + 2 + widthOf(short) <= room ? short : room - title >= 8 ? short : "";
  const name = truncate(n.title, Math.max(8, room - (after ? Math.min(widthOf(after), n.kind === "peer" ? 12 : widthOf(after)) + 2 : 0)));
  const spans: Span[] = [
    { text: "  ", style: k.faint },
    { text: mark, style: markStyle },
    { text: " ", style: k.faint },
    { text: name, style: k.text },
    { text: truncate(`  ${after}`, Math.max(0, room - widthOf(name))), style: k.faint },
    ...fold,
    ...tail,
  ];
  const out = [row({ spans, kind: "note", turn: turn.id, gutter, opens: body ? turn.id : undefined })];
  if (opened && body) {
    const inner = Math.max(10, ctx.width - 4);
    for (const line of ctx.md.lines(clean(body), inner)) {
      out.push(row({ x: 4, spans: line.map((sp) => ({ text: sp.text, style: ctx.retone(sp.style) })), kind: "body", turn: turn.id, bar: k.hair }));
    }
  }
  return out;
}

export type RowCache = Map<string, { sig: string; rows: Row[] }>;

/** A turn's rows, from the cache when nothing it depends on changed. */
export function turnRows(turn: Turn, ctx: LayoutCtx, cache: RowCache): Row[] {
  const agentSig = turn.note?.agent ? (ctx.agents.find((a) => a.id === turn.note!.agent)?.family ?? "") : "";
  const sig = `${turn.rev}|${turn.streaming ? 1 : 0}|${turn.delivery ?? ""}|${turn.error ?? ""}|${ctx.width}|${ctx.showSteps ? 1 : 0}|${ctx.gutter ? 1 : 0}|${ctx.look}|${ctx.zone}|${ctx.open.has(turn.id) ? 1 : 0}|${agentSig}`;
  const hit = cache.get(turn.id);
  if (hit && hit.sig === sig) return hit.rows;
  const rows = turn.role === "note" ? noteRows(turn, ctx) : [...labelRows(turn, ctx), ...(turn.role === "owner" ? ownerRows(turn, ctx) : cosRows(turn, ctx)), space(turn.id)];
  cache.set(turn.id, { sig, rows });
  return rows;
}

type Item = { at: number; turn?: Turn; event?: { agent: Agent; kind: "start" | "end" } };

/** The team's comings and goings, as items of the timeline; not an end the conversation already notes. */
function eventsOf(agents: readonly Agent[], noted: ReadonlySet<string>): Item[] {
  const out: Item[] = [];
  for (const a of agents) {
    if (a.startedAt) out.push({ at: a.startedAt, event: { agent: a, kind: "start" } });
    if ((a.state === "done" || a.state === "failed" || a.state === "stopped") && a.lastAt && !noted.has(a.id)) out.push({ at: a.lastAt, event: { agent: a, kind: "end" } });
  }
  return out;
}

function eventRow(e: { agent: Agent; kind: "start" | "end" }, at: number, ctx: LayoutCtx): Row {
  const k = ctx.ink;
  const a = e.agent;
  const mark = e.kind === "start" ? (a.role === "advisor" ? "◇" : "○") : a.state === "done" ? "✓" : a.state === "failed" ? "✕" : "■";
  const markStyle = e.kind === "end" && a.state === "failed" ? k.bad : k.family(a.family, e.kind === "start" ? "running" : a.state);
  const verb = e.kind === "start" ? "started" : a.state === "done" ? `done in ${duration(a.durationMs)}` : a.state === "failed" ? "failed" : "stopped";
  // narrow: the mark says advisor or worker, the name the model
  const who = ctx.width < 60 ? whoOf(a).split(" ")[0] : whoOf(a);
  const head = `${who} ${verb} · `;
  const room = Math.max(4, ctx.width - 4 - widthOf(head) - (ctx.gutter ? 0 : 8));
  const spans: Span[] = [
    { text: "  ", style: k.faint },
    { text: mark, style: markStyle },
    { text: ` ${head}`, style: k.faint },
    { text: truncate(a.name, room), style: k.dim },
  ];
  if (!ctx.gutter) spans.push({ text: ` · ${clock(at, ctx.zone)}`, style: k.faint });
  return row({ spans, kind: "event", gutter: ctx.gutter ? { text: clock(at, ctx.zone), style: k.faint } : null });
}

/**
 * The whole conversation as rows: turns and, when shown, the team's events, in time; a day's name where the day
 * changes. `starts` holds each turn's first row, for jumping to it.
 */
export function conversationRows(turns: readonly Turn[], agents: readonly Agent[], ctx: LayoutCtx, cache: RowCache): { rows: Row[]; starts: Map<string, number> } {
  const items: Item[] = turns.map((t) => ({ at: t.at, turn: t }));
  if (ctx.showEvents) {
    // merged in time, the turns keeping their own order
    const noted = new Set(turns.flatMap((t) => (t.note?.agent ? [t.note.agent] : [])));
    const events = eventsOf(agents, noted).sort((a, b) => a.at - b.at);
    let j = 0;
    const merged: Item[] = [];
    for (const it of items) {
      while (j < events.length && events[j].at <= it.at) merged.push(events[j++]);
      merged.push(it);
    }
    while (j < events.length) merged.push(events[j++]);
    items.length = 0;
    items.push(...merged);
  }
  const rows: Row[] = [];
  const starts = new Map<string, number>();
  let lastDay = 0;
  let prevEvent = false;
  for (const it of items) {
    if (it.at && (!lastDay || !sameDay(lastDay, it.at, ctx.zone))) {
      if (lastDay || !sameDay(it.at, ctx.now, ctx.zone)) {
        const label = dayLabel(it.at, ctx.now, ctx.zone);
        const w = Math.max(0, Math.floor((ctx.width - widthOf(label) - 2) / 2));
        rows.push(row({ spans: [{ text: `${"─".repeat(Math.min(w, 24))} ${label} ${"─".repeat(Math.min(w, 24))}`, style: ctx.ink.hair }], kind: "day" }), space());
      }
      lastDay = it.at;
    }
    if (it.turn?.role === "note") {
      // a note sits with the team's events: one line, a blank row after a run of them
      starts.set(it.turn.id, rows.length);
      rows.push(...turnRows(it.turn, ctx, cache));
      prevEvent = true;
    } else if (it.turn) {
      if (prevEvent) rows.push(space());
      starts.set(it.turn.id, rows.length);
      rows.push(...turnRows(it.turn, ctx, cache));
      prevEvent = false;
    } else if (it.event) {
      rows.push(eventRow(it.event, it.at, ctx));
      prevEvent = true;
    }
  }
  if (prevEvent) rows.push(space());
  return { rows, starts };
}
