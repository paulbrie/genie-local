import "server-only";

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import os from "node:os";

import { db } from "@/db";
import { runClaudeData } from "@/lib/claude-cli";
import { cleanEnv } from "@/lib/clean-env.mjs";
import { callGenieToolResult, GenieError } from "@/lib/genie-mcp";

import { errorWords, normalizeAddress, parseInboxPage, type InboxErrorKind, type LogFilter } from "./core";
import { serverZone } from "./digest-core";
import { InboxError, MailPoller, pgPollerStore, type InboxCaller } from "./poller";
import {
  adminMailRoles,
  listActs,
  listLog,
  listMailAudit,
  listRights,
  MailActNotReady,
  MailNotReady,
  portalMailRoles,
  readMode,
  readSettings,
  saveAddress,
  setActMode,
  setAdminMailRole,
  setPortalMailRole,
  setZone,
  switchOff,
  switchOn,
  todayCounts,
} from "./store";
import { choosable, chooseProject, MailWorker, senderNow, type Commit, type CommitReader, type ModelCaller, type RespondCaller } from "./work";

// Requests by email in the app: the manager's mail_inbox and mail_respond through genie-mcp, the model (the box's
// own Claude login, no tools), git for a digest's commits, the reader's timer (the live admin only,
// src/instrumentation.ts), and what the pages read and change. Every change is an admin session's (the actions check).

const CALL_TIMEOUT_MS = 15_000;
const RESPOND_TIMEOUT_MS = 30_000;
/** The model that sorts mail and answers questions (MAIL_REQUESTS_MODEL for another). */
const MODEL = process.env.MAIL_REQUESTS_MODEL || "sonnet";

/** mail_inbox on this box's genie-mail, its failures as InboxErrors. */
const inbox: InboxCaller = async (args) => {
  let answer;
  try {
    answer = await callGenieToolResult("mail", "mail_inbox", args, { timeoutMs: CALL_TIMEOUT_MS });
  } catch (e) {
    if (e instanceof GenieError) {
      console.warn(`[mail-requests] ${e.message}`);
      const status = /answered (\d{3})/.exec(e.message)?.[1];
      const kind: InboxErrorKind = e.kind === "rpc" ? "http" : e.kind;
      const detail = e.kind === "http" && status ? `HTTP ${status}` : e.kind === "rpc" ? e.message.replace(/^Genie's mail: /, "") : "";
      throw new InboxError(kind, detail);
    }
    throw new InboxError("other", e instanceof Error ? e.message : String(e));
  }
  if (answer.isError) throw new InboxError("refused", answer.text);
  if (!answer.structured) throw new InboxError("unreadable");
  return answer.structured;
};

/**
 * mail_respond on this box's genie-mail: the manager's answer as sent or refused, or an error when it couldn't be
 * reached (tried again with the same key: the manager sends one answer per key).
 */
const respond: RespondCaller = async (args) => {
  let answer;
  try {
    answer = await callGenieToolResult("mail", "mail_respond", args, { timeoutMs: RESPOND_TIMEOUT_MS });
  } catch (e) {
    if (e instanceof GenieError) {
      console.warn(`[mail-requests] mail_respond: ${e.message}`);
      if (e.kind === "unknown_tool") return { kind: "refused", refused: "unknown_tool", reason: "Genie needs an update first: its manager doesn't know mail_respond yet." };
      return { kind: "error", reason: errorWords(e.kind === "rpc" ? "http" : e.kind) };
    }
    return { kind: "error", reason: e instanceof Error ? e.message : String(e) };
  }
  const st = answer.structured as { sent?: unknown; repeated?: unknown; refused?: unknown; reason?: unknown } | null;
  if (!answer.isError && st?.sent === true) return { kind: "sent", repeated: st.repeated === true };
  const refused = typeof st?.refused === "string" ? st.refused : "other";
  const reason = typeof st?.reason === "string" ? st.reason : answer.text;
  return { kind: "refused", refused, reason: reason.slice(0, 300) };
};

/** One model call at a time in this process (the reader's lease keeps it to one process). */
let modelBusy: Promise<unknown> = Promise.resolve();

/** The box's Claude, no tools, no MCP, no session kept, our system prompt, the data on stdin (claude-cli.ts runClaudeData). */
const model: ModelCaller = (input) => {
  const run = modelBusy.then(() => runClaudeData(input.prompt, { system: input.system, model: MODEL, timeoutMs: input.timeoutMs, schema: input.schema }));
  modelBusy = run.catch(() => {});
  return run.then((a) => ({ text: a.text, structured: a.structured }));
};

/** A repository's commits in a period: `git log`, read only, bounded, in a clean environment. */
const commits: CommitReader = (dir, from, to) =>
  new Promise((resolve) => {
    execFile(
      "git",
      ["-C", dir, "log", `--since=${from.toISOString()}`, `--until=${to.toISOString()}`, "--no-merges", "-n", "30", "--format=%H%x1f%an%x1f%aI%x1f%s"],
      { timeout: 5000, maxBuffer: 512 * 1024, env: cleanEnv() },
      (err, out) => {
        if (err) return resolve([]);
        const list: Commit[] = [];
        for (const line of String(out).split("\n")) {
          const [sha, author, at, subject] = line.split("\x1f");
          const when = new Date(at ?? "");
          if (sha && subject !== undefined && !Number.isNaN(when.getTime())) list.push({ sha, author: author ?? "", at: when, subject });
        }
        resolve(list);
      },
    );
  });

type Reader = { poller: MailPoller; timer: NodeJS.Timeout | null; run: () => void };
const g = globalThis as unknown as { __mailPoller?: Reader };

/**
 * The reader, every minute (src/instrumentation.ts: the live admin, or MAIL_REQUESTS_ON_DEV=1). Reads only while
 * switched on in Settings → Email; MAIL_REQUESTS=off stops it whatever the database says. Never throws, never in the
 * way of the rest of the admin: each round is caught, and its timer doesn't hold the process up.
 */
export function startMailPoller(): void {
  if (g.__mailPoller) return;
  const holder = `${os.hostname()}:${process.env.APP_BASE_PATH || "/"}:${process.pid}:${randomBytes(4).toString("hex")}`;
  const worker = new MailWorker({ db, holder, respond, model, commits, log: (line) => console.warn(line) });
  const poller = new MailPoller({
    store: pgPollerStore(db),
    inbox,
    holder,
    envOff: () => process.env.MAIL_REQUESTS === "off",
    log: (line) => console.warn(line),
    work: (renew) => worker.run(renew),
  });
  const state: Reader = { poller, timer: null, run: () => {} };
  let lastStatus = "";
  state.run = () => {
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    void poller
      .tick()
      .then(
        (r) => {
          if (r.status !== lastStatus && (r.status === "not_ready" || r.status === "env_off" || r.status === "started")) console.log(`[mail-requests] ${r.status}`);
          lastStatus = r.status;
          return poller.delayAfter(r);
        },
        () => 5 * 60_000,
      )
      .then((delay) => {
        state.timer = setTimeout(state.run, delay);
        state.timer.unref();
      });
  };
  g.__mailPoller = state;
  state.timer = setTimeout(state.run, 10_000);
  state.timer.unref();
  console.log("[mail-requests] reader started");
}

/** Read now (just switched on), if this process is the one reading. */
export function kickMailPoller(): void {
  g.__mailPoller?.run();
}

/** Whether this process reads (for the pane: "checked by the live admin"). */
export const mailPollerHere = () => !!g.__mailPoller;

// ─── For the pages ──────────────────────────────────────────────────────────

const notReady = (e: unknown) => e instanceof MailNotReady;

/** Settings → Email: everything it shows, or `ready: false` before the migration. */
export async function mailOverview(filter: LogFilter) {
  try {
    const [settings, mode, rights, log, today, audit] = await Promise.all([readSettings(db), readMode(db), listRights(db), listLog(db, filter), todayCounts(db), listMailAudit(db)]);
    const acts = await listActs(
      db,
      log.map((r) => r.id),
    );
    // the projects an admin may choose for a held mail: those its sender may ask on now
    const choices = new Map<number, { id: number; slug: string }[]>();
    const senders = new Map<string, Awaited<ReturnType<typeof senderNow>>>();
    for (const r of log) {
      if (!choosable(r) || !r.fromAddress) continue;
      if (!senders.has(r.fromAddress)) senders.set(r.fromAddress, await senderNow(db, r.fromAddress));
      choices.set(
        r.id,
        senders.get(r.fromAddress)!.projects.map((p) => ({ id: p.id, slug: p.slug })),
      );
    }
    return { ready: true as const, at: new Date(), settings, mode, serverZone: serverZone(), rights, log, acts, choices, today, audit, here: mailPollerHere() };
  } catch (e) {
    if (notReady(e)) return { ready: false as const };
    throw e;
  }
}

/** Whether email requests are ready (the migration ran), on, and the server's address as last known. */
export async function mailState(): Promise<{ ready: boolean; enabled: boolean; address: string | null }> {
  try {
    const s = await readSettings(db);
    return { ready: true, enabled: s.enabled, address: s.address };
  } catch (e) {
    if (notReady(e)) return { ready: false, enabled: false, address: null };
    throw e;
  }
}

/** A project's people's rights by email; null before the migration. */
export async function projectMailRoles(projectId: number) {
  try {
    return await portalMailRoles(db, projectId);
  } catch (e) {
    if (notReady(e)) return null;
    throw e;
  }
}

/** The admin users' rights by email; null before the migration. */
export async function usersMailRoles() {
  try {
    return await adminMailRoles(db);
  } catch (e) {
    if (notReady(e)) return null;
    throw e;
  }
}

/** Why a call failed, as the pane says it. */
function inboxFailure(e: unknown): string {
  if (e instanceof InboxError) return errorWords(e.kind, e.detail);
  return e instanceof Error ? e.message : String(e);
}

/**
 * Switch reading on: asks the manager where mail arriving from now on starts (start_now, which lists nothing), so
 * older mail is never read in; an older manager ("Unknown tool") leaves it off, saying Genie needs an update first.
 */
export async function switchMailOn(by: string): Promise<{ ok: true; address: string } | { error: string }> {
  let page;
  try {
    page = parseInboxPage(await inbox({ start_now: true }));
  } catch (e) {
    return { error: inboxFailure(e) };
  }
  if (!page) return { error: "Genie's answer couldn't be read." };
  await switchOn(db, { cursor: page.next, mailbox: page.mailbox, by });
  kickMailPoller();
  return { ok: true, address: page.mailbox };
}

export async function switchMailOff(by: string): Promise<void> {
  await switchOff(db, by);
}

/** Only log, or create requests and answer (for mail from now on); acting keeps `zone`, the admin's browser's, if none is kept yet. */
export async function setMailMode(act: boolean, by: string, zone: string | null): Promise<void> {
  await setActMode(db, act, by, zone);
  if (act) kickMailPoller();
}

/** Count a general question's days in `zone` (an admin's browser's) from now on. */
export async function setMailZone(zone: string, by: string): Promise<boolean> {
  return setZone(db, zone, by);
}

/** An admin chooses a held mail's project: it becomes a request there (the reader files it and replies). */
export async function chooseMailProject(requestId: number, projectId: number, by: string): Promise<{ ok: true } | { error: string }> {
  if (process.env.MAIL_REQUESTS === "off") return { error: "MAIL_REQUESTS=off is set for this admin: nothing is acted on." };
  const mode = await readMode(db);
  if (!mode.ready) return { error: new MailActNotReady().message };
  if (!mode.act) return { error: "Switch to “Create requests and answer” first: while it only logs, nothing is created or sent." };
  const r = await chooseProject(db, { requestId, projectId, by });
  if ("ok" in r) kickMailPoller();
  return r;
}

/** Look the server's address up (the owner asks, while off): mail_inbox with start_now lists nothing and marks nothing. */
export async function lookUpMailbox(by: string): Promise<{ ok: true; address: string } | { error: string }> {
  let page;
  try {
    page = parseInboxPage(await inbox({ start_now: true }));
  } catch (e) {
    return { error: inboxFailure(e) };
  }
  const address = page ? normalizeAddress(page.mailbox) : null;
  if (!address) return { error: "Genie's answer couldn't be read." };
  await saveAddress(db, address, by);
  return { ok: true, address };
}

export const setProjectPersonMailRole = (input: Parameters<typeof setPortalMailRole>[1]) => setPortalMailRole(db, input);
export const setUserMailRole = (input: Parameters<typeof setAdminMailRole>[1]) => setAdminMailRole(db, input);
export { MailActNotReady, MailNotReady };
