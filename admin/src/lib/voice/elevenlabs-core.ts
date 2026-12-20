// ElevenLabs for the voice call, pure (elevenlabs-core.test.ts): where its API is, what an API key looks like, its
// failures in words (never the key, never their body's echo but a validation's message), the minutes its own
// conversation list says were used, and the agent's plan: what `npm run voice -- agent plan` shows and `agent apply`
// changes. No network here: elevenlabs.ts makes the requests. Checked against ElevenLabs' API reference and their
// generated client (@elevenlabs/elevenlabs-js 2.85.0) on 2026-12-19; docs/voice-call.md cites the pages.

import { canonicalJson } from "./core";

/** Their API (the US default; the data-residency hosts aren't offered here). */
export const ELEVENLABS_API = "https://api.elevenlabs.io";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * The API's base: api.elevenlabs.io, or `ELEVENLABS_API_BASE` (a fake of it, for tests and a test instance) only
 * outside production and only on this machine's loopback. In production the variable is ignored and said so.
 */
export function elevenLabsBase(env: { ELEVENLABS_API_BASE?: string; NODE_ENV?: string }, log: (line: string) => void = console.warn): string {
  const set = env.ELEVENLABS_API_BASE?.trim();
  if (!set) return ELEVENLABS_API;
  if (env.NODE_ENV === "production") {
    log("[voice] ELEVENLABS_API_BASE is ignored in production: ElevenLabs' own API is used.");
    return ELEVENLABS_API;
  }
  try {
    const u = new URL(set);
    if ((u.protocol === "http:" || u.protocol === "https:") && LOOPBACK.has(u.hostname) && !u.username && !u.password) return u.origin;
  } catch {
    /* said below */
  }
  log("[voice] ELEVENLABS_API_BASE must be a loopback address (a fake of the API for tests): ignored.");
  return ELEVENLABS_API;
}

/** How the browser carries the call: WebRTC (their default for voice, with echo cancellation), or their WebSocket. */
export type Transport = "webrtc" | "websocket";
export const transportOf = (env: { VOICE_TRANSPORT?: string }): Transport => (env.VOICE_TRANSPORT?.trim().toLowerCase() === "websocket" ? "websocket" : "webrtc");

/** Why a pasted key can't be one, in words, or null. Their keys are `sk_` and hex today; older ones 32 hex. */
export function keyShapeRefusal(key: string): string | null {
  if (!key) return "No key was given: paste the ElevenLabs API key (nothing is shown as you paste it), then Enter.";
  if (/\s/.test(key)) return "The key has spaces or line breaks inside it: paste the key alone.";
  if (key.length < 20 || key.length > 200) return "That doesn't look like an ElevenLabs API key (it should be 20 to 200 characters): nothing was kept.";
  if (!/^[A-Za-z0-9_-]+$/.test(key)) return "That doesn't look like an ElevenLabs API key (letters, digits, _ and - only): nothing was kept.";
  return null;
}

/** What went wrong with a request to ElevenLabs, as a kind. */
export type FailureKind = "key" | "forbidden" | "not_found" | "invalid" | "limited" | "down" | "network" | "timeout" | "other";

export function failureKind(status: number): FailureKind {
  if (status === 401) return "key";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 400 || status === 422) return "invalid";
  if (status === 429) return "limited";
  if (status >= 500) return "down";
  return "other";
}

/** A failure in words, for the owner (the CLI) and the page (a call that couldn't start). Never the key. */
export function failureWords(kind: FailureKind, status: number | null, what: string): string {
  const s = status ? ` (${status})` : "";
  switch (kind) {
    case "key":
      return `ElevenLabs refused the key${s} while ${what}: it is wrong, revoked or expired. Set it again on the box: npm run -s voice -- key set.`;
    case "forbidden":
      return `ElevenLabs refused${s} while ${what}: the key lacks the permission for it (its scope in ElevenLabs' settings), or the plan doesn't include it.`;
    case "not_found":
      return `ElevenLabs doesn't know it${s} while ${what}: the agent may have been deleted there. Make it again on the box: npm run -s voice -- agent apply.`;
    case "invalid":
      return `ElevenLabs refused the request as invalid${s} while ${what}.`;
    case "limited":
      return `ElevenLabs is limiting requests, or the account's minutes or credits are used up${s}, while ${what}. Try again in a moment; check the plan's usage.`;
    case "down":
      return `ElevenLabs had a problem${s} while ${what}. Try again in a moment.`;
    case "network":
      return `ElevenLabs couldn't be reached while ${what}: check this server's connection.`;
    case "timeout":
      return `ElevenLabs didn't answer in time while ${what}. Try again in a moment.`;
    default:
      return `ElevenLabs answered ${status ?? "nothing"} while ${what}.`;
  }
}

/** A validation's own message (422: `detail[].loc` and `msg`), cut and with the key masked: for the CLI only. */
export function validationDetail(body: unknown, key: string): string | null {
  const d = (body as { detail?: unknown } | null)?.detail;
  let text: string | null = null;
  if (typeof d === "string") text = d;
  else if (Array.isArray(d))
    text = d
      .slice(0, 5)
      .map((x) => {
        const e = x as { loc?: unknown[]; msg?: unknown };
        return `${Array.isArray(e.loc) ? e.loc.join(".") : "?"}: ${typeof e.msg === "string" ? e.msg : "?"}`;
      })
      .join("; ");
  else if (d && typeof d === "object" && typeof (d as { message?: unknown }).message === "string") text = (d as { message: string }).message;
  if (!text) return null;
  if (key) text = text.split(key).join("[the key]");
  // (unseen and control characters out; one line)
  text = text.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, " ").replace(/\s+/g, " ").trim();
  return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

// ─── Their side's count of minutes ──────────────────────────────────────────

/** A conversation as their list gives it (GET /v1/convai/conversations, summary_mode=exclude): no word of it. */
export type TheirConversation = { start_time_unix_secs?: number; call_duration_secs?: number; cost?: number | null; cost_fiat?: number | null; status?: string; termination_reason?: string | null };

export type TheirUsage = { day: { calls: number; seconds: number }; month: { calls: number; seconds: number }; credits: number | null; usd: number | null; capped: boolean };

/** Their count over the last 24 hours and 30 days, from their list (`capped`: more pages than were read). */
export function theirUsage(list: readonly TheirConversation[], nowSecs: number, capped = false): TheirUsage {
  const out: TheirUsage = { day: { calls: 0, seconds: 0 }, month: { calls: 0, seconds: 0 }, credits: null, usd: null, capped };
  for (const c of list) {
    const at = Number(c.start_time_unix_secs);
    if (!Number.isFinite(at) || at <= nowSecs - 30 * 86400) continue;
    const s = Math.max(0, Math.round(Number(c.call_duration_secs) || 0));
    out.month.calls++;
    out.month.seconds += s;
    if (at > nowSecs - 86400) {
      out.day.calls++;
      out.day.seconds += s;
    }
    if (typeof c.cost === "number" && Number.isFinite(c.cost)) out.credits = (out.credits ?? 0) + c.cost;
    if (typeof c.cost_fiat === "number" && Number.isFinite(c.cost_fiat)) out.usd = (out.usd ?? 0) + c.cost_fiat;
  }
  return out;
}

// ─── The agent's plan ───────────────────────────────────────────────────────

/** A change of one setting: added (not set there), changed, or the same. */
export type FieldChange = { path: string; kind: "add" | "change"; from: unknown; to: unknown };

/** Leaves of a JSON object, by path (an array is one leaf). */
export function leaves(v: unknown, prefix = ""): [string, unknown][] {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const out: [string, unknown][] = [];
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (x === undefined) continue;
      const p = prefix ? `${prefix}.${k}` : k;
      if (x && typeof x === "object" && !Array.isArray(x) && Object.keys(x).length) out.push(...leaves(x, p));
      else out.push([p, x]);
    }
    return out;
  }
  return [[prefix, v]];
}

/** The value at a dotted path, or undefined. */
export function at(v: unknown, path: string): unknown {
  let cur = v;
  for (const k of path.split(".")) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

/** The same value, as JSON with keys in order (an absent value and null are the same: ElevenLabs answers null for unset). */
const same = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null);

/** What would change: every leaf we set that isn't so there. Leaves they keep and we don't set are left as they are. */
export function fieldChanges(desired: unknown, live: unknown, skip: readonly string[] = []): FieldChange[] {
  const out: FieldChange[] = [];
  for (const [path, to] of leaves(desired)) {
    if (skip.some((s) => path === s || path.startsWith(`${s}.`))) continue;
    const from = at(live, path);
    if (same(from, to)) continue;
    out.push({ path, kind: from === undefined || from === null ? "add" : "change", from, to });
  }
  return out;
}

/** A value for a line of the plan: a long text by its length, never in full. */
export function shown(v: unknown): string {
  if (typeof v === "string") return v.length > 60 ? `a text of ${v.length} characters` : JSON.stringify(v);
  const j = JSON.stringify(v ?? null);
  return j.length > 80 ? `${j.slice(0, 77)}…` : j;
}

/** The plan's line for a change. */
export const changeLine = (c: FieldChange) => (c.kind === "add" ? `  + ${c.path}: ${shown(c.to)}` : `  ~ ${c.path}: ${shown(c.from)} → ${shown(c.to)}`);

/** A client tool as their API keeps it (a tool resource, attached to the agent by id). */
export type ToolConfig = { type: "client"; name: string; description: string; parameters: unknown; expects_response: boolean; response_timeout_secs: number };

export type LiveTool = { id: string; tool_config: Record<string, unknown> };

/**
 * A field of a parameters schema at the value they fill in when nobody set it (their tools API reference,
 * ObjectJsonSchemaProperty and LiteralJsonSchemaProperty, https://elevenlabs.io/docs/api-reference/tools/get, read
 * 2026-12-20; and what GET /v1/convai/tools/<id> gave back that day for the tools `agent apply` made).
 */
const SCHEMA_DEFAULTS: Record<string, unknown> = {
  description: "",
  dynamic_variable: "",
  is_omitted: false,
  constant_value: "",
  enum: null,
  is_system_provided: false,
  allowed_values: null,
  allowed_values_dynamic_variable: "",
  required_constraints: null,
  additional_properties: null,
};

/**
 * A parameters schema with the fields at their defaults left out (null as unset, an empty `required` or `properties`
 * as none), so ours and theirs compare by what they mean: everything set, a property, a type, a description, an enum,
 * a required list or a dynamic variable, still counts. `properties`' keys are names (a parameter may be called
 * "description"), each value a schema; so are `items` and `any_of`'s.
 */
export function schemaOf(v: unknown): unknown {
  if (!v || typeof v !== "object" || Array.isArray(v)) return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (x === undefined || x === null || (k in SCHEMA_DEFAULTS && same(x, SCHEMA_DEFAULTS[k]))) continue;
    if (k === "required" && Array.isArray(x) && !x.length) continue;
    if (k === "properties" && typeof x === "object" && !Array.isArray(x)) {
      const props = Object.entries(x as Record<string, unknown>);
      if (props.length) out[k] = Object.fromEntries(props.map(([name, p]) => [name, schemaOf(p)]));
    } else if (k === "items") out[k] = schemaOf(x);
    else if (k === "any_of" && Array.isArray(x)) out[k] = x.map(schemaOf);
    else out[k] = x;
  }
  return out;
}

/** A tool's setting as compared: the parameters by what they mean (`schemaOf`), the rest as they are. */
const toolValue = (k: string, v: unknown) => (k === "parameters" ? schemaOf(v) : v);

/** What happens to each tool: made, changed (which settings), left, or detached from the agent (never deleted). */
export type ToolPlan = { name: string; action: "create" | "update" | "same"; id: string | null; changes: string[] } | { name: string; action: "detach"; id: string; changes: [] };

export function toolPlans(desired: readonly ToolConfig[], live: readonly LiveTool[]): ToolPlan[] {
  const byName = new Map(live.map((t) => [String(t.tool_config.name ?? ""), t]));
  const out: ToolPlan[] = desired.map((d) => {
    const l = byName.get(d.name);
    if (!l) return { name: d.name, action: "create", id: null, changes: [] };
    const changes = (Object.keys(d) as (keyof ToolConfig)[]).filter((k) => k !== "name" && !same(toolValue(k, l.tool_config[k]), toolValue(k, d[k])));
    return { name: d.name, action: changes.length ? "update" : "same", id: l.id, changes };
  });
  const wanted = new Set(desired.map((d) => d.name));
  for (const l of live) if (!wanted.has(String(l.tool_config.name ?? ""))) out.push({ name: String(l.tool_config.name ?? l.id), action: "detach", id: l.id, changes: [] });
  return out;
}

export const toolLine = (p: ToolPlan) =>
  p.action === "create"
    ? `  + ${p.name} (a client tool, made)`
    : p.action === "update"
      ? `  ~ ${p.name}: ${p.changes.join(", ")}`
      : p.action === "detach"
        ? `  - ${p.name} (taken off the agent; the tool itself stays in the account)`
        : `  = ${p.name}`;
