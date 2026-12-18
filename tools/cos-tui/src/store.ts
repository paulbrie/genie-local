// What the terminal remembers between runs: what you sent (for ↑), the look you chose, the questions you dismissed
// here, the questions the chief of staff asked (kept until answered or dismissed, as its transcript's window moves
// on; one list per chief of staff followed, never the demo's), and the names the chief of staff gave its agents
// (their descriptions, which its transcript holds only for a while). One small JSON file under $XDG_STATE_HOME/cos-tui (~/.local/state/cos-tui), owner-only. A message
// that looks like it holds a credential is never written: it is in ↑ for this run only. A save changes only what it
// names.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { redact } from "./clean.ts";
import { type Kept, KEPT_MAX } from "./questions.ts";
import type { ThemeChoice } from "./theme.ts";

export type Persisted = {
  history: string[];
  theme?: ThemeChoice;
  motion?: boolean;
  mouse?: boolean;
  showSteps?: boolean;
  showEvents?: boolean;
  settled?: string[];
  /** the questions it asked, by the chief of staff followed (app.ts questionsKey) */
  asked?: Record<string, Kept[]>;
  /** an agent's brief (its key, names.ts keyOf) → the description the chief of staff gave it */
  names?: Record<string, string>;
};

export type Store = { load(): Persisted; save(p: Partial<Persisted>): void };

export const HISTORY_MAX = 200;
/** The names kept: the latest. */
export const NAMES_MAX = 300;

const bounded = (names: Record<string, string> | undefined) => (names ? Object.fromEntries(Object.entries(names).slice(-NAMES_MAX)) : undefined);

/** The lists of questions kept: a few, each its latest KEPT_MAX. */
const boundedAsked = (asked: Record<string, Kept[]> | undefined) => (asked ? Object.fromEntries(Object.entries(asked).slice(-8).map(([k, v]) => [k, v.slice(-KEPT_MAX)])) : undefined);

/** A question as it was saved, if it still has the shape of one. */
function keptOf(v: unknown): Kept | null {
  const o = v as Record<string, unknown>;
  if (!o || typeof o !== "object") return null;
  const num = (x: unknown) => typeof x === "number" && Number.isFinite(x);
  if (typeof o.id !== "string" || typeof o.text !== "string" || typeof o.turn !== "string" || !num(o.at) || !num(o.last)) return null;
  const wordings = Array.isArray(o.wordings) ? o.wordings.filter((w): w is string => typeof w === "string") : [];
  return { id: o.id, text: o.text, wordings: wordings.length ? wordings : [o.text], turn: o.turn, at: o.at as number, last: o.last as number, listed: o.listed === true, answered: num(o.answered) ? (o.answered as number) : null };
}

const askedOf = (v: unknown): Record<string, Kept[]> | undefined =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, list]) => [k, Array.isArray(list) ? list.map(keptOf).filter((q): q is Kept => q !== null) : []]))
    : undefined;

export function defaultStateDir(): string {
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "cos-tui");
}

export function fileStore(dir: string): Store {
  const file = path.join(dir, "state.json");
  let timer: NodeJS.Timeout | null = null;
  let pending: Persisted | null = null;
  let current: Persisted | null = null;
  const flush = () => {
    timer = null;
    if (!pending) return;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(pending), { mode: 0o600 });
      renameSync(tmp, file);
    } catch {
      /* a read-only home: nothing kept, nothing broken */
    }
    pending = null;
  };
  process.once("exit", flush);
  return {
    load() {
      if (current) return current;
      try {
        const v = JSON.parse(readFileSync(file, "utf8")) as Persisted;
        const names = v.names && typeof v.names === "object" ? Object.fromEntries(Object.entries(v.names).filter(([k, n]) => typeof k === "string" && typeof n === "string")) : undefined;
        current = { ...v, names, asked: askedOf(v.asked), history: Array.isArray(v.history) ? v.history.filter((h) => typeof h === "string").slice(-HISTORY_MAX) : [] };
      } catch {
        current = { history: [] };
      }
      return current;
    },
    save(p) {
      const next = { ...this.load(), ...p };
      const history = next.history.filter((h) => redact(h) === h).slice(-HISTORY_MAX);
      current = next;
      pending = { ...next, history, settled: (next.settled ?? []).slice(-500), names: bounded(next.names), asked: boundedAsked(next.asked) };
      timer ??= setTimeout(flush, 400);
    },
  };
}

/** Kept in memory only: tests, and --no-state. */
export function memoryStore(initial: Persisted = { history: [] }): Store & { saved: Persisted } {
  const s = {
    saved: initial,
    load: () => s.saved,
    save: (p: Partial<Persisted>) => {
      s.saved = { ...s.saved, ...p };
      if (p.names) s.saved.names = bounded(p.names);
    },
  };
  return s;
}
