/**
 * A paired computer's local model server, whichever of the two APIs it speaks: Ollama's own (`GET /api/tags`,
 * `POST /api/chat` answered as an NDJSON line per piece) or the OpenAI-style one (`GET /v1/models`, `POST
 * /v1/chat/completions` streamed as server-sent events), as Meta's Muse server, llama.cpp, vLLM or LM Studio speak
 * it. Pure, no I/O: the route (`/api/browsers/[id]/models`) asks the computer through Spiridush Desktop and reads
 * its replies here; the Remote Control page (desktop-control.tsx) shows the answer and reads a chat's stream here.
 * Spiridush Desktop relays both APIs' calls (models.rs `allowed`) to the one address in its Settings and knows
 * nothing of the dialect: its own state lists the models only Ollama's way (`/api/tags`).
 */

export type Dialect = "ollama" | "openai";

/** The server's family as the page names it. */
export const DIALECT_NAME: Record<Dialect, string> = { ollama: "Ollama", openai: "OpenAI-style" };

/** Where each dialect lists its models. */
export const TAGS = "/api/tags";
export const V1_MODELS = "/v1/models";

/** The app's own list stops at 50 (models.rs); so does ours. */
const MAX_MODELS = 50;

/** One model, with what its server says of it. */
export type LocalModel = {
  id: string;
  /** its context window in tokens, when the server says (OpenAI-style: `context_length`, vLLM's `max_model_len`) */
  contextLength?: number;
  /** bytes on disk (Ollama) */
  size?: number;
  /** Ollama's `parameter_size` ("8.0B") */
  parameters?: string;
  /** Ollama's `details.family` ("llama") */
  family?: string;
  /** OpenAI-style's `owned_by` */
  ownedBy?: string;
};

/** A relayed GET as the route got it: the server's status and body, or the app's or the hub's refusal in words. */
export type Reply = { status: number; body: string } | { refused: string };

/**
 * ready: models listed; empty: a server that lists none; offline: the computer isn't connected; paused: its owner
 * paused the app; not-allowed: the local models aren't shared in the app; no-server: nothing answers at the app's
 * address; neither: something answers there but speaks neither API; failed: anything else, said in `error`.
 */
export type ModelsState = "ready" | "empty" | "offline" | "paused" | "not-allowed" | "no-server" | "neither" | "failed";

export type ModelsAnswer = {
  state: ModelsState;
  dialect: Dialect | null;
  models: LocalModel[];
  /** the app's address for its model server, when it said */
  url?: string;
  /** what each list call got, in order ("HTTP 404", "HTTP 200 but not Ollama's list") */
  tried: { path: string; got: string }[];
  /** a refusal or a failure, as it was said */
  error?: string;
};

/** The app's state, as much of it as this needs (DesktopState in db.ts and desktop-control.tsx fit it). */
export type AppState = {
  paused?: boolean;
  allow?: { models?: boolean };
  models?: { url?: string; list?: { name: string; size?: number; family?: string; parameters?: string }[]; error?: string } | null;
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, max = 200) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined);
const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
/** Leaves out the fields that aren't there, so answers compare and serialize plainly. */
const clean = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** Ollama's `/api/tags` body → its models; null when it isn't that list. */
export function ollamaModels(v: unknown): LocalModel[] | null {
  if (!isObj(v) || !Array.isArray(v.models)) return null;
  const out: LocalModel[] = [];
  for (const m of v.models) {
    if (out.length >= MAX_MODELS) break;
    if (!isObj(m)) continue;
    const id = str(m.name) ?? str(m.model);
    if (!id) continue;
    const d = isObj(m.details) ? m.details : {};
    out.push(clean({ id, size: count(m.size), parameters: str(d.parameter_size, 40), family: str(d.family, 60) }));
  }
  return out;
}

/** An OpenAI-style `/v1/models` body → its models; null when it isn't that list. */
export function openaiModels(v: unknown): LocalModel[] | null {
  if (!isObj(v) || !Array.isArray(v.data)) return null;
  // OpenAI says `object: "list"`; some servers leave it out, none says anything else
  if (v.object !== undefined && v.object !== "list") return null;
  const out: LocalModel[] = [];
  for (const m of v.data) {
    if (out.length >= MAX_MODELS) break;
    if (!isObj(m)) continue;
    const id = str(m.id);
    if (!id) continue;
    out.push(clean({ id, contextLength: count(m.context_length ?? m.max_model_len ?? m.context_window), ownedBy: str(m.owned_by, 60) }));
  }
  return out;
}

/** The app's own list (Ollama's, from its state) → an answer, with no call; null when it lists nothing. */
export function fromAppState(m: AppState["models"]): ModelsAnswer | null {
  const list = m?.list ?? [];
  if (!list.length) return null;
  const models = list
    .filter((x) => !!str(x?.name))
    .slice(0, MAX_MODELS)
    .map((x) => clean({ id: str(x.name)!, size: count(x.size), parameters: str(x.parameters, 40), family: str(x.family, 60) }));
  return models.length ? { state: "ready", dialect: "ollama", models, url: str(m?.url), tried: [] } : null;
}

const bare = (state: ModelsState, url?: string, error?: string): ModelsAnswer => {
  const a: ModelsAnswer = { state, dialect: null, models: [], tried: [] };
  if (url) a.url = url;
  if (error) a.error = error;
  return a;
};

/** What is known before asking: not connected, not a computer, paused, or the models not shared. Null: ask. */
export function precheck(live: { kind?: string; state?: AppState } | null): ModelsAnswer | null {
  if (!live) return bare("offline");
  if (live.kind !== "desktop") return bare("failed", undefined, "that pairing is a browser, not a computer");
  const s = live.state ?? {};
  const url = str(s.models?.url);
  if (s.paused) return bare("paused", url);
  // an app that hasn't said what it allows yet is asked: it refuses in words if it must
  if (s.allow && !s.allow.models) return bare("not-allowed", url);
  return null;
}

/** The part of the app's state that, changed, is worth asking again for. */
export const stateSig = (s: AppState | undefined) => JSON.stringify([s?.models ?? null, !!s?.allow?.models, !!s?.paused]);

/**
 * A refusal's words → what they mean. The app's (models.rs `relay`): "paused on this computer…", "Local models are
 * switched off on this computer…", "Ollama at <url> didn't answer (…)" (nothing listens there); the hub's
 * (browser-bridge.mjs): "that browser isn't connected…", "the browser didn't answer "ollama" within 15 s".
 */
export function refusalState(why: string): ModelsState {
  if (/isn't connected|disconnected/.test(why)) return "offline";
  if (/^paused\b/i.test(why)) return "paused";
  if (/switched off/i.test(why)) return "not-allowed";
  if (/ at \S+ didn't answer/.test(why)) return "no-server";
  return "failed";
}

/** A failed call's body → its message, from the shapes servers use; undefined when it says nothing readable. */
export function bodyError(body: string): string | undefined {
  const v = parse(body);
  if (isObj(v)) {
    const e = v.error;
    if (typeof e === "string") return str(e, 300);
    if (isObj(e)) return str(e.message, 300) ?? str(e.type, 100) ?? str(e.code, 100);
    if (typeof v.detail === "string") return str(v.detail, 300);
    if (Array.isArray(v.detail) && isObj(v.detail[0])) return str(v.detail[0].msg, 300);
    return str(v.message, 300);
  }
  const t = body.trim();
  // a page of HTML says nothing worth showing; a line of text does
  if (!t || t.startsWith("<") || t.length > 300) return undefined;
  return t.split("\n")[0];
}

/** "HTTP 404", or "HTTP 404: model not found" when the body says why. */
export function httpWords(status: number, body: string): string {
  const why = bodyError(body);
  return why ? `HTTP ${status}: ${why}` : `HTTP ${status}`;
}

const ok = (status: number) => status >= 200 && status < 300;

function got(r: Reply, list: string): string {
  if ("refused" in r) return r.refused;
  if (ok(r.status)) return `HTTP ${r.status} but not ${list}`;
  return httpWords(r.status, r.body);
}

/** After `/api/tags`: the answer when it settles it (Ollama, or a refusal), null when `/v1/models` must be asked. */
export function afterTags(tags: Reply, url?: string): ModelsAnswer | null {
  if ("refused" in tags) return { ...bare(refusalState(tags.refused), url, tags.refused), tried: [{ path: TAGS, got: tags.refused }] };
  const models = ok(tags.status) ? ollamaModels(parse(tags.body)) : null;
  if (models) {
    const a: ModelsAnswer = { state: models.length ? "ready" : "empty", dialect: "ollama", models, tried: [{ path: TAGS, got: `HTTP ${tags.status}` }] };
    if (url) a.url = url;
    return a;
  }
  return null;
}

/** After both: the OpenAI-style server's models, a refusal, or a server that speaks neither. */
export function afterV1(tags: Reply, v1: Reply, url?: string): ModelsAnswer {
  const first = afterTags(tags, url);
  if (first) return first;
  const models = "refused" in v1 || !ok(v1.status) ? null : openaiModels(parse(v1.body));
  const tried = [
    { path: TAGS, got: got(tags, "Ollama's list") },
    { path: V1_MODELS, got: models && !("refused" in v1) ? `HTTP ${v1.status}` : got(v1, "an OpenAI-style list") },
  ];
  if ("refused" in v1) return { ...bare(refusalState(v1.refused), url, v1.refused), tried };
  if (models) {
    const a: ModelsAnswer = { state: models.length ? "ready" : "empty", dialect: "openai", models, tried };
    if (url) a.url = url;
    return a;
  }
  return { ...bare("neither", url), tried };
}

/** The answer in one sentence, as the page says it. */
export function modelsWords(a: ModelsAnswer): string {
  const at = a.url ? ` at ${a.url}` : "";
  const tried = (p: string) => a.tried.find((t) => t.path === p)?.got ?? "not asked";
  switch (a.state) {
    case "ready":
      return `${a.dialect ? DIALECT_NAME[a.dialect] : "A model"} server${at} on that computer`;
    case "empty":
      return a.dialect === "ollama"
        ? `Ollama answers${at} but has no model yet (ollama pull <name> on that computer).`
        : `An OpenAI-style server answers${at} but lists no model.`;
    case "offline":
      return "The computer isn't connected (off or asleep, or Spiridush Desktop quit): its models can't be asked now.";
    case "paused":
      return "Spiridush Desktop is paused on that computer: its owner resumes it from the tray icon.";
    case "not-allowed":
      return "Its local models aren't shared: its owner switches on “Ask my local models” in Spiridush Desktop's Settings.";
    case "no-server":
      return `Nothing answers${at || " at the app's address"} on that computer: start its model server (Ollama, or one with the OpenAI-style API), or change the address in Spiridush Desktop's Settings.`;
    case "neither":
      return `Something answers${at}, but speaks neither Ollama's API (${TAGS}: ${tried(TAGS)}) nor the OpenAI-style one (${V1_MODELS}: ${tried(V1_MODELS)}).`;
    default:
      return `Couldn't ask the computer: ${a.error ?? "no reason given"}`;
  }
}

/** Whether the sentence is a fault (red) or a plain fact (quiet). */
export const modelsFault = (s: ModelsState) => s === "offline" || s === "no-server" || s === "neither" || s === "failed";

/** What a model's server says of it, short: "8.0B", "4.9 GB", "131,072-token context", "owned by executorch". */
export function modelFacts(m: LocalModel): string[] {
  return [
    m.parameters,
    m.size ? `${(m.size / 1e9).toFixed(1)} GB` : undefined,
    m.contextLength ? `${m.contextLength.toLocaleString("en-US")}-token context` : undefined,
    m.family && m.family !== m.id ? m.family : undefined,
    m.ownedBy ? `owned by ${m.ownedBy}` : undefined,
  ].filter((x): x is string => !!x);
}

/** The chat call for one prompt, the path after `/api/browsers/<id>/ollama`. Ollama's is the one the page sent before. */
export function chatRequest(dialect: Dialect, model: string, prompt: string): { path: string; body: Record<string, unknown> } {
  const messages = [{ role: "user", content: prompt }];
  return dialect === "ollama"
    ? { path: "/api/chat", body: { model, messages, stream: true } }
    : { path: "/v1/chat/completions", body: { model, messages, stream: true } };
}

/** A chat call that failed before its stream → words: the relay's refusal as said, else the server's status and why. */
export function chatError(status: number, body: string): string {
  const v = parse(body);
  if (isObj(v) && v.ok === false && typeof v.error === "string") return v.error;
  return httpWords(status, body);
}

/** A piece of a streamed answer: text of the answer or of the reasoning, the end, why it ended, or an error. */
export type Piece = { answer?: string; reasoning?: string; finish?: string; done?: true; error?: string };

const textOf = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const piece = (p: Piece): Piece[] => (Object.values(p).some((x) => x !== undefined) ? [clean(p)] : []);

/** An OpenAI-style chunk or whole completion → its pieces (the first choice; `reasoning_content` or `reasoning`). */
function openaiPieces(v: unknown): Piece[] {
  if (!isObj(v)) return [];
  if (v.error !== undefined && v.error !== null) return [{ error: (isObj(v.error) ? str(v.error.message, 300) : str(v.error, 300)) ?? "the server reported an error" }];
  // vLLM's: {object: "error", message, type, code}
  if (v.object === "error") return [{ error: str(v.message, 300) ?? "the server reported an error" }];
  const c = Array.isArray(v.choices) && isObj(v.choices[0]) ? v.choices[0] : null;
  if (!c) return [];
  const d = isObj(c.delta) ? c.delta : isObj(c.message) ? c.message : {};
  return piece({
    reasoning: textOf(d.reasoning_content) ?? textOf(d.reasoning),
    answer: textOf(d.content) ?? textOf(c.text),
    finish: str(c.finish_reason, 40),
  });
}

/** One Ollama NDJSON line → its pieces (`message.content`, `message.thinking`, `done`, `error`). */
function ollamaPieces(v: unknown): Piece[] {
  if (!isObj(v)) return [];
  if (typeof v.error === "string") return [{ error: v.error }];
  const m = isObj(v.message) ? v.message : {};
  return piece({
    reasoning: textOf(m.thinking),
    answer: textOf(m.content),
    finish: v.done === true ? str(v.done_reason, 40) : undefined,
    done: v.done === true ? true : undefined,
  });
}

/**
 * A chat's body, read as it comes: `push` each piece of text, `end` once it ends. Ollama's is an NDJSON line per
 * piece (a line that isn't JSON is skipped, as the page always did). An OpenAI-style server's is server-sent events
 * (`data: {…}` lines, a blank line between events, `: comments`, `data: [DONE]` at the end; an event's JSON may
 * come split across pushes, or across `data:` lines), or, when it doesn't stream, one JSON body read at the end.
 */
export function chatStream(dialect: Dialect): { push(text: string): Piece[]; end(): Piece[] } {
  let buf = "";
  let mode: "ndjson" | "sse" | "json" | null = dialect === "ollama" ? "ndjson" : null;
  let data: string[] = [];

  const dispatch = (force: boolean): Piece[] => {
    if (!data.length) return [];
    const payload = data.join("\n").trim();
    if (payload === "[DONE]") {
      data = [];
      return [{ done: true }];
    }
    const v = parse(payload);
    if (v === undefined && !force) return [];
    data = [];
    return v === undefined ? [] : openaiPieces(v);
  };

  const line = (raw: string): Piece[] => {
    const l = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (mode === "ndjson") return l.trim() ? ollamaPieces(parse(l)) : [];
    if (l === "") return dispatch(true);
    if (l.startsWith(":")) return [];
    if (!l.startsWith("data:")) return []; // event:, id:, retry: say nothing a chat needs
    data.push(l.slice(5).replace(/^ /, ""));
    // servers that put no blank line between events still give a whole JSON per line
    return dispatch(false);
  };

  return {
    push(text) {
      buf += text;
      if (mode === null) {
        const t = buf.trimStart();
        if (!t) return [];
        mode = t.startsWith("{") || t.startsWith("[") ? "json" : "sse";
      }
      if (mode === "json") return [];
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      return lines.flatMap(line);
    },
    end() {
      if (mode === "json") {
        const whole = parse(buf);
        // one JSON body (a server that doesn't stream), else a JSON per line
        const values = whole !== undefined ? [whole] : buf.split("\n").filter((l) => l.trim()).map(parse);
        buf = "";
        if (!values.length || values.some((v) => v === undefined)) return [{ error: "the server's answer couldn't be read" }];
        const out = values.flatMap(openaiPieces);
        return out.some((p) => p.error) ? out : [...out, { done: true }];
      }
      const rest = buf;
      buf = "";
      return [...(rest ? line(rest) : []), ...(mode === "sse" ? dispatch(true) : [])];
    },
  };
}

/** Pieces → what they add: the answer's text, the reasoning's, why it ended, whether it ended, the first error. */
export function foldPieces(pieces: Piece[]): { answer: string; reasoning: string; finish?: string; done: boolean; error?: string } {
  const out: { answer: string; reasoning: string; finish?: string; done: boolean; error?: string } = { answer: "", reasoning: "", done: false };
  for (const p of pieces) {
    if (p.error && !out.error) out.error = p.error;
    if (p.answer) out.answer += p.answer;
    if (p.reasoning) out.reasoning += p.reasoning;
    if (p.finish) out.finish = p.finish;
    if (p.done) out.done = true;
  }
  return out;
}

/** A time in seconds as the page says it: "0.4", "7.4", "12". */
export const secondsLabel = (ms: number) => (ms < 10_000 ? (Math.max(0, ms) / 1000).toFixed(1) : String(Math.round(ms / 1000)));

/** The reasoning's line: "thinking… 1,240 characters · 4.2 s" while only it arrives, "1,240 characters · 6.8 s" after. */
export function reasoningLabel(chars: number, ms: number, thinking: boolean): string {
  const n = `${chars.toLocaleString("en-US")} character${chars === 1 ? "" : "s"} · ${secondsLabel(ms)} s`;
  return thinking ? `thinking… ${n}` : n;
}
