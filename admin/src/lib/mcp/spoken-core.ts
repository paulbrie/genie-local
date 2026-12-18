// What the Claude connector says aloud (spoken-core.test.ts): every tool's `spoken` is a French sentence or two that Claude
// reads out in voice mode, made here from fixed templates and the facts the server knows; no model is asked in a
// request. `spokenRefusal` is the rule every one of them passes (and, from step 2, the chief's own sentences): two
// sentences and 240 characters at most, no markdown, no list, no path, no URL, no long id, no control character, nothing
// shaped like a secret. Pure. See AGENTS.md "The Claude connector".

import { SECRET_PATTERNS } from "../repo-file-guard";

export const SPOKEN_LIMITS = { chars: 240, sentences: 2 } as const;

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const HIDDEN = /[­​-‏‪-‮⁠-⁩﻿]/;
const MARKDOWN = /[*`#|<>[\]{}~^\\]|(?:^|\s)_|_(?:\s|$)|^\s*(?:[-+]|\d+[.)])\s/;
const URL_LIKE = /\b(?:https?|ftp|file):|\bwww\.|\b[a-z0-9-]+\.(?:com|net|org|io|ai|dev|app|ro|fr|eu)\b/i;
/** a run of 7 or more letters and digits holding a digit (a hash, an id), or 7 or more digits */
const LONG_ID = /(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{7,}|\d{7,}/;
const IDENTIFIER = /\w_\w/;

/** The sentences of a text: cut after `.`, `!`, `?` or `…` followed by a space or the end. */
export function sentencesOf(s: string): string[] {
  return s
    .split(/(?<=[.!?…])\s+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/** Why `s` can't be read aloud as it is, or null. */
export function spokenRefusal(s: string): string | null {
  if (typeof s !== "string" || !s.trim()) return "it is empty";
  if (s.length > SPOKEN_LIMITS.chars) return `it is ${s.length} characters; ${SPOKEN_LIMITS.chars} at most`;
  if (CONTROL.test(s)) return "it holds a line break or a control character";
  if (HIDDEN.test(s)) return "it holds a hidden or direction character";
  if (sentencesOf(s).length > SPOKEN_LIMITS.sentences) return `it has ${sentencesOf(s).length} sentences; ${SPOKEN_LIMITS.sentences} at most`;
  if (URL_LIKE.test(s)) return "it holds an address (a URL or a domain)";
  if (s.includes("/")) return "it holds a slash (a path?)";
  if (MARKDOWN.test(s)) return "it holds markdown or a list";
  if (IDENTIFIER.test(s)) return "it holds an identifier (a word with underscores)";
  if (LONG_ID.test(s)) return "it holds a long id or number";
  for (const [rx, what] of SECRET_PATTERNS) if (rx.test(s)) return `it holds what looks like ${what}`;
  return null;
}

// ─── Words ──────────────────────────────────────────────────────────────────

/** "1 fil", "3 fils". */
const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;

/** A list read out: "A", "A et B", "A, B et C". */
export function spokenList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} et ${items[items.length - 1]}`;
}

/**
 * A project's name as it can be said: its name or slug, separators and dots as spaces, only letters, digits, spaces and
 * `'’&+`, no long ids or numbers, at most 30 characters (cut at a word); null when nothing sayable is left.
 */
export function speakableName(s: string | null | undefined): string | null {
  const words = (s ?? "")
    .normalize("NFC")
    .replace(/[_/\\|:.-]+/g, " ")
    .replace(/[^\p{L}\p{N} '’&+]/gu, " ")
    .split(/\s+/)
    .map((w) => w.replace(/^['’]+|['’]+$/g, ""))
    .filter((w) => w && !LONG_ID.test(w) && !/\d{5,}/.test(w));
  let out = "";
  for (const w of words) {
    const next = out ? `${out} ${w}` : w;
    if (next.length > 30) break;
    out = next;
  }
  return out || null;
}

// ─── Templates ──────────────────────────────────────────────────────────────

/** list_projects: how many, and their names as far as they fit. */
export function projectsSpoken(names: readonly (string | null)[]): string {
  const sayable = names.map(speakableName).filter((x): x is string => !!x);
  const total = names.length;
  if (total === 0) return "Aucun projet n'est suivi sur ce serveur pour l'instant.";
  if (total === 1) return sayable.length ? `Il y a un seul projet : ${sayable[0]}.` : "Il y a un seul projet.";
  const head = `Il y a ${total} projets`;
  if (!sayable.length) return `${head}.`;
  // as many names as fit, the rest said as a count
  for (let k = Math.min(sayable.length, 6); k >= 1; k--) {
    const shown = sayable.slice(0, k);
    const rest = total - k;
    const s = rest > 0 ? `${head}, dont ${spokenList(shown)}, et ${n(rest, "autre", "autres")}.` : `${head} : ${spokenList(shown)}.`;
    if (s.length <= SPOKEN_LIMITS.chars) return s;
  }
  return `${head}.`;
}

/** The chief's terminal as get_factory_status reads it. */
export type ChiefState = "running" | "prompt" | "no_claude" | "none" | "unknown";

export type FactoryFacts = {
  chief: ChiefState;
  /** open threads: working, and those that need the owner */
  threadsWorking: number;
  threadsNeedYou: number;
  decisionsWaiting: number;
  /** null: the team can't be known (no chief session) */
  staffActive: number | null;
  ticketsInProgress: number;
};

/** get_factory_status: the chief, then what waits on the owner and what is under way. */
export function factorySpoken(f: FactoryFacts): string {
  const threads = f.threadsWorking + f.threadsNeedYou;
  const work = threads === 0 ? "sans fil en cours" : `avec ${n(threads, "fil en cours", "fils en cours")}${f.threadsNeedYou ? ` dont ${f.threadsNeedYou} qui ${f.threadsNeedYou === 1 ? "t'attend" : "t'attendent"}` : ""}`;
  const first =
    f.chief === "running"
      ? `Le chef d'équipe tourne, ${work}.`
      : f.chief === "prompt"
        ? `Le chef d'équipe attend une réponse dans son terminal, ${work}.`
        : f.chief === "no_claude"
          ? "Le terminal du chef d'équipe est ouvert, mais Claude n'y tourne pas."
          : f.chief === "none"
            ? "Le chef d'équipe ne tourne pas en ce moment."
            : "Je n'ai pas pu lire l'état du chef d'équipe.";
  const parts: string[] = [];
  if (f.decisionsWaiting) parts.push(f.decisionsWaiting === 1 ? "1 décision t'attend" : `${f.decisionsWaiting} décisions t'attendent`);
  if (f.ticketsInProgress) parts.push(f.ticketsInProgress === 1 ? "1 ticket est en cours" : `${f.ticketsInProgress} tickets sont en cours`);
  if (f.staffActive) parts.push(f.staffActive === 1 ? "1 membre de l'équipe est actif" : `${f.staffActive} membres de l'équipe sont actifs`);
  const second = parts.length ? `${capitalised(spokenList(parts))}.` : "Rien d'autre ne t'attend.";
  const both = `${first} ${second}`;
  return both.length <= SPOKEN_LIMITS.chars ? both : first;
}

const capitalised = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** list_recent_tasks before any task was started by voice (step 1: none can be yet). */
export function recentTasksSpoken(count: number, waitingOnly: boolean): string {
  if (count === 0) return waitingOnly ? "Aucune tâche lancée à la voix n'attend ta réponse." : "Aucune tâche n'a encore été lancée à la voix.";
  return waitingOnly ? `${n(count, "tâche attend", "tâches attendent")} ta réponse.` : `${n(count, "tâche récente", "tâches récentes")} lancée${count === 1 ? "" : "s"} à la voix.`;
}

/** What a tool says when it can't answer. */
export const SPOKEN_ERRORS = {
  notReady: "Le connecteur n'est pas encore prêt sur ce serveur : sa base de données doit d'abord être mise à jour.",
  failed: "Je n'ai pas pu lire l'état de l'usine. Réessaie dans un instant.",
  limited: "Trop d'appels en une minute. Réessaie dans un instant.",
} as const;
