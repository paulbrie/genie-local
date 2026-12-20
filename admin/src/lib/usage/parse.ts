// What each source's records say, line by line, for the Usage tab's rollup (rollup.ts reads the files, store.ts keeps
// the sums; AGENTS.md "Chief of Staff page: usage"). Pure: lines and parsed JSON in, usage events and sums out. Nothing
// of a record but its counts, its model, its time and its ids is kept: never a prompt, an answer or a path's content.
//
// - Claude Code (a session's transcript, `<CLAUDE_HOME>/projects/<project>/<session>.jsonl`, and each of its agents',
//   `…/<session>/subagents/agent-<id>.jsonl`): an assistant entry carries `message.id`, `message.model` and
//   `message.usage` (input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, and
//   cache_creation.ephemeral_1h_input_tokens); one entry per content block, the entries of one answer sharing its id
//   and repeating its usage (the latest the largest). An agent's entries carry `agentId` (and `isSidechain`), so they
//   are counted as that agent's wherever they are written. `<synthetic>` entries (API errors) count nothing.
// - Codex (`<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*.jsonl`, and `archived_sessions/`): `token_usage_record`, one per
//   model answer with its `response_id`, `model` and `usage` (input_tokens counting cached_input_tokens in it,
//   cache_write_input_tokens, output_tokens counting reasoning); a rollout of an older CLI without those: the
//   `token_count` events' cumulative `total_token_usage`, counted by its steps.
// - codex-box (`/opt/project/.codex-box/jobs/<id>/`): `job.json` (project, started, ended) and `log.jsonl`, Codex's
//   `exec --json` events, whose `turn.completed` carries the turn's usage; no model is recorded.
// - The Muse gate (`~/.local/state/muse/days/<UTC day>.json`): `{first, last, calls, tokens_in, tokens_out, seconds}`.
//
// Never counted twice: each Claude answer by its message id, each Codex answer by its response id (a session resumed or
// forked into another file repeats them), through the kept set of ids seen (store.ts `usage_seen`); codex-box's jobs
// and the gate's days are set whole, never added to.

import { createHash } from "node:crypto";

import { type Tokens, type UsageSource, utcDay, zeroTokens } from "./core";
import { LONG_PROMPT, priceId } from "./prices";

const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

/** Ids as Claude Code and Codex give them; anything else (a path, a very long value) isn't taken as one. */
const ID_RE = /^[0-9A-Za-z][0-9A-Za-z_.:-]{2,120}$/;
const id = (v: unknown): string | null => (typeof v === "string" && ID_RE.test(v) ? v : null);

export type Usage = Omit<Tokens, "calls">;
const zeroUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });

/** One model answer: its id (for counting it once), model, UTC day and time, whose it is, and its usage. */
export type UsageEvent = { id: string; model: string; day: string; at: string; session: string; agent: string; project: string; usage: Usage };

/** The folder under the projects root a working directory is in ("armata" for /opt/project/projects/armata/web), else "". */
export function projectOfCwd(cwd: string | null, projectsRoot: string): string {
  if (!cwd) return "";
  const root = projectsRoot.replace(/\/+$/, "");
  if (!cwd.startsWith(`${root}/`)) return "";
  const slug = cwd.slice(root.length + 1).split("/")[0];
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(slug) ? slug : "";
}

/**
 * The model a request's tokens are priced as: `<id>@long` when its model has a price above a prompt length
 * (prices.ts LONG_PROMPT) and this request's prompt was over it.
 */
export function tierModel(model: string, promptTokens: number): string {
  const at = LONG_PROMPT[priceId(model)];
  return at !== undefined && promptTokens > at ? `${model}@long` : model;
}

// ─── Claude Code ────────────────────────────────────────────────────────────

/** Whose a transcript is, from its place: the session (its file's name, or its folder's for an agent's), the agent. */
export type ClaudeFile = { session: string; agent: string };

/** A line that could be an answer with its usage (most lines are never parsed: tool results, prompts, progress). */
// (Claude Code writes its lines with JSON.stringify: no spaces; a line quoting these words inside a string has them escaped)
export const claudeCandidate = (line: string): boolean => line.includes('"type":"assistant"') && line.includes('"usage":{');

/** The answer a transcript line records, or null. */
export function claudeEvent(line: string, file: ClaudeFile, projectsRoot: string): UsageEvent | null {
  if (!claudeCandidate(line)) return null;
  let obj: Record<string, unknown> | null;
  try {
    obj = rec(JSON.parse(line));
  } catch {
    return null;
  }
  if (!obj || obj.type !== "assistant") return null;
  const msg = rec(obj.message);
  const u = rec(msg?.usage);
  const model = str(msg?.model);
  if (!msg || !u || !model || model === "<synthetic>" || obj.isApiErrorMessage === true) return null;
  const at = str(obj.timestamp);
  const day = utcDay(at);
  if (!at || !day) return null;
  const key = id(msg.id) ?? id(obj.requestId) ?? id(obj.uuid);
  if (!key) return null;
  const created = rec(u.cache_creation);
  const usage: Usage = {
    input: num(u.input_tokens),
    output: num(u.output_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    cacheWrite: num(u.cache_creation_input_tokens),
    cacheWrite1h: num(created?.ephemeral_1h_input_tokens),
  };
  usage.cacheWrite1h = Math.min(usage.cacheWrite1h, usage.cacheWrite);
  return {
    id: key,
    model: tierModel(model, usage.input + usage.cacheRead + usage.cacheWrite),
    day,
    at,
    session: id(obj.sessionId) ?? file.session,
    agent: id(obj.agentId) ?? file.agent,
    project: projectOfCwd(str(obj.cwd), projectsRoot),
    usage,
  };
}

// ─── Codex ──────────────────────────────────────────────────────────────────

/** What a rollout's earlier lines said that its later ones need; kept with the file's place (store.ts cursor). */
export type CodexState = {
  session: string;
  project: string;
  model: string;
  /** the rollout has per-answer records: its token_count events are not counted */
  records: boolean;
  /** the last cumulative total of its token_count events (an older CLI's rollout) */
  prev: { input: number; cached: number; written: number; output: number; total: number } | null;
};

export const newCodexState = (session: string): CodexState => ({ session, project: "", model: "", records: false, prev: null });

export const codexCandidate = (line: string): boolean =>
  line.includes('"token_usage_record"') || line.includes('"token_count"') || line.includes('"session_meta"') || line.includes('"turn_context"');

/** OpenAI's input counts the cached tokens in it; here input is what wasn't read from the cache, as Claude's. */
function codexUsage(u: Record<string, unknown>): Usage {
  const input = num(u.input_tokens), cached = Math.min(num(u.cached_input_tokens), input);
  return { input: input - cached, output: num(u.output_tokens), cacheRead: cached, cacheWrite: num(u.cache_write_input_tokens), cacheWrite1h: 0 };
}

/** The answer a rollout line records (or the step of an older one's running total), or null; `state` follows the file. */
export function codexEvent(line: string, state: CodexState, projectsRoot: string): UsageEvent | null {
  if (!codexCandidate(line)) return null;
  let obj: Record<string, unknown> | null;
  try {
    obj = rec(JSON.parse(line));
  } catch {
    return null;
  }
  const p = rec(obj?.payload);
  if (!obj || !p) return null;
  const at = str(obj.timestamp);
  if (obj.type === "session_meta") {
    state.session = id(p.id) ?? state.session;
    state.project = projectOfCwd(str(p.cwd), projectsRoot) || state.project;
    return null;
  }
  if (obj.type === "turn_context") {
    state.model = str(p.model) ?? state.model;
    if (!state.project) state.project = projectOfCwd(str(p.cwd), projectsRoot);
    return null;
  }
  const day = utcDay(at);
  if (!at || !day) return null;
  if (obj.type === "token_usage_record") {
    const u = rec(p.usage);
    const key = id(p.response_id);
    if (!u || !key) return null;
    state.records = true;
    const model = str(p.model) ?? state.model ?? "";
    return { id: key, model: tierModel(model || "unknown", num(u.input_tokens)), day, at, session: id(p.session_id) ?? state.session, agent: "", project: state.project, usage: codexUsage(u) };
  }
  if (obj.type === "event_msg" && p.type === "token_count" && !state.records) {
    const info = rec(p.info);
    const total = rec(info?.total_token_usage);
    if (!total) return null;
    const now = { input: num(total.input_tokens), cached: num(total.cached_input_tokens), written: num(total.cache_write_input_tokens), output: num(total.output_tokens), total: num(total.total_tokens) };
    const prev = state.prev ?? { input: 0, cached: 0, written: 0, output: 0, total: 0 };
    // (the same total again: a repeat, not an answer; a smaller one: the count started again)
    if (now.total === prev.total) return null;
    const base = now.total < prev.total ? { input: 0, cached: 0, written: 0, output: 0, total: 0 } : prev;
    state.prev = now;
    const input = Math.max(0, now.input - base.input), cached = Math.min(Math.max(0, now.cached - base.cached), input);
    const last = rec(info?.last_token_usage);
    return {
      id: `${state.session}:t${now.total}`,
      model: tierModel(state.model || "unknown", num(last?.input_tokens)),
      day,
      at,
      session: state.session,
      agent: "",
      project: state.project,
      usage: { input: input - cached, output: Math.max(0, now.output - base.output), cacheRead: cached, cacheWrite: Math.max(0, now.written - base.written), cacheWrite1h: 0 },
    };
  }
  return null;
}

// ─── Counting each answer once ──────────────────────────────────────────────

/** An answer's id as kept (store.ts usage_seen): a 64-bit hash of the source and the id, as a decimal string. */
export function seenKey(source: UsageSource, eventId: string): string {
  return createHash("sha256").update(`${source}\0${eventId}`).digest().readBigInt64BE(0).toString();
}

/** The answer a file's reading stopped on: its later entries add only what their usage grew by. */
export type Last = { id: string; skip: boolean; model: string; day: string; at: string; session: string; agent: string; project: string; u: Usage };

/** A sum to add to the kept day (store.ts usage_daily), by source, model, UTC day, session and agent. */
export type DeltaRow = { source: UsageSource; model: string; day: string; session: string; agent: string; project: string; tokens: Tokens; firstAt: string; lastAt: string };

export const deltaKey = (r: { source: string; model: string; day: string; session: string; agent: string }) => `${r.source}\0${r.model}\0${r.day}\0${r.session}\0${r.agent}`;

/**
 * Folds a file's new events into the sums to add, each answer once: an id seen before (in any file, `seen`: the kept
 * set and the ones this fold adds) counts nothing; the entries of the answer the last read stopped on (`last`) add what
 * its usage grew by since (each count's largest). Returns the sums, the ids to keep as seen, and where it stopped.
 */
export function foldEvents(source: UsageSource, events: readonly UsageEvent[], last: Last | null, seen: Set<string>): { rows: DeltaRow[]; seen: { key: string; day: string }[]; last: Last | null } {
  const rows = new Map<string, DeltaRow>();
  const kept: { key: string; day: string }[] = [];
  // (a copy: the caller's state stays as it was until the sums are kept)
  last = last ? { ...last, u: { ...last.u } } : null;
  const add = (l: Last, u: Usage, calls: number, at: string) => {
    if (!calls && !u.input && !u.output && !u.cacheRead && !u.cacheWrite) return;
    const k = deltaKey({ source, ...l });
    let r = rows.get(k);
    if (!r) rows.set(k, (r = { source, model: l.model, day: l.day, session: l.session, agent: l.agent, project: l.project, tokens: zeroTokens(), firstAt: at, lastAt: at }));
    r.tokens.input += u.input;
    r.tokens.output += u.output;
    r.tokens.cacheRead += u.cacheRead;
    r.tokens.cacheWrite += u.cacheWrite;
    r.tokens.cacheWrite1h += u.cacheWrite1h;
    r.tokens.calls += calls;
    if (at < r.firstAt) r.firstAt = at;
    if (at > r.lastAt) r.lastAt = at;
    if (!r.project && l.project) r.project = l.project;
  };
  for (const e of events) {
    if (last && e.id === last.id) {
      if (last.skip) continue;
      const grown: Usage = zeroUsage();
      for (const f of ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"] as const) {
        const v = Math.max(last.u[f], e.usage[f]);
        grown[f] = v - last.u[f];
        last.u[f] = v;
      }
      add(last, grown, 0, e.at);
      continue;
    }
    const key = seenKey(source, e.id);
    const l: Last = { id: e.id, skip: seen.has(key), model: e.model, day: e.day, at: e.at, session: e.session, agent: e.agent, project: e.project, u: { ...e.usage } };
    last = l;
    if (l.skip) continue;
    seen.add(key);
    kept.push({ key, day: e.day });
    add(l, e.usage, 1, e.at);
  }
  return { rows: [...rows.values()], seen: kept, last };
}

// ─── codex-box and the Muse gate: set whole ─────────────────────────────────

/** A row set whole (never added to): a codex-box job's tokens, or one of the gate's days. */
export type WholeRow = { source: UsageSource; model: string; day: string; session: string; agent: string; project: string; tokens: Tokens; firstAt: string | null; lastAt: string | null };

const JOB_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

/** A codex-box job's row from its job.json and log.jsonl: a run's turns' usage summed, on the day it started. */
export function codexBoxJob(name: string, job: unknown, log: string): WholeRow | null {
  const j = rec(job);
  if (!j || !JOB_RE.test(name) || (j.kind !== undefined && j.kind !== "run")) return null;
  const started = str(j.started);
  const day = utcDay(started);
  if (!started || !day) return null;
  const tokens = zeroTokens();
  for (const line of log.split("\n")) {
    if (!line.includes('"turn.completed"')) continue;
    let o: Record<string, unknown> | null = null;
    try {
      o = rec(JSON.parse(line));
    } catch {
      continue;
    }
    const u = rec(o?.usage);
    if (o?.type !== "turn.completed" || !u) continue;
    const t = codexUsage(u);
    tokens.input += t.input;
    tokens.output += t.output;
    tokens.cacheRead += t.cacheRead;
    tokens.cacheWrite += t.cacheWrite;
    tokens.calls += 1;
  }
  const project = str(j.project);
  return {
    source: "codex_box",
    model: str(j.model) ?? "",
    day,
    session: name,
    agent: "",
    project: project && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(project) ? project : "",
    tokens,
    firstAt: started,
    lastAt: str(j.ended),
  };
}

/** One of the gate's days, `<day>.json`: its tokens in and out and its calls. */
export function museDay(fileName: string, json: unknown): WholeRow | null {
  const m = fileName.match(/^(\d{4}-\d{2}-\d{2})\.json$/);
  const j = rec(json);
  if (!m || !j || utcDay(`${m[1]}T00:00:00Z`) !== m[1]) return null;
  const tokens = zeroTokens();
  tokens.input = num(j.tokens_in);
  tokens.output = num(j.tokens_out);
  tokens.calls = num(j.calls);
  return { source: "muse_pod", model: "muse", day: m[1], session: "", agent: "", project: "", tokens, firstAt: str(j.first), lastAt: str(j.last) };
}
