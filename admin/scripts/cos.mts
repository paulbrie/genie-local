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
//   (decide open --thread <T-n>: the decision belongs to that thread)
//
// The page's chat and threads (AGENTS.md "Chief of Staff page, step 2"): what people write there reaches you as one
// fixed line in this terminal; read it here, each message with its author's standing (ADMIN: the owner's own channel;
// MEMBER: a request that approves nothing), and answer here:
//
//   … chat unread [--peek]                  people's messages you haven't read (marked read, unless --peek)
//   … chat read <M-n…> | --thread <T-n> | main [--last <n>]   (main, or general: General, the main chat)
//   … chat post [--thread <T-n>] [--re <M-n…>] [--attach <path> …] "…"   (or --text "…", - for stdin, --text-file <path>)
//     (without --thread: in General, as the page names the main chat since the owner's D-73)
//     --attach (repeated, 10 at most): a file on this server, COPIED now into the attachments' store
//     (CHIEF_ATTACHMENTS_DIR, else ~/.local/share/spiridush/chief-attachments); its type checked from its bytes: a
//     picture or a video (PNG, JPEG, GIF, WebP, AVIF; MP4, WebM, MOV) is shown in the message on the page, anything
//     else (a PDF, an archive, an SVG, HTML…) is a file offered there as a download only; the text may then be empty
//   … thread open --title "…" [--project <slug>] [--ticket <n>] [--summary "…"] [--from <M-n>]   prints T-n
//   … thread post <T-n> [--attach <path> …] "…" | thread summary <T-n> "…" | thread state <T-n> working|waiting|needs_you|done
//   … thread close <T-n> [--why "…"] | thread list [--all] | thread show <T-n>
//   … thread project <T-n> <slug|none>      (set or clear a thread's project afterwards)
//   … thread doing <T-n>                    what the page says the thread is doing now (Muse's line, or the latest
//                                           staff line), where it came from, Muse's last call and today's calls
//   … thread staff <T-n> --name "…" --state running|waiting|finished|failed [--note "…"] [--agent <sub-agent id>]
//       [--model <name>]
//     (the agents the chief delegates to are "staff" on the page; `thread worker` is the same command, kept)
//     --agent: always, for a sub-agent you started (the id its Agent tool gave): the page's team shows it once, with
//     its model, its live line and this thread. --model ("Opus", "Sonnet", "Codex (GPT-5.5)"): what it runs on, for
//     staff that is no sub-agent of yours (a Codex run, a job on a server); "" or none clears it, left out it is kept.
//
// The database is COS_DATABASE_URL, else DATABASE_URL in this folder's .env.local (read for that alone, never shown).

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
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
  ChiefNotReady,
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
import { ATTACH_LIMITS, attachmentsLine, formatBytes, recordType } from "../src/lib/chief/attach-core";
import { AttachRefusal, attachRootOf, copyIn, ensureStore, removeFiles, storedPath, type StoredFile } from "../src/lib/chief/attach-disk";
import { attachmentsOfMessages, evictable, filesReady, FilesNotReady, keptBytes, liveIds, markRemoved, orphans } from "../src/lib/chief/attach-store";
import { makeRoom } from "../src/lib/chief/attach-sweep";
import {
  CHAT_LIMITS,
  GENERAL,
  isThreadState,
  isWorkerState,
  keptText,
  messageRef,
  parseRef,
  staffModelOf,
  staffModelRefusal,
  THREAD_LABEL,
  THREAD_STATES,
  threadRef,
  threadTitleRefusal,
  threadView,
  WORKER_STATES,
  elapsed,
} from "../src/lib/chief/chat-core";
import { mentionedPaths, resolveMention } from "../src/lib/mentions/core.mjs";
import { chiefPostRefusal, neutralLine, printMessages, type PrintedMessage } from "../src/lib/chief/chat-print";
import { museMaySee, pickDoing, whyNotMuse } from "../src/lib/chief/doing-core";
import { dailyCap, doingOn, readMuseAccess } from "../src/lib/chief/doing-muse";
import { callsToday, doingRows, DoingNotReady, type StoredDoing } from "../src/lib/chief/doing-store";
import {
  attachDecision,
  closeThread,
  decisionsOfThread,
  getThread,
  listThreads,
  markRead,
  openThread,
  postChiefMessage,
  readByIds,
  readStream,
  reportWorker,
  setSummary,
  setThreadProject,
  setThreadState,
  unreadForChief,
  workersOf,
  type ReadMessage,
} from "../src/lib/chief/chat-store";

const USAGE = `usage: cos decide open --kind <${DECISION_KINDS.join("|")}> --title "…" [--context …] [--if-yes …] [--if-no …]
              [--checked …] [--not-checked …] [--risk …] [--waiting-on …] [--project <slug>] [--ticket <n>] [--subject …]
              [--option … repeated] [--key <action:target>]   (a value "-": stdin; --<field>-file <path>; --from <json file|->)
          | decide list [--open|--answered|--all] | decide show <n> | decide answers | decide ack <n…>
          | decide outcome <n> --kind <${OUTCOME_KINDS.join("|")}> --text "…" [--ref …] [--done|--failed]
          | decide withdraw <n> [--why "…"]          (decide open --thread <T-n>: in that thread)
          | chat unread [--peek] | chat read <M-n…> | chat read --thread <T-n> | chat read main [--last <n>]
          | chat post [--thread <T-n>] [--re <M-n…>] [--attach <path> …] "…"   (or --text "…", - for stdin, --text-file <path>)
              (main, or no --thread: ${GENERAL.cli}, "General" on the page)
          | thread open --title "…" [--project <slug>] [--ticket <n>] [--summary "…"] [--from <M-n>]
          | thread post <T-n> [--attach <path> …] "…" | thread summary <T-n> "…" | thread state <T-n> <${THREAD_STATES.join("|")}>
          | thread close <T-n> [--why "…"] | thread list [--all] | thread show <T-n>
          | thread project <T-n> <slug|none> | thread doing <T-n>
          | thread staff <T-n> --name "…" --state <${WORKER_STATES.join("|")}> [--note "…"] [--agent <its id>] [--model <name>]
              (--agent: Claude agent id, muse-<job-id> or codex-<session-uuid> for usage tracking; --model: the worker model)`;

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
      thread: { type: "string" },
      re: { type: "string", multiple: true },
      peek: { type: "boolean" },
      last: { type: "string" },
      summary: { type: "string" },
      name: { type: "string" },
      state: { type: "string" },
      note: { type: "string" },
      agent: { type: "string" },
      model: { type: "string" },
      attach: { type: "string", multiple: true },
    },
  });
  const [group, command, ...rest] = positionals;
  const cli = process.env.COS_CLI || COS_CLI;
  if (group === "chat") return chat(db, command, rest, values, cli);
  if (group === "thread") return thread(db, command, rest, values, cli);
  if (group !== "decide") throw new Usage(USAGE);
  const by = `cli:${os.userInfo().username}${terminal() ? `@${terminal()}` : ""}`;

  if (command === "open") {
    const input = await openInput(values);
    const threadId = typeof values.thread === "string" ? parseRef(values.thread, "T") : null;
    if (typeof values.thread === "string" && !threadId) throw new Usage("--thread is a thread's number: T-4");
    if (threadId && !(await getThread(db, threadId))) throw new ChiefError(`Not opened: there's no thread T-${threadId}.`);
    const r = await openDecision(db, { ...input, askedBy: by });
    const inThread = threadId && r.kind !== "answered" ? (await attachDecision(db, r.decision.number, threadId, r.decision.title), ` in thread T-${threadId}`) : "";
    if (r.kind === "opened") console.log(`Opened D-${r.decision.number}${inThread}: ${r.decision.title}\nIt waits on the Chief of Staff page; you're told in this terminal when it's answered.`);
    else if (r.kind === "merged") console.log(`Merged into D-${r.decision.number}${inThread} (asked ${r.decision.timesAsked} times now): the same decision, its wording updated, its number kept.`);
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

// ─── The page's chat and threads ────────────────────────────────────────────

type Values = Record<string, string | string[] | boolean | undefined>;

/** The text of a post: --text-file, --text (- for stdin), or what follows the command (- for stdin). */
async function textOf(values: Values, rest: string[], what: string): Promise<string> {
  if (typeof values["text-file"] === "string") return readFileSync(values["text-file"], "utf8");
  if (values.text === "-" || (values.text === undefined && rest.length === 1 && rest[0] === "-")) return stdinText();
  if (typeof values.text === "string") return values.text;
  if (rest.length) return rest.join(" ");
  throw new Usage(`${what}: "…", --text "…", - for stdin, or --text-file <path>`);
}

const tRef = (s: string | undefined, what = "a thread's number: T-4") => {
  const n = parseRef(s, "T");
  if (!n) throw new Usage(what);
  return n;
};

const printed = (m: ReadMessage, files: PrintedMessage["attachments"] = [], mentions: PrintedMessage["mentions"] = []): PrintedMessage => ({
  id: m.id,
  threadId: m.threadId,
  threadTitle: m.threadTitle,
  author: m.author,
  kind: m.kind,
  body: m.body,
  byName: m.byName,
  standing: m.standing,
  standingNote: m.standingNote,
  createdAt: m.createdAt,
  via: m.via ?? null,
  ref: m.ref,
  refThreadId: m.refThreadId,
  attachments: files,
  mentions,
});

/** The listed messages' attachments, with where the store keeps each (none on a database before migration 0048). */
async function attachmentsFor(db: Db, ids: number[]): Promise<Map<number, NonNullable<PrintedMessage["attachments"]>>> {
  const root = attachRootOf();
  const out = new Map<number, NonNullable<PrintedMessage["attachments"]>>();
  try {
    for (const [id, list] of await attachmentsOfMessages(db, ids)) {
      out.set(
        id,
        list.map((a) => {
          // (what it is from its record, holding together; a file's stored copy is its .bin)
          const type = recordType(a);
          return {
            label: a.label,
            mime: type?.mime ?? a.mime ?? "image/png",
            size: a.size,
            width: a.width,
            height: a.height,
            durationMs: a.durationMs,
            path: a.state === "ready" && type ? storedPath(root, a.publicId, type.ext) : null,
            removedWhy: a.removedWhy,
          };
        }),
      );
    }
  } catch (e) {
    // (a database before migration 0048: no attachments to list)
    if (!(e instanceof ChiefNotReady)) throw e;
  }
  return out;
}

/** The files people's messages mention with @ (T-983), where each is on this server (inside the thread's project, else under its folder name; never a secret), by message id. */
async function mentionsFor(db: Db, list: ReadMessage[]): Promise<Map<number, NonNullable<PrintedMessage["mentions"]>>> {
  const out = new Map<number, NonNullable<PrintedMessage["mentions"]>>();
  const projects = new Map<number, string | null>();
  for (const m of list) {
    if (m.author !== "user") continue;
    const paths = mentionedPaths(m.body);
    if (!paths.length) continue;
    if (m.threadId !== null && !projects.has(m.threadId)) projects.set(m.threadId, (await getThread(db, m.threadId))?.project ?? null);
    const project = m.threadId === null ? null : (projects.get(m.threadId) ?? null);
    out.set(
      m.id,
      await Promise.all(paths.map(async (path) => {
        const r = await resolveMention(path, { project });
        return { path, abs: r?.abs ?? null, kind: r?.kind };
      })),
    );
  }
  return out;
}

/** Print messages and mark people's among them read (unless peeking). */
async function show(db: Db, list: ReadMessage[], cli: string, peek: boolean, none?: string) {
  const files = await attachmentsFor(db, list.map((m) => m.id));
  const mentions = await mentionsFor(db, list);
  console.log(printMessages(list.map((m) => printed(m, files.get(m.id) ?? [], mentions.get(m.id) ?? [])), cli, none));
  const people = list.filter((m) => m.author === "user" && !m.readAt).map((m) => m.id);
  if (!peek && people.length) await markRead(db, people);
}

async function post(db: Db, threadId: number | null, values: Values, rest: string[]) {
  // (one argument: `--re M-1 M-2 "…"` would post "M-2 …" as the text)
  if (rest.length > 1)
    throw new Usage(`chat post takes its text as one argument, in quotes${/^M-\d+$/i.test(rest[0]) ? `; --re takes one value each: --re M-1,M-2 or --re M-1 --re M-2` : ""}`);
  const paths = Array.isArray(values.attach) ? values.attach : [];
  if (paths.length > ATTACH_LIMITS.perMessage) throw new Usage(`--attach: ${ATTACH_LIMITS.perMessage} files a message at most`);
  const text = keptText(paths.length && !rest.length && values.text === undefined && values["text-file"] === undefined ? "" : await textOf(values, rest, "chat post"));
  const refused = chiefPostRefusal(text, paths.length);
  if (refused) throw new ChiefError(`Not posted: ${refused}.`);
  const re = (Array.isArray(values.re) ? values.re : [])
    .flatMap((x) => x.split(/[\s,]+/))
    .filter(Boolean)
    .map((x) => {
      const n = parseRef(x, "M");
      if (!n) throw new Usage("--re names messages: M-12 (repeated, or M-12,M-14)");
      return n;
    });
  const files = await copyAll(db, paths);
  let r: Awaited<ReturnType<typeof postChiefMessage>>;
  try {
    r = await postChiefMessage(db, { threadId, body: text, re, attachments: files });
  } catch (e) {
    for (const f of files) await removeFiles(attachRootOf(), f.id);
    throw e;
  }
  console.log(
    `Posted ${messageRef(r.message.id)} in ${threadId === null ? GENERAL.cli : threadRef(threadId)}${files.length ? ` with ${attachmentsLine(files).slice(1)}` : ""}${r.answered.length ? `; it answers ${r.answered.map(messageRef).join(", ")}` : ""}.`,
  );
  for (const f of files) {
    const what = f.kind === "file" ? `a file, offered on the page as a download only${f.note ? ` (${f.note})` : ""}` : f.mime;
    console.log(`  attached "${f.label}": ${what}, ${formatBytes(f.size)}${f.width && f.height ? `, ${f.width}×${f.height}` : ""} (a copy, kept as ${f.path})`);
  }
}

/**
 * The files of --attach copied into the attachments' store, all or none: room made first (only attachments of
 * messages older than 90 days ever go), each checked from its copy's bytes; one refused and the others are removed.
 */
async function copyAll(db: Db, paths: string[]): Promise<StoredFile[]> {
  if (!paths.length) return [];
  const root = attachRootOf();
  await ensureStore(root, [process.env.ADMIN_REPO || "/opt/project", process.env.PROJECTS_ROOT || "/opt/project/projects", path.join(import.meta.dirname, "..")]);
  let total = 0;
  for (const p of paths) total += await statSize(p);
  const room = await makeRoom(
    { keptBytes: () => keptBytes(db), evictable: () => evictable(db), markRemoved: (ids, why) => markRemoved(db, ids, why), orphans: () => orphans(db), liveIds: (ids) => liveIds(db, ids) },
    root,
    total,
  );
  if (!room.ok) throw new ChiefError(`Not posted: ${room.why}.`);
  const files: StoredFile[] = [];
  try {
    for (const p of paths) files.push(await copyIn(root, p));
    // (a database before migration 0049 takes pictures and videos only)
    const file = files.findIndex((f) => f.kind === "file");
    if (file >= 0 && !(await filesReady(db))) throw new ChiefError(`Not posted: ${paths[file]}: ${new FilesNotReady().message}`);
  } catch (e) {
    for (const f of files) await removeFiles(root, f.id);
    if (e instanceof AttachRefusal) throw new ChiefError(`Not posted: ${paths[files.length]}: ${e.message}.`);
    throw e;
  }
  return files;
}

async function statSize(p: string): Promise<number> {
  try {
    return (await stat(p)).size;
  } catch {
    throw new ChiefError(`Not posted: no file ${p}.`);
  }
}

async function chat(db: Db, command: string | undefined, rest: string[], values: Values, cli: string): Promise<void> {
  if (command === "unread") return show(db, await unreadForChief(db), cli, !!values.peek);
  if (command === "read") {
    const last = values.last ? Number(values.last) : 30;
    if (!Number.isSafeInteger(last) || last <= 0 || last > 200) throw new Usage("--last: 1 to 200");
    if (typeof values.thread === "string") return show(db, await readStream(db, tRef(values.thread), last), cli, !!values.peek, "Nothing in that thread yet.");
    if (rest[0] === "main" || rest[0]?.toLowerCase() === "general") return show(db, await readStream(db, null, last), cli, !!values.peek, `Nothing in ${GENERAL.cli} yet.`);
    if (!rest.length) throw new Usage("chat read <M-n…> | chat read --thread <T-n> | chat read main");
    const wanted = rest.map((x) => {
      const n = parseRef(x, "M");
      if (!n) throw new Usage("chat read takes messages' numbers: M-12");
      return n;
    });
    return show(db, await readByIds(db, wanted), cli, !!values.peek, "No such message.");
  }
  if (command === "post") {
    const threadId = typeof values.thread === "string" ? tRef(values.thread) : null;
    return post(db, threadId, values, rest);
  }
  throw new Usage(USAGE);
}

async function thread(db: Db, command: string | undefined, rest: string[], values: Values, cli: string): Promise<void> {
  if (command === "open") {
    const title = keptText(String(values.title ?? ""));
    const refused = threadTitleRefusal(title);
    if (refused) throw new ChiefError(`Not opened: ${refused}.`);
    const project = typeof values.project === "string" ? values.project : null;
    if (project && !PROJECT_RE.test(project)) throw new Usage("--project is a project's folder name");
    const ticket = typeof values.ticket === "string" ? Number(values.ticket.replace(/^#/, "")) : null;
    if (ticket !== null && (!Number.isSafeInteger(ticket) || ticket <= 0)) throw new Usage("--ticket is a ticket's number");
    const summary = typeof values.summary === "string" ? keptText(values.summary === "-" ? await stdinText() : values.summary) : null;
    if (summary && summary.length > CHAT_LIMITS.summary) throw new ChiefError(`--summary is ${CHAT_LIMITS.summary} characters at most`);
    const fromMessageId = typeof values.from === "string" ? parseRef(values.from, "M") : null;
    if (typeof values.from === "string" && !fromMessageId) throw new Usage(`--from names a message of ${GENERAL.cli}: M-12`);
    const r = await openThread(db, { title, origin: "chief", project, ticket, summary, fromMessageId });
    console.log(`Opened ${threadRef(r.thread.id)}: ${r.thread.title}`);
    if (fromMessageId) console.log(`A card in ${GENERAL.cli} points to it, answering ${messageRef(fromMessageId)}.`);
    console.log(`Keep "where it stands" current (${cli} thread summary ${threadRef(r.thread.id)} "…"), report its staff (thread staff), ask with decide open --thread ${threadRef(r.thread.id)}.`);
    return;
  }
  if (command === "post") return post(db, tRef(rest[0]), values, rest.slice(1));
  if (command === "summary") {
    const id = tRef(rest[0]);
    const text = keptText(await textOf(values, rest.slice(1), "thread summary <T-n>"));
    if (text.length > CHAT_LIMITS.summary) throw new ChiefError(`"Where it stands" is ${CHAT_LIMITS.summary} characters at most`);
    const refused = text ? chiefPostRefusal(text) : null;
    if (refused) throw new ChiefError(`Not set: ${refused}.`);
    await setSummary(db, id, text);
    console.log(`${threadRef(id)}: where it stands, replaced.`);
    return;
  }
  if (command === "state") {
    const id = tRef(rest[0]);
    const state = rest[1] ?? (typeof values.state === "string" ? values.state : "");
    if (!isThreadState(state)) throw new Usage(`thread state <T-n> ${THREAD_STATES.join("|")}`);
    const t = await setThreadState(db, id, state);
    console.log(`${threadRef(id)} is ${THREAD_LABEL[threadView(t)]}${t.waitingDecisions > 0 && state !== "needs_you" ? ` (a decision of its waits: it shows as needing you until it's answered)` : ""}.`);
    return;
  }
  if (command === "project") {
    const id = tRef(rest[0]);
    const word = rest[1];
    if (!word) throw new Usage("thread project <T-n> <project's folder name | none>");
    const clear = word === "none";
    if (!clear && !PROJECT_RE.test(word)) throw new Usage("a project is its folder name (or none to clear it)");
    const t = await setThreadProject(db, id, clear ? null : word);
    console.log(t.project ? `${threadRef(id)}: project ${t.project}.` : `${threadRef(id)}: no project.`);
    return;
  }
  if (command === "close") {
    const id = tRef(rest[0]);
    const why = typeof values.why === "string" ? keptText(values.why) : null;
    console.log((await closeThread(db, id, "chief", "the chief", why)) ? `${threadRef(id)} closed.` : `${threadRef(id)} was closed already.`);
    return;
  }
  if (command === "list") {
    const list = (await listThreads(db, { recentDays: values.all ? 3650 : 3, recentLimit: values.all ? 500 : 30 })).sort((a, b) => b.lastChangeAt.getTime() - a.lastChangeAt.getTime());
    if (!list.length) return void console.log("No threads.");
    for (const t of list) {
      const v = threadView(t);
      console.log(
        [
          threadRef(t.id).padEnd(6),
          THREAD_LABEL[v].padEnd(9),
          `"${neutralLine(t.title, 70)}"`,
          t.project ? `· ${t.project}${t.ticket ? ` #${t.ticket}` : ""}` : t.ticket ? `· #${t.ticket}` : "",
          t.waitingDecisions ? `· ${t.waitingDecisions} decision(s) waiting` : "",
          t.liveWorkers ? `· ${t.liveWorkers} staff at work` : "",
          t.unanswered ? `· ${t.unanswered} message(s) unanswered` : "",
          `· changed ${elapsed(t.lastChangeAt) === "just now" ? "just now" : `${elapsed(t.lastChangeAt)} ago`}`,
        ]
          .filter(Boolean)
          .join(" "),
      );
    }
    return;
  }
  if (command === "show") {
    const id = tRef(rest[0]);
    const t = await getThread(db, id);
    if (!t) throw new ChiefError(`No thread T-${id}.`);
    console.log(`${threadRef(t.id)} "${neutralLine(t.title, 120)}" · ${THREAD_LABEL[threadView(t)]}${t.project ? ` · project ${t.project}` : ""}${t.ticket ? ` #${t.ticket}` : ""}`);
    console.log(`opened ${at(t.createdAt)} by ${t.origin === "chief" ? "you" : neutralLine(t.createdByName ?? "someone", 40)}${t.fromMessageId ? ` from ${messageRef(t.fromMessageId)}` : ""}${t.closedAt ? ` · closed ${at(t.closedAt)} (${t.closedHow}${t.closedByName ? `, ${neutralLine(t.closedByName, 40)}` : ""})` : ""}`);
    console.log(t.summary ? `where it stands (${at(t.summaryAt ?? t.createdAt)}):\n${t.summary.split("\n").map((l) => `  ${l}`).join("\n")}` : "where it stands: not said yet");
    const numbers = await decisionsOfThread(db, id);
    for (const n of numbers) {
      const d = await getDecision(db, n);
      if (d) console.log(`decision D-${d.number} ${stateOf(d)} [${KIND_LABEL[d.kind]}] ${d.title}${d.answerOption ? ` · ${d.answerOption} by ${oneLine(d.answeredByName ?? "someone")}` : ""}`);
    }
    for (const w of await workersOf(db, id))
      console.log(`staff ${w.name}: ${w.state}${w.note ? ` · ${w.note}` : ""}${w.model ? ` · ${w.model}` : ""}${w.agentId ? ` · agent ${w.agentId}` : ""} (since ${at(w.startedAt)}, updated ${at(w.updatedAt)})`);
    console.log(`${t.messages} message(s), ${t.unanswered} of people's unanswered. Read them: ${cli} chat read --thread ${threadRef(id)}`);
    return;
  }
  if (command === "doing") {
    const id = tRef(rest[0]);
    const t = await getThread(db, id);
    if (!t) throw new ChiefError(`No thread T-${id}.`);
    const v = threadView(t);
    console.log(`${threadRef(t.id)} "${neutralLine(t.title, 120)}" · ${THREAD_LABEL[v]}${t.project ? ` · project ${t.project}` : " · no project"}`);
    let row: StoredDoing | null = null;
    try {
      row = (await doingRows(db, [id])).get(id) ?? null;
    } catch (e) {
      if (!(e instanceof DoingNotReady)) throw e;
      console.log(e.message);
    }
    // (who Muse may be asked about: the muse tool's own allowed projects, `muse config projects --json`)
    const may = museMaySee(t.project, doingOn() ? await readMuseAccess() : null);
    const staff = (await workersOf(db, id)).map((w) => ({ name: w.name, state: w.state, note: w.note, updatedAt: w.updatedAt.toISOString(), agent: null }));
    const shown = v === "working" ? pickDoing({ row, hash: row ? (row.seenHash ?? row.hash) : null, staff, may, now: Date.now() }) : null;
    if (v !== "working") console.log(`It isn't working (${THREAD_LABEL[v]}): the page shows a line only for the threads at work.`);
    else if (!shown) console.log("now: no line (no line of Muse's, no staff at work with a note): the page shows where it stands.");
    else {
      console.log(`now: ${neutralLine(shown.text, 120)}${shown.old ? `  (${ago(new Date(shown.at))})` : ""}`);
      console.log(
        shown.source === "muse"
          ? `  written by Muse ${ago(new Date(shown.at))}${shown.current ? ", from the thread as it is now" : "; the thread moved on since: a new line is due"}`
          : `  the latest staff line: your note on "${neutralLine(shown.who ?? "a staffer", 60)}", ${ago(new Date(shown.at))}; not Muse's: ${shown.why}. (The page may show that agent's own current line instead, when it's newer: it reads your agents.)`,
      );
    }
    console.log(row ? `Muse's last call: ${row.outcome}${row.why ? ` (${neutralLine(row.why, 200)})` : ""}, ${ago(new Date(row.triedAt))}` : `Muse's last call: none (${whyNotMuse(null, may)})`);
    try {
      const day = await callsToday(db);
      console.log(`Today (UTC): ${day.calls} call(s) of ${dailyCap()} at most, ${day.tokensIn} tokens in, ${day.tokensOut} out (muse's ledger: job chief-doing-<day>).`);
    } catch (e) {
      if (!(e instanceof DoingNotReady)) throw e;
    }
    return;
  }
  if (command === "staff" || command === "worker") {
    const id = tRef(rest[0]);
    const name = keptText(String(values.name ?? "")).replace(/\s+/g, " ");
    if (!name || name.length > CHAT_LIMITS.workerName) throw new Usage(`--name: the staffer's name, 1 to ${CHAT_LIMITS.workerName} characters`);
    const state = String(values.state ?? "");
    if (!isWorkerState(state)) throw new Usage(`--state: ${WORKER_STATES.join(", ")}`);
    const note = typeof values.note === "string" ? keptText(values.note).replace(/\s+/g, " ") : undefined;
    if (note && note.length > CHAT_LIMITS.workerNote) throw new ChiefError(`--note is ${CHAT_LIMITS.workerNote} characters at most`);
    // (--agent: the sub-agent it is, the id the Agent tool gave; the page's team then counts it once, with its thread)
    const agentId = typeof values.agent === "string" ? values.agent.trim() : undefined;
    // (--model: what it runs on, for the page's team when it's no sub-agent of yours; "" or none clears it)
    const model = typeof values.model === "string" ? staffModelOf(values.model) : undefined;
    const modelRefused = model ? staffModelRefusal(model) : null;
    if (modelRefused) throw new Usage(`--model ${modelRefused}`);
    const w = await reportWorker(db, id, { name, state, note, agentId, model });
    console.log(`${threadRef(id)}: staff ${w.name} is ${w.state}${w.note ? ` · ${w.note}` : ""}${w.model ? ` · ${w.model}` : ""}${w.agentId ? ` (agent ${w.agentId})` : ""}.`);
    if (!w.agentId && !w.model) console.log(`No --agent or --model: the page's team may not know which agent it is or its model. Give --agent <its id> for a sub-agent you started, else --model <name>.`);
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
