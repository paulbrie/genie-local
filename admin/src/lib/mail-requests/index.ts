import "server-only";

import { randomBytes } from "node:crypto";
import os from "node:os";

import { db } from "@/db";
import { callGenieToolResult, GenieError } from "@/lib/genie-mcp";

import { errorWords, normalizeAddress, parseInboxPage, type InboxErrorKind, type LogFilter } from "./core";
import { InboxError, MailPoller, pgPollerStore, type InboxCaller } from "./poller";
import {
  adminMailRoles,
  listLog,
  listMailAudit,
  listRights,
  MailNotReady,
  portalMailRoles,
  readSettings,
  saveAddress,
  setAdminMailRole,
  setPortalMailRole,
  switchOff,
  switchOn,
  todayCounts,
} from "./store";

// Requests by email in the app: the manager's mail_inbox through genie-mcp, the reader's timer (the live admin only,
// src/instrumentation.ts), and what the pages read and change. Every change is an admin session's (the actions check).

const CALL_TIMEOUT_MS = 15_000;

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
  const poller = new MailPoller({
    store: pgPollerStore(db),
    inbox,
    holder,
    envOff: () => process.env.MAIL_REQUESTS === "off",
    log: (line) => console.warn(line),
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
    const [settings, rights, log, today, audit] = await Promise.all([readSettings(db), listRights(db), listLog(db, filter), todayCounts(db), listMailAudit(db)]);
    return { ready: true as const, settings, rights, log, today, audit, here: mailPollerHere() };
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
export { MailNotReady };
