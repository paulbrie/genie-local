// The Chief of Staff's decisions, pure (core.test.ts), and safe in the browser: no imports. A decision is what the
// chief (the Claude session that delegates, chief-of-staff.ts) needs the owner to say before it acts: a push, a
// deploy, a mail, a key, a choice. It opens one with the CLI (scripts/cos.mts), the page /chief shows it, an admin
// answers it there, and the chief is told by one fixed line in its terminal (never the words typed on the page), reads
// the answer with the CLI, carries it out and records the outcome. The page runs nothing. See AGENTS.md "Chief of
// Staff page".

// ─── Kinds ──────────────────────────────────────────────────────────────────

export const DECISION_KINDS = ["push", "deploy", "send_email", "key", "delete", "server_setting", "spend", "start_worker", "close_ticket", "other"] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];
export const isDecisionKind = (s: string): s is DecisionKind => (DECISION_KINDS as readonly string[]).includes(s);

/**
 * The kinds that are always answered one by one, on their own card (the owner's rule, 2026-12-18): a typed batch or
 * "Yes to all" leaves them out and says so. Asking about one or putting it off isn't an answer, so a batch may do those.
 */
export const ONE_BY_ONE: readonly DecisionKind[] = ["deploy", "send_email", "key", "delete", "server_setting", "spend"];
export const isOneByOne = (k: string) => (ONE_BY_ONE as readonly string[]).includes(k);

/** How a kind reads on its chip. */
export const KIND_LABEL: Record<DecisionKind, string> = {
  push: "push",
  deploy: "deploy",
  send_email: "send email",
  key: "key",
  delete: "delete",
  server_setting: "server setting",
  spend: "spend",
  start_worker: "start staff",
  close_ticket: "close ticket",
  other: "other",
};

/** The verb the Yes button repeats ("Yes, push"), so a click says what it approves. */
export const YES_VERB: Record<DecisionKind, string> = {
  push: "push",
  deploy: "deploy",
  send_email: "send",
  key: "go ahead",
  delete: "delete",
  server_setting: "change it",
  spend: "spend",
  start_worker: "start",
  close_ticket: "close",
  other: "go ahead",
};

// ─── States ─────────────────────────────────────────────────────────────────

/** As kept. Snoozed isn't a state of its own: an open decision with `snoozed_until` ahead (viewState). */
export const DECISION_STATES = ["open", "answered", "done", "failed", "withdrawn"] as const;
export type DecisionState = (typeof DECISION_STATES)[number];
export type ViewState = DecisionState | "snoozed";

export function viewState(state: DecisionState, snoozedUntil: Date | null, now: Date): ViewState {
  return state === "open" && snoozedUntil && snoozedUntil.getTime() > now.getTime() ? "snoozed" : state;
}

/** Answered, asked about or put off: only while open (snoozed included). First answer wins: the store's update is conditional on it. */
export const canAnswer = (s: DecisionState) => s === "open";
/** Withdrawn by the chief: while open or answered (an answer it won't carry out, said why). */
export const canWithdraw = (s: DecisionState) => s === "open" || s === "answered";
/** An outcome that closes it (--done, --failed) needs an answer first; a note or a step on the way can come any time before it closes. */
export function outcomeRefusal(s: DecisionState, closes: boolean): string | null {
  if (s === "done" || s === "failed" || s === "withdrawn") return `it is ${s} already`;
  if (closes && s !== "answered") return "it isn't answered yet: only an answered decision is done or failed";
  return null;
}

export const OUTCOME_KINDS = ["committed", "pushed", "deployed", "sent", "started", "closed", "deleted", "changed", "done", "failed", "note"] as const;
export type OutcomeKind = (typeof OUTCOME_KINDS)[number];
export const isOutcomeKind = (s: string): s is OutcomeKind => (OUTCOME_KINDS as readonly string[]).includes(s);

// ─── What a decision holds ──────────────────────────────────────────────────

export const LIMITS = {
  titleMin: 25,
  titleMax: 160,
  /** context, if yes, if no, checked, not checked */
  text: 4000,
  /** risk, waiting on */
  short: 1000,
  subject: 160,
  options: 6,
  option: 40,
  comment: 2000,
  outcome: 2000,
  ref: 200,
  why: 1000,
  key: 120,
} as const;

/** Text as kept: no NUL (Postgres refuses it), CRLF as LF, trimmed. */
export const kept = (s: string) => s.replace(/\u0000/g, "").replace(/\r\n?/g, "\n").trim();

const PRONOUNS = "it|this|that|them|these|those|both|all of (?:it|them|these|those)|the (?:above|same|one|other one|thing)";
// what may follow a pronoun used as the whole target: the end, punctuation, or a little word that names nothing
const AFTER = "$|[?.!,:;]|\\s+(?:now|then|too|again|anyway|yet|please|as|so|to|or|and|for|on|with|at|in|into|from|first|today|tonight|later|asap)\\b";
const PRONOUN_TARGET = new RegExp(
  `^(?:(?:shall|should|can|could|may|do|will|would|must)\\s+(?:i|we)\\s+)?(?:(?:go\\s+ahead\\s+(?:and\\s+)?(?:with\\s+)?|proceed\\s+with\\s+|carry\\s+on\\s+with\\s+)|(?:do|push|deploy|send|delete|merge|ship|run|start|close|apply|approve|use|keep|take|commit|release|remove|revert|accept|change|fix|redo)\\s+)?(?:${PRONOUNS})(?:${AFTER})`,
  "i",
);
const BARE_ASK = /^(?:(?:shall|should|can|could|may|do|will|would)\s+(?:i|we)\s+(?:go\s+ahead|proceed|continue|carry\s+on|do\s+so|go)\b|(?:is|are)\s+(?:it|this|that|these|those)\s+(?:ok|okay|fine|alright|good)\b|which\s+(?:one|of\s+(?:them|these|those|the\s+two))\b|which\s+(?:should|do|shall)\s+(?:i|we)\b|ok(?:ay)?\s+to\s+(?:go|proceed|continue)\b|go\s+ahead\b|yes\s+or\s+no\b|any\s+objections?\b)/i;
const BACK_REFERENCE = /\b(?:the above|as above|as discussed|as (?:i )?(?:said|mentioned)|mentioned (?:above|earlier|before)|from before|the previous one|the last one)\b/i;

/**
 * Why a title can't stand alone, or null. It must name the action and its target ("Push acccess #964, invite links
 * expire after 7 days, to origin/main?"), so it is read once and understood away from the terminal: 25 to 160
 * characters, one line, not a pronoun as the target ("Shall I push it to main?"), not a bare "go ahead?", nothing
 * pointing back at text elsewhere ("as discussed").
 */
export function titleRefusal(title: string): string | null {
  const t = kept(title);
  if (/\n/.test(t)) return "a title is one line";
  if (t.length < LIMITS.titleMin) return `a title of ${t.length} characters can't name the action and its target: ${LIMITS.titleMin} at least ("Push acccess #964, invite links expire, to origin/main?")`;
  if (t.length > LIMITS.titleMax) return `a title is ${LIMITS.titleMax} characters at most; the rest goes in --context`;
  const s = t.replace(/^["'“‘(\s]+/, "");
  if (BARE_ASK.test(s) || PRONOUN_TARGET.test(s)) return `"${t.slice(0, 40)}${t.length > 40 ? "…" : ""}" names no target: say what and which ("Deploy the admin with the blink fix to production?"), not it or this`;
  if (BACK_REFERENCE.test(s)) return "a title stands alone: no \"as discussed\" or \"the above\"; name the thing itself";
  return null;
}

/** The options a decision is answered with: its own, else Yes and No. */
export const optionsOf = (options: readonly string[] | null | undefined): string[] => (options && options.length ? [...options] : ["Yes", "No"]);
export const isYesNo = (options: readonly string[] | null | undefined) => !options || options.length === 0;

/** The custom options, checked: 2 to 6, each 1 to 40 characters on one line, no two alike. An error in words, or the list. */
export function checkOptions(list: readonly string[]): string[] | { error: string } {
  if (!list.length) return [];
  const out = list.map((o) => kept(o).replace(/\s+/g, " "));
  if (out.length < 2) return { error: "give two options at least (or none: Yes and No)" };
  if (out.length > LIMITS.options) return { error: `${LIMITS.options} options at most` };
  for (const o of out) {
    if (!o) return { error: "an option is empty" };
    if (o.length > LIMITS.option) return { error: `an option is ${LIMITS.option} characters at most: "${o.slice(0, 20)}…"` };
    if (/^(?:ask|later)$/i.test(o)) return { error: `"${o}" is the page's own button: name the option otherwise` };
  }
  const seen = new Set<string>();
  for (const o of out) {
    if (seen.has(o.toLowerCase())) return { error: `"${o}" twice` };
    seen.add(o.toLowerCase());
  }
  return out;
}

/** A project's slug as a decision names it, or an error. */
export const PROJECT_RE = /^[\w.-]{1,80}$/;

// ─── Dedupe ─────────────────────────────────────────────────────────────────

const STOP = new Set(
  "a an the to of for with and or on in at by from into onto now please shall should can could may might i we you it its this that these those is are be do does did go ahead ok okay yes no again still just also then so as our my your their what which would will want like let me us there here about up out over new".split(" "),
);

/** The words of a title that name something, in a fixed order: "Deploy the admin with the blink fix?" → "admin blink deploy fix". */
export function titleWords(title: string): string {
  const words = title
    .toLowerCase()
    .replace(/[#"'“”‘’`()[\]{}<>?!,;:*]/g, " ")
    .split(/\s+/)
    .map((w) => w.replace(/^[./_-]+|[./_-]+$/g, ""))
    .filter((w) => w && !STOP.has(w));
  return [...new Set(words)].sort().join(" ");
}

const normKey = (k: string) =>
  k
    .toLowerCase()
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9:._/#-]/g, "")
    .slice(0, LIMITS.key);

/**
 * What makes two asks the same decision: the action and its target. The chief's own `--key` when given (with the
 * kind); else the kind, the project and the ticket when there is one (the ticket is the target); else the kind, the
 * project and the title's words, sorted (so the same ask reworded with the same words is one).
 */
export function dedupeKey(d: { kind: DecisionKind; title: string; project?: string | null; ticket?: number | null; key?: string | null }): string {
  const project = (d.project ?? "").toLowerCase();
  if (d.key && normKey(d.key)) return `${d.kind}|key|${normKey(d.key)}`;
  if (d.ticket) return `${d.kind}|${project}|#${d.ticket}`;
  return `${d.kind}|${project}|${titleWords(d.title)}`;
}

// ─── Answers ────────────────────────────────────────────────────────────────

export type LaterChoice = "1h" | "4h" | "tomorrow";
export const LATER_CHOICES: readonly LaterChoice[] = ["1h", "4h", "tomorrow"];
export const LATER_LABEL: Record<LaterChoice, string> = { "1h": "1 h", "4h": "4 h", tomorrow: "tomorrow" };

/** When "later" ends: in an hour, in four, or tomorrow at 9:00 where the person is (`offsetMinutes`: Date's getTimezoneOffset there). */
export function laterUntil(choice: LaterChoice, now: Date, offsetMinutes = 0): Date {
  if (choice === "1h") return new Date(now.getTime() + 3_600_000);
  if (choice === "4h") return new Date(now.getTime() + 4 * 3_600_000);
  const local = new Date(now.getTime() - offsetMinutes * 60_000);
  const nine = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1, 9, 0, 0);
  return new Date(nine + offsetMinutes * 60_000);
}

/** An answer as the page sends it: one decision, one act. */
export type AnswerItem =
  | { number: number; act: "answer"; option: string; comment?: string }
  | { number: number; act: "ask"; comment: string }
  | { number: number; act: "later"; later: LaterChoice; comment?: string };

/** How the answers were given: on a card (one), typed as a batch, or "Yes to all". */
export type AnswerVia = "card" | "batch" | "all";

/** What the batch rule needs of a decision. */
export type Answerable = { number: number; kind: DecisionKind; title: string; options: readonly string[]; state: DecisionState };

/**
 * Why an item can't be applied as given, or null: the decision is open, the option is one of its own, a question has
 * words, a comment fits, and a batch ("batch", "all") doesn't answer a one-by-one kind (it may ask about it or put it off).
 */
export function itemRefusal(item: AnswerItem, d: Answerable | undefined, via: AnswerVia): string | null {
  if (!d) return `D-${item.number} isn't a decision`;
  if (!canAnswer(d.state)) return `D-${item.number} is ${d.state} already`;
  const comment = "comment" in item && item.comment ? kept(item.comment) : "";
  if (comment.length > LIMITS.comment) return `the comment on D-${item.number} is ${comment.length} characters; ${LIMITS.comment} at most`;
  if (item.act === "ask" && !comment) return `asking about D-${item.number} needs the question`;
  if (item.act === "later" && !LATER_CHOICES.includes(item.later)) return `later: 1h, 4h or tomorrow`;
  if (item.act === "answer") {
    if (!optionsOf(d.options).includes(item.option)) return `"${item.option}" isn't one of D-${item.number}'s options (${optionsOf(d.options).join(", ")})`;
    if (via !== "card" && isOneByOne(d.kind)) return `D-${item.number} is a ${KIND_LABEL[d.kind]}: answered one by one, on its card`;
  }
  return null;
}

/** The "Yes to all" set: every open decision answered Yes or No (not a choice), not put off, of a kind a batch may answer, oldest first. */
export function yesToAll<T extends Answerable & { snoozed?: boolean }>(list: readonly T[]): { take: T[]; left: T[] } {
  const open = list.filter((d) => d.state === "open" && !d.snoozed && isYesNo(d.options));
  return { take: open.filter((d) => !isOneByOne(d.kind)), left: open.filter((d) => isOneByOne(d.kind)) };
}

// ─── The typed batch ────────────────────────────────────────────────────────

export type BatchPlan = {
  /** what will be sent, in the order typed */
  items: AnswerItem[];
  /** an entry or a decision left out, and why (said in the preview) */
  left: { text: string; why: string }[];
};

// an entry starts with a decision's number (41 or D-41) and a word; commas inside a comment stay in it
const ENTRY_START = /[,;\n]\s*(?=(?:d-?)?\d{1,9}\s+[^\s,;])/i;
const ENTRY = /^(?:d-?)?(\d{1,9})\s+([\s\S]+?)\s*$/i;

/**
 * "41 yes, 42 no: wait for the nginx change, 45 later 4h, 47 ask: why now?, 48 Short" as answers. A word is yes / y,
 * no / n (on a Yes/No decision), one of its own options (its name, or the start of only one of them), "ask" (with a
 * question after ":"), "later" (1 h; "later 4h", "later tomorrow"). What follows ":" is the comment. The numbers are
 * the decisions' own (D-41), which no other answer can shift. One-by-one kinds are left out of answers and said so.
 */
export function parseBatch(text: string, decisions: readonly Answerable[], via: AnswerVia = "batch"): BatchPlan {
  const plan: BatchPlan = { items: [], left: [] };
  const byNumber = new Map(decisions.map((d) => [d.number, d]));
  const seen = new Set<number>();
  for (const raw of text.split(ENTRY_START).map((s) => s.trim().replace(/^[,;]\s*/, "")).filter(Boolean)) {
    const m = ENTRY.exec(raw);
    if (!m) {
      plan.left.push({ text: raw, why: "an answer starts with a decision's number: \"41 yes\"" });
      continue;
    }
    const number = Number(m[1]);
    const colon = m[2].indexOf(":");
    const word = (colon >= 0 ? m[2].slice(0, colon) : m[2]).trim();
    const comment = colon >= 0 ? kept(m[2].slice(colon + 1)) : "";
    const d = byNumber.get(number);
    let item: AnswerItem | null = null;
    let why: string | null = null;
    const later = /^later(?:\s+(1\s*h|4\s*h|tomorrow))?$/i.exec(word);
    if (/^ask$/i.test(word)) item = { number, act: "ask", comment };
    else if (later) item = { number, act: "later", later: (later[1]?.replace(/\s+/g, "").toLowerCase() as LaterChoice | undefined) ?? "1h", ...(comment ? { comment } : {}) };
    else if (d) {
      const option = pickOption(word, d.options);
      if (typeof option === "string") item = { number, act: "answer", option, ...(comment ? { comment } : {}) };
      else why = option.error;
    } else why = `D-${number} isn't waiting for an answer`;
    if (item && seen.has(number)) why = `D-${number} twice: the first is kept`;
    if (item && !why) why = itemRefusal(item, d, via);
    if (why || !item) {
      plan.left.push({ text: raw, why: why ?? "not understood" });
      continue;
    }
    seen.add(number);
    plan.items.push(item);
  }
  return plan;
}

/** A typed word as one of a decision's options: yes / y and no / n for Yes and No, an option's name, or the start of only one. */
export function pickOption(word: string, options: readonly string[]): string | { error: string } {
  const all = optionsOf(options);
  const w = word.trim().toLowerCase();
  if (!w) return { error: "no answer after the number" };
  const alias = w === "y" ? "yes" : w === "n" ? "no" : w;
  const exact = all.find((o) => o.toLowerCase() === alias);
  if (exact) return exact;
  const starts = alias.length >= 2 ? all.filter((o) => o.toLowerCase().startsWith(alias)) : [];
  if (starts.length === 1) return starts[0];
  return { error: `"${word}" isn't one of its options (${all.join(", ")})` };
}

/** One line of the preview: "D-41 push · Yes: squash it". */
export function describeItem(item: AnswerItem, d: Answerable | undefined): string {
  const head = `D-${item.number}${d ? ` ${KIND_LABEL[d.kind]}` : ""}`;
  const c = "comment" in item && item.comment ? `: ${item.comment}` : "";
  if (item.act === "answer") return `${head} · ${item.option}${c}`;
  if (item.act === "ask") return `${head} · ask${c}`;
  return `${head} · later, ${LATER_LABEL[item.later]}${c}`;
}

/** What the store answers when someone else's answer came first. */
export function firstAnswerWords(d: { number: number; answerOption: string | null; answeredByName: string | null; state: DecisionState }): string {
  if (d.state === "open") return `D-${d.number} is still open`;
  if (d.answerOption) return `${d.answeredByName ?? "Someone"} answered D-${d.number} first (${d.answerOption}); yours wasn't recorded`;
  return `D-${d.number} is ${d.state} now; yours wasn't recorded`;
}

// ─── What the chief is told ─────────────────────────────────────────────────

/** How the chief runs the CLI from any folder (COS_CLI for another). */
export const COS_CLI = "npm --prefix /opt/project/admin run -s cos --";

export const DELIVERY = {
  /** at most one line typed to the chief in this long; what came meanwhile goes in the next */
  everyMs: 20_000,
  /** how often the live admin looks for answers the chief wasn't told of */
  sweepMs: 10_000,
  /** a claim on typing the line, by the database's clock */
  claimMs: 60_000,
} as const;

/**
 * A person's name as it may be typed into the chief's terminal: letters, digits, spaces and . ' -, 40 at most, never a
 * quote or a control character (the names are set in Settings → Users, by the server's admins).
 */
export function lineName(name: string | null | undefined): string {
  const n = (name ?? "")
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N} .'-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40)
    .trim();
  return n || "a user";
}

export type Told = { number: number; act: "answer" | "question"; by: string };

/**
 * The one line typed into the chief's terminal for answers and questions it wasn't told of: which decisions, who, where
 * from, and the command that reads them; never an answer, an option or a comment. Several fold into one line.
 */
export function answerLine(told: readonly Told[], cli = COS_CLI): string {
  if (!told.length) throw new Error("nothing to tell");
  const answered = [...new Set(told.filter((t) => t.act === "answer").map((t) => t.number))].sort((a, b) => a - b);
  const asked = [...new Set(told.filter((t) => t.act === "question").map((t) => t.number))].filter((n) => !answered.includes(n)).sort((a, b) => a - b);
  const names = [...new Set(told.map((t) => lineName(t.by)))];
  const list = (ns: number[]) => (ns.length <= 6 ? ns.map((n) => `D-${n}`).join(", ") : `${ns.slice(0, 5).map((n) => `D-${n}`).join(", ")} and ${ns.length - 5} more`);
  const parts = [answered.length ? `${list(answered)} answered` : "", asked.length ? `${list(asked)} asked about` : ""].filter(Boolean);
  const count = answered.length + asked.length;
  const who = names.length <= 3 ? names.map((n) => `"${n}"`).join(" and ") : `${names.slice(0, 3).map((n) => `"${n}"`).join(", ")} and others`;
  const whose = names.length === 1 ? "an admin of this server" : "admins of this server";
  return `${count === 1 ? "Decision" : "Decisions"} ${parts.join(" and ")} by ${who} (${whose}, on the Chief of Staff page). Read ${count === 1 ? "it" : "them"} with: ${cli} decide answers`;
}

/** The decision queue's sections below "Waiting for an answer", each folded or not. */
export type QueueSection = "later" | "withChief" | "closed";

/**
 * Whether a queue section starts folded, before the person chose: "Closed lately" always, the others when they hold more
 * than 3. Said once per section when it first has something (the page keeps it), so a read that changes the count never
 * folds or unfolds it; the person's choice, once made, is kept in their browser.
 */
export function foldedByDefault(section: QueueSection, count: number): boolean {
  return section === "closed" || count > 3;
}

/** The folds as kept in the browser: only the sections and booleans it knows. */
export function parseFolds(text: string | null): Partial<Record<QueueSection, boolean>> {
  try {
    const v = JSON.parse(text ?? "{}") as Record<string, unknown>;
    const out: Partial<Record<QueueSection, boolean>> = {};
    for (const k of ["later", "withChief", "closed"] as const) if (typeof v?.[k] === "boolean") out[k] = v[k] as boolean;
    return out;
  } catch {
    return {};
  }
}
