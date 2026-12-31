// The Usage tab of the Chief of Staff page (AGENTS.md "Chief of Staff page: usage", the owner's D-82): the tokens this
// server's models consumed, per model and per thread and project, for today, the last 7 days and since the start of
// the records, with an estimate at list price. Pure and client-safe: the days, the rows' names, the sums, the joins to
// threads and projects, the money, the words. What reads the records is parse.ts (pure) and rollup.ts (the files);
// what keeps them, store.ts (migration 0055).
//
// Days are UTC days, everywhere: the Muse gate's ledger is kept by UTC day, the transcripts' and Codex's times are UTC,
// and a day kept in the table must not move with who looks. The page says when today began in the viewer's zone.

import { LONG_PROMPT, priceOf } from "./prices";

/** Where the counts come from. `claude`: Claude Code's transcripts on this server (sessions and their agents);
 *  `codex`: the Codex CLI's session records (~/.codex); `codex_box`: codex-box's jobs (Codex in its locked-down box);
 *  `muse_pod`: the Muse gate's ledger (Muse on the owner's RunPod pod). */
export const USAGE_SOURCES = ["claude", "codex", "codex_box", "muse_pod"] as const;
export type UsageSource = (typeof USAGE_SOURCES)[number];

/** Tokens kept apart: read (input, not from the cache), written (output), re-read from the cache, written to the cache
 *  (of which `cacheWrite1h` to the 1-hour cache); `calls`: the model's answers counted. */
export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number; calls: number };

export const zeroTokens = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, calls: 0 });

export function addTokens(into: Tokens, t: Tokens): Tokens {
  into.input += t.input;
  into.output += t.output;
  into.cacheRead += t.cacheRead;
  into.cacheWrite += t.cacheWrite;
  into.cacheWrite1h += t.cacheWrite1h;
  into.calls += t.calls;
  return into;
}

/** All of it: read, written, re-read from the cache and written to it. */
export const totalOf = (t: Tokens): number => t.input + t.output + t.cacheRead + t.cacheWrite;

// ─── Days ───────────────────────────────────────────────────────────────────

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** The UTC day of a time ("2026-12-20"), or null for one that isn't a time. */
export function utcDay(t: string | number | Date | null | undefined): string | null {
  if (t === null || t === undefined || t === "") return null;
  const ms = t instanceof Date ? t.getTime() : typeof t === "number" ? t : Date.parse(t);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
}

export const isDay = (s: unknown): s is string => typeof s === "string" && DAY_RE.test(s) && utcDay(`${s}T00:00:00Z`) === s;

/** A day `n` days after `day` (before, for a negative n). */
export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** The days the tab is read for: today (UTC), the first of the last 7 (today and the 6 before), the chart's first. */
export type DayWindow = { today: string; weekFrom: string; chartFrom: string };
export const CHART_DAYS = 14;

export function dayWindow(now: Date): DayWindow {
  const today = utcDay(now)!;
  return { today, weekFrom: addDays(today, -6), chartFrom: addDays(today, -(CHART_DAYS - 1)) };
}

/** Where a kept day falls: today (a day ahead of the clock too), earlier in the last 7 days, or before. */
export type Bucket = "today" | "week" | "old";
export const bucketOf = (day: string, w: DayWindow): Bucket => (day >= w.today ? "today" : day >= w.weekFrom ? "week" : "old");

/** The three ranges the tab shows: today, the last 7 days (today included), since the start of the records. */
export const RANGES = ["today", "week", "all"] as const;
export type RangeKey = (typeof RANGES)[number];
export type Ranged = Record<RangeKey, Tokens>;

export const zeroRanged = (): Ranged => ({ today: zeroTokens(), week: zeroTokens(), all: zeroTokens() });

/** Adds a bucket's tokens to the ranges that hold it (today is in the 7 days, both in all). */
export function addBucket(into: Ranged, bucket: Bucket, t: Tokens): Ranged {
  if (bucket === "today") addTokens(into.today, t);
  if (bucket !== "old") addTokens(into.week, t);
  addTokens(into.all, t);
  return into;
}

export const RANGE_LABEL: Record<RangeKey, string> = { today: "Today", week: "Last 7 days", all: "Since the start" };

// ─── Models ─────────────────────────────────────────────────────────────────

export type ClaudeFamily = "fable" | "mythos" | "opus" | "sonnet" | "haiku" | "other";
const FAMILY_NAME: Record<ClaudeFamily, string> = { fable: "Fable", mythos: "Mythos", opus: "Opus", sonnet: "Sonnet", haiku: "Haiku", other: "other models" };

/** A Claude model id's family ("claude-opus-5-5" → opus). */
export function claudeFamily(model: string): ClaudeFamily {
  const m = model.toLowerCase();
  for (const f of ["fable", "mythos", "opus", "sonnet", "haiku"] as const) if (m.includes(f)) return f;
  return "other";
}

/**
 * The row a source's model is shown on: one per Claude family (its model ids listed under it), one per Codex model, one
 * for codex-box's jobs (they don't record their model), one for Muse on the pod. `@long` (a request priced above its
 * prompt length) is the same model's row.
 */
export function rowKeyOf(source: UsageSource, model: string): string {
  const base = model.split("@")[0];
  if (source === "claude") return `claude:${claudeFamily(base)}`;
  if (source === "codex") return `codex:${base || "unknown"}`;
  return source;
}

/** The ways a row is counted, as the tab labels them. */
export const BASIS: Record<UsageSource | "muse_mac", string> = {
  claude: "exact, from this server's Claude transcripts",
  codex: "exact, from Codex's session records on this server",
  codex_box: "exact, from codex-box's job logs (no model recorded)",
  muse_pod: "from the Muse gate's ledger (the pod's own counts; estimated when it sent none)",
  muse_mac: "not counted: the Mac sends no counts and the admin's relay keeps no lengths",
};

export function rowName(key: string): string {
  if (key.startsWith("claude:")) return `Claude ${FAMILY_NAME[key.slice(7) as ClaudeFamily] ?? "other models"}`;
  if (key.startsWith("codex:")) return `Codex (${key.slice(6)})`;
  if (key === "codex_box") return "Codex in codex-box (model not recorded)";
  if (key === "muse_pod") return "Muse on the pod";
  if (key === "muse_mac") return "Muse on your Mac";
  return key;
}

/** A model id as the tab lists it under its row: "claude-haiku-5-5 (prompts over 100,000 tokens)". */
export function modelIdLabel(model: string): string {
  const [base, tier] = model.split("@");
  if (tier !== "long") return base;
  const at = LONG_PROMPT[base];
  return at ? `${base} (requests over ${at.toLocaleString("en-US")} prompt tokens)` : `${base} (long requests)`;
}

/** The colour family a row is drawn with (the model families' FAMILY, agent-team-family.ts; Mythos with Fable, the rest grey or their own). */
export function rowColour(key: string): "fable" | "opus" | "sonnet" | "haiku" | "other" | "codex" | "box" | "muse" {
  if (key.startsWith("claude:")) {
    const f = key.slice(7);
    return f === "mythos" ? "fable" : f === "fable" || f === "opus" || f === "sonnet" || f === "haiku" ? f : "other";
  }
  if (key.startsWith("codex:")) return "codex";
  if (key === "codex_box") return "box";
  return "muse";
}

// ─── Money ──────────────────────────────────────────────────────────────────

/** An estimate: dollars for what is priced, the tokens of models not priced, the tokens on the owner's hardware. */
export type Money = { usd: number; unpriced: number; own: number };
export const zeroMoney = (): Money => ({ usd: 0, unpriced: 0, own: 0 });

/** One model's tokens at its list price (dollars), or null when it has no verified price. */
export function priceTokens(model: string, t: Tokens): number | null {
  const p = priceOf(model);
  if (!p) return null;
  const { input, output, cacheRead, cacheWrite5m, cacheWrite1h } = p.price;
  const w1 = Math.min(t.cacheWrite1h, t.cacheWrite);
  return (t.input * input + t.output * output + t.cacheRead * cacheRead + (t.cacheWrite - w1) * cacheWrite5m + w1 * cacheWrite1h) / 1_000_000;
}

/** Adds a source's model's tokens to an estimate: Muse is the owner's own hardware, a model without a price unpriced. */
export function addMoney(into: Money, source: UsageSource, model: string, t: Tokens): Money {
  const n = totalOf(t);
  if (!n) return into;
  if (source === "muse_pod") into.own += n;
  else {
    const usd = priceTokens(model, t);
    if (usd === null) into.unpriced += n;
    else into.usd += usd;
  }
  return into;
}

export type RangedMoney = Record<RangeKey, Money>;
const zeroRangedMoney = (): RangedMoney => ({ today: zeroMoney(), week: zeroMoney(), all: zeroMoney() });

function addMoneyBucket(into: RangedMoney, source: UsageSource, model: string, bucket: Bucket, t: Tokens): void {
  if (bucket === "today") addMoney(into.today, source, model, t);
  if (bucket !== "old") addMoney(into.week, source, model, t);
  addMoney(into.all, source, model, t);
}

// ─── What the store gives ───────────────────────────────────────────────────

/** A source's model's tokens in one bucket. */
export type ModelSum = { source: UsageSource; model: string; bucket: Bucket; tokens: Tokens };
/** One session's or agent's (or job's) tokens on one model in one bucket; `chief`: the session was the Chief of
 *  Staff's when it was read; `project`: the folder it ran in (codex-box: the job's project), "" for none. */
export type UnitSum = { source: UsageSource; session: string; agent: string; model: string; project: string; chief: boolean; bucket: Bucket; tokens: Tokens };
/** A source's model's tokens on one day (the chart). */
export type DaySum = { source: UsageSource; model: string; day: string; tokens: Tokens };
/** The oldest and latest day a source has kept. */
export type SourceSpan = { source: UsageSource; oldest: string | null; newest: string | null };

// ─── By model ───────────────────────────────────────────────────────────────

export type ModelRow = {
  key: string;
  name: string;
  source: UsageSource | "muse_mac";
  counted: boolean;
  /** the model ids seen on it, the heaviest first */
  ids: string[];
  tokens: Ranged;
  money: RangedMoney;
  basis: string;
  colour: ReturnType<typeof rowColour>;
};

/**
 * The rows by model: one per row key seen, then Muse on the Mac (not counted, always listed), ordered by weight (all
 * tokens since the start, the heaviest first; the page orders again by the range it shows). The total of the counted.
 */
export function modelRows(sums: readonly ModelSum[]): { rows: ModelRow[]; total: { tokens: Ranged; money: RangedMoney } } {
  const rows = new Map<string, ModelRow & { weights: Map<string, number> }>();
  const total = { tokens: zeroRanged(), money: zeroRangedMoney() };
  for (const s of sums) {
    const key = rowKeyOf(s.source, s.model);
    let r = rows.get(key);
    if (!r) {
      r = { key, name: rowName(key), source: s.source, counted: true, ids: [], tokens: zeroRanged(), money: zeroRangedMoney(), basis: BASIS[s.source], colour: rowColour(key), weights: new Map() };
      rows.set(key, r);
    }
    addBucket(r.tokens, s.bucket, s.tokens);
    addMoneyBucket(r.money, s.source, s.model, s.bucket, s.tokens);
    addBucket(total.tokens, s.bucket, s.tokens);
    addMoneyBucket(total.money, s.source, s.model, s.bucket, s.tokens);
    if (s.model && s.source !== "codex_box" && s.source !== "muse_pod") r.weights.set(s.model, (r.weights.get(s.model) ?? 0) + totalOf(s.tokens));
  }
  const out: ModelRow[] = [...rows.values()].map(({ weights, ...r }) => ({ ...r, ids: [...weights.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([id]) => id) }));
  out.sort((a, b) => totalOf(b.tokens.all) - totalOf(a.tokens.all) || a.name.localeCompare(b.name));
  out.push({ key: "muse_mac", name: rowName("muse_mac"), source: "muse_mac", counted: false, ids: [], tokens: zeroRanged(), money: zeroRangedMoney(), basis: BASIS.muse_mac, colour: "muse" });
  return { rows: out, total };
}

/** The rows in a range's order: the heaviest there first, the ones not counted last. */
export function orderRows<T extends { counted?: boolean; tokens: Ranged; name: string }>(rows: readonly T[], range: RangeKey): T[] {
  return [...rows].sort((a, b) => Number(b.counted !== false) - Number(a.counted !== false) || totalOf(b.tokens[range]) - totalOf(a.tokens[range]) || a.name.localeCompare(b.name));
}

// ─── The chart ──────────────────────────────────────────────────────────────

export type Chart = { days: string[]; series: { key: string; name: string; colour: ReturnType<typeof rowColour>; values: number[] }[] };

/**
 * The chart's stack, from the bottom: each row's colour has a fixed place, so a colour is never moved by its weight.
 * Chosen with the dataviz palette's validator: Claude's families keep the admin's colours (Opus orange, Sonnet blue,
 * Haiku green, Fable violet: the Agents overlay's), and this order keeps the segments that are side by side on most
 * days (Opus with Fable and Codex; Sonnet with Codex) apart for colour-blind eyes in light and dark; days where two
 * close colours meet still have the gap between segments, the tooltip's names and the table.
 */
export const STACK_ORDER = ["haiku", "muse", "box", "sonnet", "codex", "opus", "fable", "other"] as const;

/** Tokens per day per row, the last CHART_DAYS days (UTC), a series per row with any, in STACK_ORDER (bottom first). */
export function chartOf(days: readonly DaySum[], w: DayWindow): Chart {
  const list = Array.from({ length: CHART_DAYS }, (_, i) => addDays(w.chartFrom, i));
  const index = new Map(list.map((d, i) => [d, i]));
  const series = new Map<string, number[]>();
  for (const d of days) {
    const i = index.get(d.day);
    if (i === undefined) continue;
    const key = rowKeyOf(d.source, d.model);
    const v = series.get(key) ?? Array(CHART_DAYS).fill(0);
    v[i] += totalOf(d.tokens);
    series.set(key, v);
  }
  const out = [...series.entries()]
    .filter(([, v]) => v.some((x) => x > 0))
    .map(([key, values]) => ({ key, name: rowName(key), colour: rowColour(key), values }))
    .sort((a, b) => STACK_ORDER.indexOf(a.colour) - STACK_ORDER.indexOf(b.colour) || a.name.localeCompare(b.name));
  return { days: list, series: out };
}

// ─── By thread and by project ───────────────────────────────────────────────

/** A thread's staffer reported with its agent's id (`cos -- thread staff T-n --agent <id>`). */
export type StaffLink = { threadId: number; agentId: string };
export type ThreadInfo = { id: number; title: string; project: string | null; closed: boolean };

export type GroupKind = "thread" | "chief" | "chief_agents" | "other" | "unjoined";
export type GroupRow = {
  key: string;
  kind: GroupKind;
  name: string;
  thread?: { id: number; title: string; project: string | null; closed: boolean };
  /** the agents counted on it (a thread's staffers with transcripts) */
  agents: number;
  tokens: Ranged;
  money: RangedMoney;
};
export type ProjectRow = { key: string; project: string | null; name: string; threads: number; jobs: number; tokens: Ranged; money: RangedMoney };

const GROUP_NAME: Record<Exclude<GroupKind, "thread">, string> = {
  chief: "The chief itself",
  chief_agents: "The chief's agents not reported in a thread",
  other: "Other Claude sessions on this server",
  unjoined: "Codex and Muse (no agent id joins them to a thread)",
};

/**
 * Tokens per thread and per project. A thread's are its staffers' (the agents its staff lines name with `--agent`:
 * each agent's own transcript, on any model; one named in two threads counts for the first). The Chief of Staff's own
 * session is "the chief itself", never shared out to threads (nothing in its transcript says which thread a turn was
 * for); its other agents, the other Claude sessions on this server (other terminals, the admin's own jobs) and the
 * sources no id joins to a thread (Codex, codex-box, Muse) are rows of their own. A chief's session: one read while it
 * was the chief's (`chief`), or one that started an agent a thread names. Per project: the threads' projects (a
 * thread without one under "no project"), and codex-box's jobs, which record theirs.
 */
export function groupRows(units: readonly UnitSum[], staff: readonly StaffLink[], threads: readonly ThreadInfo[]): { groups: GroupRow[]; projects: ProjectRow[] } {
  const threadOf = new Map<string, number>();
  for (const s of [...staff].sort((a, b) => a.threadId - b.threadId)) if (!threadOf.has(s.agentId)) threadOf.set(s.agentId, s.threadId);
  const info = new Map(threads.map((t) => [t.id, t]));
  const chiefSessions = new Set<string>();
  for (const u of units) if (u.source === "claude" && (u.chief || (u.agent && threadOf.has(u.agent)))) chiefSessions.add(u.session);

  const groups = new Map<string, GroupRow & { seen: Set<string> }>();
  const group = (key: string, make: () => GroupRow) => {
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { ...make(), seen: new Set() }));
    return g;
  };
  const projects = new Map<string, ProjectRow & { threadIds: Set<number>; jobIds: Set<string> }>();
  const project = (slug: string | null) => {
    const key = slug ?? "";
    let p = projects.get(key);
    if (!p) projects.set(key, (p = { key: key || "none", project: slug, name: slug ?? "No project", threads: 0, jobs: 0, tokens: zeroRanged(), money: zeroRangedMoney(), threadIds: new Set(), jobIds: new Set() }));
    return p;
  };
  const add = (g: { tokens: Ranged; money: RangedMoney }, u: UnitSum) => {
    addBucket(g.tokens, u.bucket, u.tokens);
    addMoneyBucket(g.money, u.source, u.model, u.bucket, u.tokens);
  };

  for (const u of units) {
    let kind: GroupKind;
    const tid = u.source === "claude" && u.agent ? threadOf.get(u.agent) : undefined;
    if (tid !== undefined) kind = "thread";
    else if (u.source !== "claude") kind = "unjoined";
    else if (chiefSessions.has(u.session)) kind = u.agent ? "chief_agents" : "chief";
    else kind = "other";
    if (kind === "thread") {
      const t = info.get(tid!) ?? { id: tid!, title: `T-${tid}`, project: null, closed: false };
      const g = group(`t${t.id}`, () => ({ key: `t${t.id}`, kind, name: `T-${t.id} ${t.title}`, thread: { id: t.id, title: t.title, project: t.project, closed: t.closed }, agents: 0, tokens: zeroRanged(), money: zeroRangedMoney() }));
      add(g, u);
      if (!g.seen.has(u.agent)) {
        g.seen.add(u.agent);
        g.agents++;
      }
      const p = project(t.project);
      add(p, u);
      p.threadIds.add(t.id);
    } else {
      const g = group(kind, () => ({ key: kind, kind, name: GROUP_NAME[kind as Exclude<GroupKind, "thread">], agents: 0, tokens: zeroRanged(), money: zeroRangedMoney() }));
      add(g, u);
      if (u.source === "codex_box" && u.project) {
        const p = project(u.project);
        add(p, u);
        p.jobIds.add(u.session);
      }
    }
  }
  const order: Record<GroupKind, number> = { thread: 0, chief: 1, chief_agents: 2, other: 3, unjoined: 4 };
  const outGroups = [...groups.values()]
    .map((g): GroupRow => ({ key: g.key, kind: g.kind, name: g.name, thread: g.thread, agents: g.agents, tokens: g.tokens, money: g.money }))
    .sort((a, b) => order[a.kind] - order[b.kind] || totalOf(b.tokens.all) - totalOf(a.tokens.all) || (a.thread?.id ?? 0) - (b.thread?.id ?? 0));
  const outProjects = [...projects.values()]
    .map(({ threadIds, jobIds, ...p }) => ({ ...p, threads: threadIds.size, jobs: jobIds.size }))
    .sort((a, b) => Number(a.project === null) - Number(b.project === null) || totalOf(b.tokens.all) - totalOf(a.tokens.all) || a.name.localeCompare(b.name));
  return { groups: outGroups, projects: outProjects };
}

// ─── Words ──────────────────────────────────────────────────────────────────

/** A count as it reads at a glance: 950, 9.51 k, 812 k, 41.2 M, 1.23 B (three figures). */
export function compactTokens(n: number): string {
  const a = Math.abs(n);
  if (a < 1000) return String(Math.round(n));
  const [d, u] = a < 1e6 ? [1e3, "k"] : a < 1e9 ? [1e6, "M"] : [1e9, "B"];
  const v = n / d;
  const s = Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2);
  // (999,950 rounds to "1000 k": say 1.00 M)
  if (Math.abs(Number(s)) >= 1000 && u !== "B") return compactTokens(Math.sign(n) * (u === "k" ? 1e6 : 1e9));
  return `${s.replace(/\.0+$|(\.\d*?)0+$/, "$1")} ${u}`;
}

export const exactTokens = (n: number): string => Math.round(n).toLocaleString("en-US");

/** Dollars: "$12.34", "$1,234", "< $0.01", "$0". */
export function dollars(usd: number): string {
  if (usd <= 0) return "$0";
  if (usd < 0.01) return "< $0.01";
  return usd >= 1000 ? `$${Math.round(usd).toLocaleString("en-US")}` : `$${usd.toFixed(2)}`;
}

/** An estimate in words for a cell: the dollars, "not priced", "your own hardware", "—" for nothing. */
export function moneyWords(m: Money): { text: string; note: string | null } {
  if (m.usd > 0) return { text: dollars(m.usd), note: m.unpriced > 0 ? `plus ${compactTokens(m.unpriced)} tokens not priced` : null };
  if (m.unpriced > 0) return { text: "not priced", note: "no verified list price: left blank" };
  if (m.own > 0) return { text: "your own hardware", note: null };
  return { text: "—", note: null };
}

/** The header's line: "today: 41.2 M tokens". */
export const headerLine = (total: number): string => `today: ${compactTokens(total)} tokens`;

/** What "since the start" covers, in a sentence: each source's oldest kept day. */
export function sinceSentence(spans: readonly SourceSpan[]): string {
  const name: Record<UsageSource, string> = { claude: "Claude", codex: "Codex", codex_box: "codex-box's jobs", muse_pod: "Muse on the pod" };
  const parts = USAGE_SOURCES.map((s) => spans.find((x) => x.source === s)).filter((x): x is SourceSpan => !!x?.oldest).map((x) => `${name[x.source]} from ${x.oldest}`);
  if (!parts.length) return "Nothing has been counted yet.";
  return `"Since the start" covers ${parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0]}: the oldest records on this server when they were first counted, kept since (Claude Code deletes old transcripts; their totals stay here).`;
}

/** The zone note, in the viewer's own time: "Days are UTC days: today began at 01:00 your time." */
export function zoneNote(today: string, tz?: string): string {
  const start = new Date(`${today}T00:00:00Z`);
  const t = start.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", ...(tz ? { timeZone: tz } : {}) });
  return t === "00:00" ? "Days are UTC days." : `Days are UTC days: today began at ${t} your time.`;
}

/** Seconds as minutes: "12 min", "under a minute", "none". */
export function minutesWords(seconds: number): string {
  if (seconds <= 0) return "none";
  if (seconds < 60) return "under a minute";
  return `${Math.round(seconds / 60).toLocaleString("en-US")} min`;
}
