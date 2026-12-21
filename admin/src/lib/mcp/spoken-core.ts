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

/** An open thread as get_factory_status lists it (step 2): `T-12`, its short title, state, project, whether it waits for the owner. */
export type FactoryThread = { id: string; shortTitle: string; state: "working" | "waiting" | "needs_you" | "done"; project: string | null; awaitingOwner: boolean; closedProject?: boolean };

export type FactoryFacts = {
  chief: ChiefState;
  /** open threads: working, and those that need the owner */
  threadsWorking: number;
  threadsNeedYou: number;
  decisionsWaiting: number;
  /** null: the team can't be known (no chief session) */
  staffActive: number | null;
  ticketsInProgress: number;
  /** the open threads, those waiting for the owner first (absent: not read; step 1's answer) */
  threads?: FactoryThread[];
};

/**
 * get_factory_status: the chief, then what waits on the owner and what is under way. With the threads read: when some
 * wait for the owner, the second sentence names up to three of them by number and short title (the counts are in
 * `details`).
 */
export function factorySpoken(f: FactoryFacts): string {
  const awaiting = (f.threads ?? []).filter((t) => t.awaitingOwner);
  const threads = f.threadsWorking + f.threadsNeedYou;
  const needYou = awaiting.length ? 0 : f.threadsNeedYou;
  const work = threads === 0 ? "sans fil en cours" : `avec ${n(threads, "fil en cours", "fils en cours")}${needYou ? ` dont ${needYou} qui ${needYou === 1 ? "t'attend" : "t'attendent"}` : ""}`;
  const first =
    f.chief === "running"
      ? `Le Chief of Staff tourne, ${work}.`
      : f.chief === "prompt"
        ? `Le Chief of Staff attend une réponse dans son terminal, ${work}.`
        : f.chief === "no_claude"
          ? "Le terminal du Chief of Staff est ouvert, mais Claude n'y tourne pas."
          : f.chief === "none"
            ? "Le Chief of Staff ne tourne pas en ce moment."
            : "Je n'ai pas pu lire l'état du Chief of Staff.";
  if (awaiting.length) {
    const list = waitingList(
      awaiting.map((t) => ({ ref: t.id, title: t.shortTitle })),
      "fil",
      SPOKEN_LIMITS.chars - first.length - 1,
    );
    if (list) return `${first} ${list}`;
  }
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
  // (step 2: the threads)
  threadFailed: "Je n'ai pas pu lire ce fil. Réessaie dans un instant.",
  writeFailed: "Je n'ai pas pu le faire. Réessaie dans un instant.",
  badThread: "Je n'ai pas compris de quel fil il s'agit : dis par exemple T-12, ou le fil Général.",
  readOnly: "Ce branchement de Claude ne peut que lire. Pour répondre ou ouvrir une tâche, reconnecte le connecteur dans Claude.",
  notAdmin: "Ton compte n'est plus administrateur de ce serveur : je n'ai rien posté.",
  tooMany: "Trente messages en dix minutes, c'est le maximum : je n'ai rien posté. Réessaie dans un moment.",
  tooLong: "Ce message dépasse 4 000 caractères : je n'ai rien posté. Raccourcis-le.",
  empty: "Le message est vide : je n'ai rien posté.",
  shortTask: "Dis-moi ce qu'il faut faire, en une phrase au moins : je n'ai rien ouvert.",
  // (the projects closed to voice: their threads are read on the page only)
  closedProject: "Ce projet est fermé à la voix : je n'ai rien ouvert. Ouvre la tâche sur la page Chief of Staff.",
  badArgs: "Je n'ai pas compris la demande : redis-la autrement.",
} as const;

/** What a voice call in the admin says of its own bounds and of the two steps of a write (src/lib/voice). */
export const VOICE_SPOKEN = {
  tooMany: "Dix envois en dix minutes, c'est le maximum pendant un appel : je n'ai rien posté. Réessaie dans un moment.",
  tooLong: "Ce message dépasse 1 000 caractères, le maximum à la voix : je n'ai rien posté. Raccourcis-le.",
  expired: "La confirmation a expiré : je n'ai rien posté. Redis-moi le message et je te le relis.",
  mismatch: "Ce n'est pas ce que je t'ai relu : je n'ai rien posté. Je te relis la nouvelle version d'abord.",
  cancelledReply: "D'accord, je n'ai rien posté.",
  cancelledTask: "D'accord, je n'ai rien ouvert.",
  callEnded: "L'appel est terminé : je ne peux plus rien faire d'ici.",
  unknownTool: "Je ne connais pas cet outil.",
  limited: "Trop de demandes en une minute. Réessaie dans un instant.",
} as const;

// ─── Projects closed to voice ───────────────────────────────────────────────

/**
 * read_thread on a thread of a closed project: nothing of it said but its number, that it is read on the page (shown
 * there when a page of the owner's is open) and whether it waits for them.
 */
export function closedThreadSpoken(s: { ref: string; awaiting: boolean; pageOpen: boolean }): string {
  const first = `Le fil ${s.ref} appartient à un projet fermé à la voix : il se lit sur la page Chief of Staff${s.pageOpen ? ", où il est affiché" : ""}.`;
  return s.awaiting ? `${first} Il attend ta réponse.` : first;
}

/** reply_thread in a thread of a closed project: refused, nothing posted. */
export const closedReplySpoken = (ref: string | null) =>
  `${ref ? `Le fil ${ref}` : "Ce fil"} appartient à un projet fermé à la voix : je n'ai rien posté. Réponds-y sur la page Chief of Staff.`;

// ─── A voice call's two steps for a write ───────────────────────────────────

/**
 * The read-back before a write in a voice call (nothing posted yet): where it goes and the owner's words, as many as fit
 * (said, not the whole on a long one: the panel shows it whole), then "Je confirme ?". `audit`: the same without the
 * words (the audit keeps none).
 */
export function confirmSpoken(w: { kind: "reply"; ref: string | null; text: string } | { kind: "task"; project: string; text: string }): { spoken: string; audit: string } {
  const where = w.kind === "reply" ? (w.ref ? `dans le fil ${w.ref}` : "dans le fil Général") : null;
  const p = w.kind === "task" ? (speakableName(w.project) ?? "ce projet") : "";
  const lead = w.kind === "reply" ? `Je poste ${where}` : `J'ouvre une tâche pour ${p}`;
  const bare = w.kind === "reply" ? `Je poste ton message ${where}, il est sur l'écran. Je confirme ?` : `J'ouvre une tâche pour ${p}, elle est sur l'écran. Je confirme ?`;
  const audit = w.kind === "reply" ? `Relu avant de poster ${where}. Je confirme ?` : `Relu avant d'ouvrir une tâche pour ${p}. Je confirme ?`;
  for (const words of [40, 30, 20, 12, 6]) {
    const e = echoOf(w.text.replace(/[«»"]/g, " "), words);
    if (!e.words) break;
    // (cut: "en commençant par" says so; an ellipsis would end a third sentence)
    const s = e.cut ? `${lead}, en commençant par : « ${e.words} ». Je confirme ?` : `${lead} : « ${e.words} ». Je confirme ?`;
    if (s.length <= SPOKEN_LIMITS.chars && spokenRefusal(s) === null) return { spoken: s, audit };
  }
  return { spoken: spokenRefusal(bare) === null ? bare : "Je confirme ?", audit };
}

// ─── Step 2: the threads ────────────────────────────────────────────────────

const HIDDEN_G = new RegExp(HIDDEN.source, "g");
const CONTROL_G = new RegExp(CONTROL.source, "g");
const globalOf = (rx: RegExp) => new RegExp(rx.source, rx.flags.includes("g") ? rx.flags : `${rx.flags}g`);

/**
 * A person's or the chief's words made speakable (what spokenRefusal asks, but the length and the sentences, which
 * the templates fit): code blocks dropped, inline code and bold as their words, list, quote and heading marks gone,
 * anything shaped like a key as "une clé", an address as "un lien" or "un site", a path as "un fichier", other
 * slashes, underscores and marks as spaces, "#12" as "numéro 12", ids and long numbers dropped, one line.
 */
export function speakable(text: string): string {
  let t = (text ?? "").normalize("NFC").replace(/\r\n?/g, "\n");
  t = t.replace(/```[\s\S]*?(?:```|$)/g, " ").replace(/`([^`\n]*)`/g, "$1").replace(/\*\*|__/g, "");
  t = t.replace(/^[ \t]*(?:[-+*•]|\d+[.)]|>+|#{1,6})[ \t]+/gm, "");
  for (const [rx] of SECRET_PATTERNS) t = t.replace(globalOf(rx), " une clé ");
  t = t.replace(/\b(?:https?|ftp|file):\/\/\S*|\bwww\.\S*/gi, " un lien ");
  t = t.replace(/\b[\w-]+(?:\.[\w-]+)*\.(?:com|net|org|io|ai|dev|app|ro|fr|eu)\b\S*/gi, " un site ");
  t = t.replace(/(^|\s)(?:~|\.{1,2})?\/\S*/g, "$1un fichier ");
  t = t.replace(/#(\d+)/g, "numéro $1");
  t = t.replace(CONTROL_G, " ").replace(HIDDEN_G, "");
  t = t.replace(/[/*`#|<>[\]{}~^\\_]/g, " ");
  return t
    .split(/\s+/)
    .filter((w) => w && !LONG_ID.test(w))
    .map((w) => w.replace(/(\p{L})\.(?=\p{L})/gu, "$1 "))
    .join(" ")
    .replace(/\s+([,.])/g, "$1")
    .replace(/,(?:\s*,)+/g, ",")
    .replace(/^[\s,;:.!?…-]+/, "")
    .trim();
}

/** A title said inside a sentence: speakable, no sentence's end in it, `max` characters at most (cut at a word, no "…"). */
export function speakTitle(title: string | null | undefined, max = 40): string {
  const t = speakable(title ?? "")
    .replace(/[.!?…;]+/g, ",")
    .replace(/,(?:\s*,)+/g, ",")
    .replace(/[\s,:]+$/, "")
    .trim();
  if (t.length <= max && !/…$/.test(title ?? "")) return t;
  const head = t.slice(0, max + 1);
  const cut = t.length <= max ? t.length : head.lastIndexOf(" ");
  let out = (cut > 0 ? t.slice(0, cut) : t.slice(0, max)).replace(/[\s,:'’-]+$/, "");
  // (cut short: never on a little word, "brancher le")
  for (let prev = ""; prev !== out; ) {
    prev = out;
    out = out.replace(TRAILING_LITTLE, "").replace(/[\s,:'’-]+$/, "");
  }
  return out || t.slice(0, max);
}

/** Words a title cut short shouldn't end on. */
const TRAILING_LITTLE = /\s+(?:le|la|les|l|de|du|des|d|un|une|et|ou|à|au|aux|en|sur|pour|par|avec|dans|ce|cette|ces|son|sa|ses|the|a|an|of|to|and|or|for|on|in|with|at|by)$/i;

const NUMBER_WORDS = ["zéro", "un", "deux", "trois", "quatre", "cinq", "six", "sept", "huit", "neuf", "dix"];
/** "Deux", "Trois"…, digits past ten: a count opening a sentence. */
const Count = (k: number, feminine = false) => capitalised(k === 1 ? (feminine ? "une" : "un") : k <= 10 ? NUMBER_WORDS[k] : String(k));

/** "à l'instant", "il y a 5 minutes", "il y a 2 heures", "hier", "il y a 3 jours". */
export function spokenAge(at: Date, now: Date): string {
  const m = Math.floor((now.getTime() - at.getTime()) / 60_000);
  if (m < 1) return "à l'instant";
  if (m < 60) return m === 1 ? "il y a une minute" : `il y a ${m} minutes`;
  const h = Math.round(m / 60);
  if (h < 24) return h === 1 ? "il y a une heure" : `il y a ${h} heures`;
  const d = Math.round(h / 24);
  return d <= 1 ? "hier" : `il y a ${d} jours`;
}

/** Up to three threads (or tasks) waiting for the owner, by number and short title, fit into `room` characters; null if none fits. */
export function waitingList(items: readonly { ref: string; title: string | null }[], noun: "fil" | "tâche", room: number): string | null {
  const total = items.length;
  if (!total) return null;
  const fem = noun === "tâche";
  const plural = noun === "fil" ? "fils" : "tâches";
  for (const max of [40, 25, 15, 0]) {
    for (let k = Math.min(3, total); k >= 1; k--) {
      const named = items.slice(0, k).map((x) => {
        const t = max ? speakTitle(x.title, max) : "";
        return t ? `${x.ref}, ${t}` : x.ref;
      });
      let s: string;
      if (total === 1) {
        const t = max ? speakTitle(items[0].title, max) : "";
        s = `${fem ? "La tâche" : "Le fil"} ${items[0].ref}${t ? `, ${t},` : ""} attend ta réponse.`;
      } else {
        const listed = named.length === 1 ? named[0] : `${named.slice(0, -1).join(" ; ")} ; et ${named[named.length - 1]}`;
        s = k === total ? `${Count(total, fem)} ${plural} attendent ta réponse : ${listed}.` : `${Count(total, fem)} ${plural} attendent ta réponse, dont ${listed}.`;
      }
      if (s.length <= room && spokenRefusal(s) === null) return s;
    }
  }
  const bare = total === 1 ? `${fem ? "Une tâche attend" : "Un fil attend"} ta réponse.` : `${Count(total, fem)} ${plural} attendent ta réponse.`;
  return bare.length <= room ? bare : null;
}

/** Who wrote a message, as read_thread says it. */
export type Speaker = { kind: "chief" } | { kind: "owner" } | { kind: "person"; name: string | null; member: boolean };

const subjectOf = (s: Speaker): { who: string; aux: string } =>
  s.kind === "chief"
    ? { who: "le Chief of Staff", aux: "a" }
    : s.kind === "owner"
      ? { who: "tu", aux: "as" }
      : { who: `${speakableName(s.name) ?? "quelqu'un"}${s.member ? ", membre du serveur," : ""}`, aux: "a" };

/** A message's gist cut to `room`: at a word, with "…"; `more` marks a first sentence of several (its final "." as "…"). */
function gistOf(sentence: string, room: number, more: boolean): string {
  let g = sentence.trim();
  if (more) g = g.replace(/[.…]+$/, "…");
  else if (!/[.!?…]$/.test(g)) g = `${g}.`;
  if (g.length <= room) return g;
  const head = g.slice(0, Math.max(1, room - 1));
  const cut = head.lastIndexOf(" ");
  return `${(cut > room / 3 ? head.slice(0, cut) : head).replace(/[\s,;:'’-]+$/, "")}…`;
}

/**
 * Who spoke last and the gist, one sentence: "Le Chief of Staff a écrit il y a 5 minutes : Je déploie ce soir ?"; a
 * message of several sentences: "…, en 4 phrases ; la première : Le build est vert…"; cut to `room` at a word with
 * "…"; only attachments: "… a envoyé 2 pièces jointes …". `lead` opens the sentence ("Dans le fil Général").
 */
export function lastWordsSpoken(m: { speaker: Speaker; at: Date; text: string; attachments: number }, now: Date, room: number, lead = "", withWords = true): string {
  const { who, aux } = subjectOf(m.speaker);
  const age = spokenAge(m.at, now);
  const open = (rest: string) => capitalised(lead ? `${lead}, ${who} ${rest}` : `${who} ${rest}`);
  if (!withWords) return open(`${aux} écrit en dernier, ${age}.`);
  const said = speakable(m.text);
  if (!said) {
    if (m.attachments) return open(`${aux} envoyé ${m.attachments === 1 ? "une pièce jointe" : `${m.attachments} pièces jointes`} ${age}.`);
    return open(`${aux} écrit ${age} un message sans texte à lire.`);
  }
  const sentences = sentencesOf(said);
  const head = sentences.length > 1 ? open(`${aux} écrit ${age}, en ${sentences.length} phrases ; la première : `) : open(`${aux} écrit ${age} : `);
  return `${head}${gistOf(sentences[0], room - head.length, sentences.length > 1)}`;
}

/** What read_thread says, from these facts. */
export type ThreadSpokenFacts = {
  /** "T-6"; null: the main chat */
  ref: string | null;
  title: string | null;
  view: "working" | "waiting" | "needs_you" | "done" | "closed" | null;
  awaiting: boolean;
  /** the numbers of its decisions waiting */
  decisions: readonly number[];
  /** its last message said (text or split; not the page's own lines), or null */
  last: { speaker: Speaker; at: Date; text: string; attachments: number } | null;
  now: Date;
  /** false: who spoke last and when, without the gist (what the audit keeps) */
  withWords?: boolean;
};

/**
 * read_thread: where the thread stands for the owner (its decisions waiting, to be answered on the page; waiting for
 * an answer; at work, done, closed), then who spoke last and the gist.
 */
export function threadSpoken(f: ThreadSpokenFacts): string {
  const build = (titleMax: number): string => {
    const t = f.ref ? speakTitle(f.title, titleMax) : "";
    const name = f.ref ? `Le fil ${f.ref}${t ? `, ${t},` : ""}` : "Le fil Général";
    const ds = f.decisions;
    let first = "";
    if (f.ref && ds.length === 1) first = `${name} attend ta décision D-${ds[0]}, à prendre sur la page Chief of Staff.`;
    else if (f.ref && ds.length > 1 && ds.length <= 3) first = `${name} attend ${Count(ds.length, true).toLowerCase()} décisions, ${spokenList(ds.map((d) => `D-${d}`))}, à prendre sur la page Chief of Staff.`;
    else if (f.ref && ds.length > 3) first = `${name} attend ${ds.length} décisions, à prendre sur la page Chief of Staff.`;
    else if (f.awaiting) first = `${name} attend ta réponse.`;
    else if (f.ref) first = `${name} ${f.view === "waiting" ? "est en attente" : f.view === "done" ? "est terminé" : f.view === "closed" ? "est fermé" : f.view === "needs_you" ? "a reçu ta réponse" : "est en cours"}.`;
    const room = SPOKEN_LIMITS.chars - (first ? first.length + 1 : 0);
    const second = f.last
      ? lastWordsSpoken(f.last, f.now, room, f.ref || first ? "" : "Dans le fil Général", f.withWords !== false)
      : f.ref
        ? "Il n'y a pas encore de message."
        : first
          ? "Il n'y a pas encore de message."
          : "Le fil Général n'a pas encore de message.";
    return first ? `${first} ${second}` : second;
  };
  for (const max of [40, 20, 0]) {
    const s = build(max);
    if (s.length <= SPOKEN_LIMITS.chars && spokenRefusal(s) === null) return s;
  }
  return build(0);
}

/** The chief's part in what a write says: whether it will read it soon. */
function chiefWill(chief: ChiefState, what: "message" | "task"): string {
  if (chief === "none" || chief === "no_claude") return what === "message" ? "le Chief of Staff ne tourne pas, ton message l'attendra." : "le Chief of Staff ne tourne pas, le fil l'attendra.";
  if (chief === "prompt") return what === "message" ? "le Chief of Staff attend une réponse dans son terminal, il le lira ensuite." : "le Chief of Staff attend une réponse dans son terminal, il le prendra en charge ensuite.";
  if (chief === "running") return what === "message" ? "le Chief of Staff va le lire." : "le Chief of Staff le prendra en charge.";
  return what === "message" ? "le Chief of Staff en sera averti." : "le Chief of Staff le prendra en charge.";
}

/** The echo of what was posted: its first 12 words, speakable, no sentence's end in it. */
export const ECHO_WORDS = 12;
function echoOf(text: string, max = ECHO_WORDS): { words: string; cut: boolean } {
  const all = speakable(text)
    .replace(/[.!?…;]+/g, ",")
    .split(/\s+/)
    .filter(Boolean);
  const words = all
    .slice(0, max)
    .join(" ")
    .replace(/,(?:\s*,)+/g, ",")
    .replace(/[\s,:'’-]+$/, "");
  return { words, cut: all.length > max };
}

/**
 * reply_thread: where it was posted, its first 12 words at most (never more of the text), then whether the chief
 * reads it soon and that a closed thread is open again. `audit`: the same without the words (the audit keeps none).
 */
export function replySpoken(r: { ref: string | null; text: string; reopened: boolean; chief: ChiefState }): { spoken: string; audit: string } {
  const where = r.ref ? `dans le fil ${r.ref}` : "dans le fil Général";
  const then = r.reopened ? `Le fil était fermé : il est rouvert, et ${chiefWill(r.chief, "message")}` : capitalised(chiefWill(r.chief, "message"));
  const plain = `C'est posté ${where}.`;
  const e = echoOf(r.text);
  const first = !e.words ? plain : e.cut ? `C'est posté ${where}, en commençant par : ${e.words}…` : `C'est posté ${where} : ${e.words}.`;
  const spoken = `${first} ${then}`;
  return { spoken: spoken.length <= SPOKEN_LIMITS.chars && spokenRefusal(spoken) === null ? spoken : `${plain} ${then}`, audit: `${plain} ${then}` };
}

/** create_task: the thread opened, for which project, and whether the chief takes it soon. */
export function taskSpoken(t: { ref: string; project: string | null; chief: ChiefState }): string {
  const p = speakableName(t.project);
  return `C'est noté : j'ai ouvert le fil ${t.ref}${p ? ` pour ${p}` : ""}. ${capitalised(chiefWill(t.chief, "task"))}`;
}

/**
 * show_thread (the voice focus): the thread (its number and short title) or the main chat shown on the owner's Chief of Staff
 * page; with no page of theirs open (none asked the server in the last 20 s), that it will show once one is.
 */
export function showSpoken(s: { ref: string | null; title: string | null; pageOpen: boolean }): string {
  const tail = s.pageOpen ? "est affiché sur la page Chief of Staff." : "s'affichera sur la page Chief of Staff dès qu'elle est ouverte.";
  if (!s.ref) return `Le fil Général ${tail}`;
  for (const max of [40, 20, 0]) {
    const t = max ? speakTitle(s.title, max) : "";
    const out = `Le fil ${s.ref}${t ? `, ${t},` : ""} ${tail}`;
    if (out.length <= SPOKEN_LIMITS.chars && spokenRefusal(out) === null) return out;
  }
  return `Le fil ${s.ref} ${tail}`;
}

/** create_task when the project isn't one: nothing opened; several matched (which one?), or none (the projects there are). */
export function projectChoiceSpoken(kind: "many" | "none", names: readonly (string | null)[]): string {
  if (kind === "none" && !names.length) return "Je n'ai rien ouvert : aucun projet n'est suivi sur ce serveur.";
  if (kind === "none") return `Je n'ai rien ouvert : je ne trouve pas ce projet. ${projectsSpoken(names)}`;
  // (one left once the closed projects are set aside: asked by name)
  if (names.length === 1) return speakableName(names[0]) ? `Je n'ai rien ouvert : veux-tu dire ${speakableName(names[0])} ?` : "Je n'ai rien ouvert : je ne sais pas de quel projet il s'agit.";
  const sayable = names.map(speakableName).filter((x): x is string => !!x);
  for (let k = Math.min(sayable.length, 4); k >= 1; k--) {
    const listed = k < names.length ? `dont ${spokenList(sayable.slice(0, k))}` : spokenList(sayable.slice(0, k));
    const s = `Je n'ai rien ouvert : ${names.length} projets correspondent, ${listed}. Lequel veux-tu ?`;
    if (s.length <= SPOKEN_LIMITS.chars && spokenRefusal(s) === null) return s;
  }
  return `Je n'ai rien ouvert : ${names.length} projets correspondent. Lequel veux-tu ?`;
}

/** A task (a thread opened through the connector) as the lists say it, and its state in words. */
export type TaskFacts = { ref: string; title: string; view: "working" | "waiting" | "needs_you" | "done" | "closed"; awaiting: boolean };

const taskState = (t: TaskFacts) => (t.awaiting ? "attend ta réponse" : t.view === "waiting" ? "est en attente" : t.view === "done" ? "est terminée" : t.view === "closed" ? "est fermée" : t.view === "needs_you" ? "a reçu ta réponse" : "est en cours");

/** "T-12, Passerelle vocale, est en cours": one task, for `details.tasks[].spoken`. */
export function taskLine(t: TaskFacts): string {
  const title = speakTitle(t.title, 40);
  return `${t.ref}${title ? `, ${title},` : ""} ${taskState(t)}`;
}

/** list_recent_tasks with tasks: how many and the latest (or those waiting, up to three, by number and short title). */
export function tasksSpoken(tasks: readonly TaskFacts[], waitingOnly: boolean): string {
  if (!tasks.length) return recentTasksSpoken(0, waitingOnly);
  if (waitingOnly) return waitingList(tasks.map((t) => ({ ref: t.ref, title: t.title })), "tâche", SPOKEN_LIMITS.chars) ?? recentTasksSpoken(tasks.length, true);
  for (const max of [40, 20, 0]) {
    const latest = tasks[0];
    const title = max ? speakTitle(latest.title, max) : "";
    const named = `${latest.ref}${title ? `, ${title},` : ""} ${taskState(latest)}`;
    const s = tasks.length === 1 ? `Une seule tâche a été lancée à la voix : ${named}.` : `${tasks.length} tâches récentes lancées à la voix ; la dernière, ${named}.`;
    if (s.length <= SPOKEN_LIMITS.chars && spokenRefusal(s) === null) return s;
  }
  return recentTasksSpoken(tasks.length, false);
}
