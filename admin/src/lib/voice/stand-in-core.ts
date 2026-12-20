// The stand-in agent (stand-in-core.test.ts), pure: what a voice call's agent would do with a sentence, by fixed
// rules instead of a model, so the panel, the tools, the two steps of a write and the page following can be tried and
// tested with no account and no sound. A sentence in French or English becomes one of the call's client tools (the
// same names and parameters a real agent gets), the owner's yes to a write read back (`confirm`), their no
// (`cancel_write`), or a line of its own. Only on a test instance (VOICE_STAND_IN=1, never production). See AGENTS.md
// "The voice call in the admin".

import type { CallLang } from "./call-core";

/** What the stand-in does with one sentence. */
export type StandInTurn =
  | { kind: "tool"; tool: string; params: Record<string, unknown> }
  | { kind: "say"; text: string };

/** A write read back and waiting for the yes, as the agent knows it: the tool, its arguments and the confirmation. */
export type HeldWrite = { tool: string; params: Record<string, unknown>; confirm: string };

const norm = (s: string) =>
  s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[’']/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** "T-12", "t12", "12", "fil 12", "thread 12" in a sentence: the thread's number; "General", "main"/"principal": General, the main chat. */
function threadIn(s: string): string | null {
  if (/\b(chat principal|main chat|principal|general)\b/.test(s)) return "main";
  const m = /\b(?:t\s*-?\s*|fil\s+|thread\s+|numero\s+|#)(\d{1,6})\b/.exec(s) ?? /\b(\d{1,6})\b/.exec(s);
  return m ? `T-${m[1]}` : null;
}

const YES = /^(oui|yes|ok|okay|d accord|vas y|go|confirme|je confirme|poste|post it|c est bon|yes please|oui vas y)\b/;
const NO = /^(non|no|annule|cancel|laisse tomber|pas maintenant|stop)\b/;

/** The words after the first ":" (or after "that"/"que"), as the text to write. */
function textAfter(raw: string): string | null {
  const i = raw.indexOf(":");
  if (i >= 0) return raw.slice(i + 1).trim() || null;
  return null;
}

/**
 * One sentence of the owner's: a tool call, the yes or no to a held write, or a line. The held write's yes passes its
 * arguments back unchanged with `confirm`, as a real agent must.
 */
export function standInTurn(raw: string, ctx: { held: HeldWrite | null; lang: CallLang }): StandInTurn {
  const s = norm(raw);
  const en = ctx.lang === "en";
  if (!s) return { kind: "say", text: en ? "I didn't hear anything." : "Je n'ai rien entendu." };
  if (ctx.held && YES.test(s)) return { kind: "tool", tool: ctx.held.tool, params: { ...ctx.held.params, confirm: ctx.held.confirm } };
  if (ctx.held && NO.test(s)) return { kind: "tool", tool: "cancel_write", params: { confirm: ctx.held.confirm } };

  // a reply: "réponds dans le fil 12 : …", "reply in thread 12: …", "dis dans le chat principal : …"
  if (/\b(reponds|repond|reply|ecris|dis|answer|write)\b/.test(s)) {
    const thread = threadIn(s.split(":")[0]);
    const text = textAfter(raw);
    if (thread && text) return { kind: "tool", tool: "reply_thread", params: { thread, text } };
    return { kind: "say", text: en ? "Which thread, and what should I post? Say for example: reply in thread 12: yes, go ahead." : "Dans quel fil, et quoi ? Dis par exemple : réponds dans le fil 12 : oui, vas-y." };
  }
  // a task: "crée une tâche pour Portail : …", "open a task for Portal: …"
  if (/\b(tache|task)\b/.test(s) && /\b(cree|creer|ouvre|ouvrir|nouvelle|create|open|new)\b/.test(s)) {
    const head = raw.split(":")[0];
    const m = /\b(?:pour|sur|for|on)\s+(?:le\s+projet\s+|the\s+project\s+|projet\s+|project\s+)?(.+?)\s*$/i.exec(head);
    const text = textAfter(raw);
    if (m && text) return { kind: "tool", tool: "create_task", params: { project: m[1].trim(), description: text } };
    return { kind: "say", text: en ? "For which project, and what is to be done? Say: open a task for Portal: …" : "Pour quel projet, et que faut-il faire ? Dis : crée une tâche pour Portail : …" };
  }
  // show: "montre le fil 12", "affiche le chat principal", "show thread 12"
  if (/\b(montre|affiche|show|display)\b/.test(s)) {
    const thread = threadIn(s);
    if (thread) return { kind: "tool", tool: "show_thread", params: { thread } };
  }
  // read: "lis le fil 12", "que dit le fil 12", "read thread 12", "quoi de neuf dans le chat principal"
  if (/\b(lis|lire|read|que dit|what does|quoi de neuf|what s new|nouveau)\b/.test(s)) {
    const thread = threadIn(s);
    if (thread) return { kind: "tool", tool: "read_thread", params: { thread } };
  }
  if (/\b(taches|tasks)\b/.test(s)) return { kind: "tool", tool: "list_recent_tasks", params: /\b(attend\w*|waiting)\b/.test(s) ? { waiting_only: true } : {} };
  if (/\b(projets|projects)\b/.test(s)) return { kind: "tool", tool: "list_projects", params: {} };
  if (/\b(etat|statut|status|usine|factory|en est|m attend|waiting for me|what s up)\b/.test(s)) return { kind: "tool", tool: "get_factory_status", params: {} };
  if (ctx.held) return { kind: "say", text: en ? "Should I post it? Say yes or no." : "Je le poste ? Dis oui ou non." };
  return { kind: "say", text: en ? "I didn't understand. Ask me the factory's status, to read a thread, or to reply in one." : "Je n'ai pas compris. Demande-moi l'état de l'usine, de lire un fil ou d'y répondre." };
}

/** The stand-in's first words. */
export const greeting = (lang: CallLang) => (lang === "en" ? "Hello, I'm listening." : "Bonjour, je t'écoute.");

/** Scripted conversations (the panel's stand-in controls; the tests), sentence by sentence. */
export const STAND_IN_SCRIPTS: Record<string, readonly string[]> = {
  status: ["Quel est l'état de l'usine ?"],
  "read and reply": ["Quel est l'état de l'usine ?", "Lis-moi le fil 1", "Réponds dans le fil 1 : oui, vas-y, on livre vendredi.", "oui"],
  "reply, then no": ["Réponds dans le fil 1 : finalement non.", "non"],
};
