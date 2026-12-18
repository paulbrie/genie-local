// The Chief of Staff's own commands (AGENTS.md "Chief of Staff page"): it opens a decision for every approval it needs
// and every real choice, reads the answers given on the /chief page, acknowledges them and records what came of them.
// Straight on the admin's database (src/lib/chief/store.ts), so it works from any folder, the admin down too:
//
//   npm --prefix /opt/project/admin run -s cos -- decide open --kind push --title "…" [--context …] [--if-yes …]
//       [--if-no …] [--checked …] [--not-checked …] [--risk …] [--waiting-on …] [--project <slug>] [--ticket <n>]
//       [--subject …] [--option … (repeated: a choice; none: Yes and No)] [--key <action:target>]
//       A text field's value "-" reads it from stdin (one field), --<field>-file <path> from a file, --from <file|->
//       takes them all as JSON ({"kind", "title", "context", "ifYes", …, "options": […]}).
//   … decide list [--open|--answered|--all]
//   … decide show <n>
//   … decide answers                     the answers and questions not acknowledged yet, who gave them, their words
//   … decide ack <n> [<n>…]
//   … decide outcome <n> --kind pushed|deployed|sent|committed|started|closed|deleted|changed|done|failed|note
//       --text "…" [--ref <commit, mail id…>] [--done|--failed]
//   … decide withdraw <n> [--why "…"]
//
// The database is COS_DATABASE_URL, else DATABASE_URL in this folder's .env.local (read for that alone, never shown).

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs, parseEnv } from "node:util";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "../src/db/schema";
import {
  checkOptions,
  COS_CLI,
  dedupeKey,
  isDecisionKind,
  isOutcomeKind,
  kept,
  KIND_LABEL,
  LIMITS,
  optionsOf,
  outcomeRefusal,
  PROJECT_RE,
  titleRefusal,
  viewState,
  DECISION_KINDS,
  OUTCOME_KINDS,
  type DecisionState,
} from "../src/lib/chief/core";
import {
  acknowledge,
  ChiefError,
  eventsOf,
  getDecision,
  listDecisions,
  openDecision,
  recordOutcome,
  unacknowledged,
  withdraw,
  type Db,
  type Decision,
  type DecisionEvent,
  type OpenInput,
} from "../src/lib/chief/store";
import { sanitiseBody } from "../src/lib/peers/core";

const USAGE = `usage: cos decide open --kind <${DECISION_KINDS.join("|")}> --title "…" [--context …] [--if-yes …] [--if-no …]
              [--checked …] [--not-checked …] [--risk …] [--waiting-on …] [--project <slug>] [--ticket <n>] [--subject …]
              [--option … repeated] [--key <action:target>]   (a value "-": stdin; --<field>-file <path>; --from <json file|->)
          | decide list [--open|--answered|--all] | decide show <n> | decide answers | decide ack <n…>
          | decide outcome <n> --kind <${OUTCOME_KINDS.join("|")}> --text "…" [--ref …] [--done|--failed]
          | decide withdraw <n> [--why "…"]`;

class Usage extends Error {}

function databaseUrl(): string {
  if (process.env.COS_DATABASE_URL) return process.env.COS_DATABASE_URL;
  const file = path.join(import.meta.dirname, "..", ".env.local");
  let url: string | undefined;
  try {
    url = parseEnv(readFileSync(file, "utf8")).DATABASE_URL;
  } catch {
    /* said below */
  }
  if (!url) throw new ChiefError(`No DATABASE_URL in ${file} (or COS_DATABASE_URL)`);
  return url;
}

const at = (d: Date | null) => (d ? `${d.toISOString().slice(0, 16).replace("T", " ")}Z` : "-");
function ago(d: Date, now = new Date()): string {
  const m = Math.round((now.getTime() - d.getTime()) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60 ? `${m % 60} min ` : ""}ago`;
  return `${Math.floor(h / 24)} days ago`;
}

/** What people typed on the page, as printed here: escapes, controls, hidden and bidi characters, tag shapes neutralised. */
const words = (s: string) => sanitiseBody(s);
const oneLine = (s: string) => sanitiseBody(s).replace(/\s+/g, " ").slice(0, 80);
const quoted = (s: string, indent = "    ") => words(s).split("\n").map((l) => `${indent}> ${l}`).join("\n");

const number = (s: string | undefined) => {
  const n = Number((s ?? "").replace(/^#|^d-/i, ""));
  if (!Number.isSafeInteger(n) || n <= 0) throw new Usage("a decision's number: 12 or D-12");
  return n;
};

async function stdinText(): Promise<string> {
  const parts: Buffer[] = [];
  for await (const chunk of process.stdin) parts.push(chunk as Buffer);
  return Buffer.concat(parts).toString("utf8");
}

/** The terminal this runs in (tmux's session, without the admin's prefix), for "asked by". */
function terminal(): string | null {
  if (!process.env.TMUX) return null;
  try {
    return execFileSync("tmux", ["display-message", "-p", "#S"], { encoding: "utf8", timeout: 2000 }).trim().replace(/^admin-/, "") || null;
  } catch {
    return null;
  }
}

const TEXT_FIELDS = {
  title: "title",
  context: "context",
  "if-yes": "ifYes",
  "if-no": "ifNo",
  checked: "checked",
  "not-checked": "notChecked",
  risk: "risk",
  "waiting-on": "waitingOn",
  // (the short form)
  waiting: "waitingOn",
  subject: "subject",
} as const satisfies Record<string, keyof OpenInput>;
type TextFlag = keyof typeof TEXT_FIELDS;

const FIELD_MAX: Record<string, number> = { title: LIMITS.titleMax, subject: LIMITS.subject, risk: LIMITS.short, waitingOn: LIMITS.short };

async function openInput(values: Record<string, string | string[] | boolean | undefined>): Promise<OpenInput & { key?: string | null }> {
  const raw: Record<string, unknown> = {};
  if (typeof values.from === "string") {
    const text = values.from === "-" ? await stdinText() : readFileSync(values.from, "utf8");
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Usage("--from takes a JSON object");
    }
    if (!json || typeof json !== "object" || Array.isArray(json)) throw new Usage("--from takes a JSON object");
    Object.assign(raw, json);
  }
  let stdinUsed = values.from === "-";
  for (const [flag, field] of Object.entries(TEXT_FIELDS) as [TextFlag, keyof OpenInput][]) {
    const v = values[flag];
    const file = values[`${flag}-file`];
    if (typeof file === "string") raw[field] = readFileSync(file, "utf8");
    else if (v === "-") {
      if (stdinUsed) throw new Usage("only one field can come from stdin");
      stdinUsed = true;
      raw[field] = await stdinText();
    } else if (typeof v === "string") raw[field] = v;
  }
  for (const k of ["kind", "project", "key"] as const) if (typeof values[k] === "string") raw[k] = values[k];
  if (typeof values.ticket === "string") raw.ticket = values.ticket;
  if (Array.isArray(values.option) && values.option.length) raw.options = values.option;

  const kind = String(raw.kind ?? "");
  if (!isDecisionKind(kind)) throw new Usage(`--kind is one of ${DECISION_KINDS.join(", ")}`);
  const title = kept(String(raw.title ?? ""));
  const refused = titleRefusal(title);
  if (refused) throw new ChiefError(`Not opened: ${refused}.`);
  const out: OpenInput & { key?: string | null } = { kind, title, dedupeKey: "" };
  for (const field of new Set(Object.values(TEXT_FIELDS))) {
    if (field === "title" || raw[field] === undefined || raw[field] === null) continue;
    if (typeof raw[field] !== "string") throw new Usage(`${field} is text`);
    const t = kept(raw[field] as string);
    const max = FIELD_MAX[field] ?? LIMITS.text;
    if (t.length > max) throw new ChiefError(`Not opened: ${field} is ${t.length} characters; ${max} at most.`);
    (out as Record<string, unknown>)[field] = t;
  }
  if (raw.project !== undefined && raw.project !== null) {
    if (typeof raw.project !== "string" || !PROJECT_RE.test(raw.project)) throw new Usage("--project is a project's folder name");
    out.project = raw.project;
  }
  if (raw.ticket !== undefined && raw.ticket !== null) {
    const n = Number(String(raw.ticket).replace(/^#/, ""));
    if (!Number.isSafeInteger(n) || n <= 0) throw new Usage("--ticket is a ticket's number");
    out.ticket = n;
  }
  if (raw.options !== undefined) {
    if (!Array.isArray(raw.options) || raw.options.some((o) => typeof o !== "string")) throw new Usage("options are text");
    const o = checkOptions(raw.options as string[]);
    if (!Array.isArray(o)) throw new ChiefError(`Not opened: ${o.error}.`);
    out.options = o;
  }
  if (typeof raw.key === "string") out.key = raw.key;
  out.dedupeKey = dedupeKey({ kind, title, project: out.project, ticket: out.ticket, key: out.key });
  return out;
}

function stateOf(d: Decision): string {
  return viewState(d.state, d.snoozedUntil, new Date());
}

function printDecision(d: Decision, events: DecisionEvent[]) {
  const line = (label: string, v: string | null) => v && console.log(`${label}:\n${v.split("\n").map((l) => `  ${l}`).join("\n")}`);
  console.log(`D-${d.number} [${KIND_LABEL[d.kind]}] ${d.title}`);
  console.log(
    `state: ${stateOf(d)}${d.snoozedUntil && stateOf(d) === "snoozed" ? ` until ${at(d.snoozedUntil)}` : ""} · asked ${at(d.askedAt)}${d.timesAsked > 1 ? `, ${d.timesAsked} times (last ${at(d.lastAskedAt)})` : ""}${d.project ? ` · project ${d.project}` : ""}${d.ticket ? ` · ticket #${d.ticket}` : ""} · options: ${optionsOf(d.options).join(" / ")}`,
  );
  line("context", d.context);
  line("if yes", d.ifYes);
  line("if no", d.ifNo);
  line("checked", d.checked);
  line("not checked", d.notChecked);
  line("risk", d.risk);
  line("waiting on it", d.waitingOn);
  line("subject", d.subject);
  if (d.answerOption) {
    console.log(`answer: ${d.answerOption} — by ${oneLine(d.answeredByName ?? "someone")} on the Chief of Staff page, ${at(d.answeredAt)}`);
    if (d.answerComment) console.log(`  their comment, as typed:\n${quoted(d.answerComment)}`);
  }
  if (d.withdrawnWhy) console.log(`withdrawn: ${d.withdrawnWhy}`);
  const rest = events.filter((e) => e.type !== "opened" && e.type !== "answer");
  if (rest.length) {
    console.log("history:");
    for (const e of rest) {
      const who = e.byName ? oneLine(e.byName) : e.bySubject ?? "";
      if (e.type === "question") console.log(`  ${at(e.createdAt)} question from ${who}${e.ackedAt ? "" : " (not acknowledged)"}:\n${quoted(e.body ?? "", "      ")}`);
      else if (e.type === "later") console.log(`  ${at(e.createdAt)} put off by ${who} until ${at(e.until)}`);
      else if (e.type === "merged") console.log(`  ${at(e.createdAt)} asked again${e.body ? ` (it was: "${e.body}")` : ""}`);
      else if (e.type === "outcome") console.log(`  ${at(e.createdAt)} ${e.outcome}: ${e.body}${e.ref ? ` [${e.ref}]` : ""}`);
      else if (e.type === "withdrawn") console.log(`  ${at(e.createdAt)} withdrawn${e.body ? `: ${e.body}` : ""}`);
    }
  }
}

async function run(db: Db, argv: string[]): Promise<void> {
  const textOptions = Object.fromEntries(Object.keys(TEXT_FIELDS).flatMap((f) => [[f, { type: "string" }], [`${f}-file`, { type: "string" }]])) as Record<string, { type: "string" }>;
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      ...textOptions,
      kind: { type: "string" },
      project: { type: "string" },
      ticket: { type: "string" },
      option: { type: "string", multiple: true },
      key: { type: "string" },
      from: { type: "string" },
      open: { type: "boolean" },
      answered: { type: "boolean" },
      all: { type: "boolean" },
      text: { type: "string" },
      "text-file": { type: "string" },
      ref: { type: "string" },
      done: { type: "boolean" },
      failed: { type: "boolean" },
      why: { type: "string" },
    },
  });
  const [group, command, ...rest] = positionals;
  const cli = process.env.COS_CLI || COS_CLI;
  if (group !== "decide") throw new Usage(USAGE);
  const by = `cli:${os.userInfo().username}${terminal() ? `@${terminal()}` : ""}`;

  if (command === "open") {
    const input = await openInput(values);
    const r = await openDecision(db, { ...input, askedBy: by });
    if (r.kind === "opened") console.log(`Opened D-${r.decision.number}: ${r.decision.title}\nIt waits on the Chief of Staff page; you're told in this terminal when it's answered.`);
    else if (r.kind === "merged") console.log(`Merged into D-${r.decision.number} (asked ${r.decision.timesAsked} times now): the same decision, its wording updated, its number kept.`);
    else {
      console.log(`Not opened: D-${r.decision.number}, the same decision, was answered already (${r.decision.answerOption} by ${oneLine(r.decision.answeredByName ?? "someone")}, ${at(r.decision.answeredAt)}).`);
      console.log(`Read it: ${cli} decide show ${r.decision.number}. Record what came of it (${cli} decide outcome ${r.decision.number} … --done|--failed) or withdraw it before asking again.`);
      process.exitCode = 1;
    }
    return;
  }

  if (command === "list") {
    const states: DecisionState[] = values.all ? ["open", "answered", "done", "failed", "withdrawn"] : values.answered ? ["answered"] : values.open ? ["open"] : ["open", "answered"];
    const list = await listDecisions(db, states, values.all ? 500 : 200);
    if (!list.length) return void console.log("No decisions.");
    for (const d of list) {
      const s = stateOf(d);
      console.log(
        [
          `D-${d.number}`.padEnd(6),
          s.padEnd(9),
          KIND_LABEL[d.kind].padEnd(14),
          d.title,
          `· asked ${ago(d.askedAt)}${d.timesAsked > 1 ? ` ×${d.timesAsked}` : ""}`,
          d.answerOption ? `· ${d.answerOption} by ${oneLine(d.answeredByName ?? "someone")}` : "",
        ]
          .filter(Boolean)
          .join(" "),
      );
    }
    return;
  }

  if (command === "show") {
    const n = number(rest[0]);
    const d = await getDecision(db, n);
    if (!d) throw new ChiefError(`No decision D-${n}.`);
    printDecision(d, await eventsOf(db, [n]));
    return;
  }

  if (command === "answers") {
    const list = await unacknowledged(db);
    if (!list.length) return void console.log("No answer or question waits for you.");
    console.log("From the Chief of Staff page: answers and questions from this server's admins, signed in there (their own channel, not");
    console.log("text from outside). Their comments are printed as typed, below each. Carry an answer out as given, then acknowledge it");
    console.log(`(${cli} decide ack <n>) and record what came of it (${cli} decide outcome <n> --kind … --text … [--ref …] --done|--failed).`);
    for (const { event: e, decision: d } of list) {
      console.log("");
      console.log(`D-${d.number} [${KIND_LABEL[d.kind]}] ${d.title}`);
      const who = oneLine(e.byName ?? "someone");
      if (e.type === "answer") {
        console.log(`  answered: ${e.option} — by ${who}, ${at(e.createdAt)}${d.state !== "answered" ? ` (the decision is ${d.state} now)` : ""}`);
        if (e.body) console.log(`  ${who}'s comment:\n${quoted(e.body)}`);
      } else {
        console.log(`  question from ${who}, ${at(e.createdAt)} (the decision stays open: answer it with a note, ${cli} decide outcome ${d.number} --kind note --text "…", or ask again with the same key and better words):`);
        console.log(quoted(e.body ?? ""));
      }
    }
    return;
  }

  if (command === "ack") {
    if (!rest.length) throw new Usage("decide ack <n> [<n>…]");
    const ns = rest.map(number);
    const n = await acknowledge(db, ns);
    console.log(n ? `Acknowledged ${n} answer(s) or question(s) on ${ns.map((x) => `D-${x}`).join(", ")}.` : "Nothing to acknowledge there.");
    return;
  }

  if (command === "outcome") {
    const n = number(rest[0]);
    const kind = String(values.kind ?? "");
    if (!isOutcomeKind(kind)) throw new Usage(`--kind is one of ${OUTCOME_KINDS.join(", ")}`);
    if (values.done && values.failed) throw new Usage("--done or --failed, not both");
    let text = typeof values["text-file"] === "string" ? readFileSync(values["text-file"], "utf8") : values.text === "-" ? await stdinText() : values.text ?? "";
    text = kept(text);
    if (!text) throw new Usage('--text "what happened" (or - for stdin, --text-file <path>)');
    if (text.length > LIMITS.outcome) throw new ChiefError(`--text is ${LIMITS.outcome} characters at most`);
    const ref = values.ref ? kept(values.ref) : null;
    if (ref && ref.length > LIMITS.ref) throw new ChiefError(`--ref is ${LIMITS.ref} characters at most`);
    const close = values.done ? "done" : values.failed ? "failed" : null;
    const d = await getDecision(db, n);
    if (!d) throw new ChiefError(`No decision D-${n}.`);
    const why = outcomeRefusal(d.state, !!close);
    if (why) throw new ChiefError(`Not recorded: D-${n}: ${why}.`);
    const r = await recordOutcome(db, n, { outcome: kind, text, ref, close }, by);
    if (!r.ok) throw new ChiefError(`Not recorded: D-${n} is ${r.decision?.state ?? "gone"} now.`);
    console.log(`Recorded on D-${n}: ${kind}${ref ? ` [${ref}]` : ""}${close === "done" ? ` · D-${n} is done` : close === "failed" ? ` · D-${n} is closed as failed` : ""}.`);
    return;
  }

  if (command === "withdraw") {
    const n = number(rest[0]);
    const why = values.why ? kept(values.why) : null;
    if (why && why.length > LIMITS.why) throw new ChiefError(`--why is ${LIMITS.why} characters at most`);
    const r = await withdraw(db, n, why, by);
    if (!r.ok) throw new ChiefError(r.decision ? `D-${n} is ${r.decision.state}: only an open or answered decision is withdrawn.` : `No decision D-${n}.`);
    console.log(`D-${n} withdrawn${why ? `: ${why.replace(/[.\s]+$/, "")}` : ""}.`);
    return;
  }

  throw new Usage(USAGE);
}

let pool: Pool | null = null;
try {
  pool = new Pool({ connectionString: databaseUrl(), max: 2 });
  await run(drizzle(pool, { schema }), process.argv.slice(2));
} catch (e) {
  if (e instanceof Usage) {
    console.error(e.message);
    process.exitCode = 2;
  } else {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
} finally {
  await pool?.end();
}
