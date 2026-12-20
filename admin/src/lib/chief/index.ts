import "server-only";

import { db } from "@/db";
import { getTeam, sessionOfTerminal } from "@/lib/agent-team";
import { getRunningInfo } from "@/lib/app-run-status";
import { chiefOf } from "@/lib/chief-of-staff";
import { listRepos } from "@/lib/git-graph";
import { chiefVoice } from "@/lib/mcp/voice";
import { runSlug } from "@/lib/run-slug";
import { readSessionToken, SESSION_COOKIE, sessionEmail, verifySessionToken } from "@/lib/session";
import { sendBrief } from "@/lib/task-delegate";
import { chiefSessions, paneStatus } from "@/lib/terminals";

import { chiefApi, type ChiefApi, type ChiefNow, type Viewer } from "./api";
import { attachApi, type AttachApi } from "./attach-api";
import { ATTACH_LIMITS, partBytesOf, type AttachmentView } from "./attach-core";
import { attachRootOf, ensureStore, freeBytes } from "./attach-disk";
import * as attach from "./attach-store";
import { makeRoom, sweepAttachments, type RoomStore } from "./attach-sweep";
import { chatApi, type ChatApi } from "./chat-api";
import * as chat from "./chat-store";
import { COS_CLI, DELIVERY } from "./core";
import { ChiefDelivery } from "./delivery";
import { gitCache, projectGit } from "./git-glance";
import { projectPanelRows } from "./panel";
import { panelApi, type PanelApi } from "./panel-api";
import type { TeamSource } from "./team-core";
import { ChiefNotReady } from "./store";
import { starredLive, starredTickets } from "./tickets";
import {
  answerDecision,
  askAbout,
  countWaiting,
  deliveryState,
  eventsOf,
  getDecision,
  pageDecisions,
  recentOutcomes,
  snooze,
  userByEmail,
  usersRoles,
  setUserRole,
  type Decision,
  type Role,
} from "./store";

// The Chief of Staff page in the app: the handlers of its decisions and its chat on the app's database, who is signed
// in and whether they're an admin, the chief's terminal, and the sweeper that tells the chief of answers and messages
// and closes the threads due to close themselves (the live admin's, src/instrumentation.ts, or CHIEF_ON_DEV=1;
// CHIEF_DECISIONS=off stops it); the attachments' routes and their sweeper. See AGENTS.md "Chief of Staff page", "…, step 2"
// and "…, step 3".

type State = { delivery: ChiefDelivery; timer: NodeJS.Timeout | null; run: () => void };
const g = globalThis as unknown as {
  __chiefSweeper?: State;
  __chiefNow?: { at: number; value: Promise<ChiefNow> };
  __chiefTeam?: { at: number; value: Promise<TeamSource> };
  __chiefTerms?: { at: number; value: Promise<Terms> };
  __chiefRuns?: { at: number; value: Promise<Set<string> | null> };
  __chiefGit?: ReturnType<typeof gitCache>;
};

/** Every 10 s, a sweep when anything waits: never throws, never holds the process up. */
export function startChiefSweeper(): void {
  if (g.__chiefSweeper || process.env.CHIEF_DECISIONS === "off") return;
  const delivery = new ChiefDelivery({
    db,
    findChief: async () => chiefOf(await chiefSessions()),
    type: (terminal, line) => sendBrief(terminal, line),
    cli: process.env.COS_CLI || COS_CLI,
    log: (line) => console.warn(line),
  });
  const state: State = { delivery, timer: null, run: () => {} };
  let notReady = false;
  let closedAt = 0;
  let sweptAttachments = 0;
  state.run = () => {
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    void delivery
      .sweep()
      .then(
        () => (notReady = false),
        (e) => {
          const words = e instanceof Error ? e.message : String(e);
          // (said once, not every 10 s, while the migration hasn't run)
          if (!notReady || !/not ready/i.test(words)) console.warn(`[chief] sweep: ${words}`);
          notReady = /not ready/i.test(words);
        },
      )
      .then(async () => {
        // threads that close themselves (30 min after their last outcome, nothing open): once a minute
        if (Date.now() - closedAt >= 60_000) {
          closedAt = Date.now();
          const closed = await chat.closeDue(db).catch(() => []);
          if (closed.length) console.log(`[chief] closed by themselves: ${closed.map((id) => `T-${id}`).join(", ")}`);
        }
        // the Usage tab's reading of the records (src/lib/usage): every 5 minutes, never waited on
        void import("../usage").then((u) => u.usageTick(), () => {});
        // the attachments' orphans, stray files and cap: every 10 minutes
        if (Date.now() - sweptAttachments >= ATTACH_LIMITS.sweepMs) {
          sweptAttachments = Date.now();
          await attachmentsSweep().catch((e) => {
            if (!(e instanceof ChiefNotReady)) console.warn(`[chief] attachments' sweep: ${e instanceof Error ? e.message : String(e)}`);
          });
        }
        state.timer = setTimeout(state.run, DELIVERY.sweepMs);
        state.timer.unref();
      });
  };
  g.__chiefSweeper = state;
  state.timer = setTimeout(state.run, 5_000);
  state.timer.unref();
  console.log("[chief] decisions sweeper started");
}

/** An answer came in: sweep now, if this process sweeps (otherwise the live admin's sweep finds it within 10 s). */
export function kickChiefSweeper(): void {
  g.__chiefSweeper?.run();
}

/** The session cookie of a request. */
function cookieOf(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

/** The shared password login: the box's emergency login, an admin always. */
export const SHARED_LOGIN_NAME = "admin (shared login)";

/** Who a session is: the shared login (an admin), or a user of Settings → Users with their name and role. */
export async function viewerOf(token: string | null): Promise<Viewer | null> {
  if (!token || !(await verifySessionToken(token))) return null;
  const session = await readSessionToken(token);
  if (!session) return null;
  const email = sessionEmail(session.sub);
  if (!email) return { subject: session.sub, userId: null, name: SHARED_LOGIN_NAME, admin: true };
  const user = await userByEmail(db, email);
  if (!user || !user.enabled) return null;
  return { subject: session.sub, userId: user.id, name: user.name || email, admin: user.role === "admin" };
}

export const viewerOfRequest = (req: Request) => viewerOf(cookieOf(req, SESSION_COOKIE));

/** The chief's terminal and what its pane shows, asked at most every 3 s whoever looks (also the Claude connector's). */
export function chiefNow(): Promise<ChiefNow> {
  const c = g.__chiefNow;
  if (c && Date.now() - c.at < 3_000) return c.value;
  const value = (async (): Promise<ChiefNow> => {
    const name = chiefOf(await chiefSessions());
    if (!name) return { name: null, status: null };
    const pane = await paneStatus(name).catch(() => null);
    return { name, status: pane && !pane.dead ? pane.status : null };
  })().catch(() => ({ name: null, status: null }));
  g.__chiefNow = { at: Date.now(), value };
  return value;
}

/**
 * The chief's sub-agents, as the Agents overlay and the sidebar's Chief of Staff row read them (lib/agent-team.ts: its
 * terminal's Claude session, then that session's agent transcripts), kept 10 s whoever looks (also the Claude
 * connector's). Never its screen.
 */
export function chiefTeam(): Promise<TeamSource> {
  const c = g.__chiefTeam;
  if (c && Date.now() - c.at < 10_000) return c.value;
  const value = (async (): Promise<TeamSource> => {
    const name = chiefOf(await chiefSessions());
    if (!name) return { known: false, why: "There's no Chief of Staff terminal." };
    const session = await sessionOfTerminal(name);
    if (!session) return { known: false, why: `The Claude session in "${name}" wasn't found (not running Claude, or not started from this admin).` };
    // (a session that never started an agent has no folder of them: none, known)
    const team = await getTeam(session);
    return { known: true, terminal: name, agents: (team?.agents ?? []).map((a) => ({ id: a.id, title: a.title, role: a.role, family: a.family, model: a.model, state: a.state, startedAt: a.startedAt, lastAt: a.lastAt, doing: a.doing })) };
  })().catch((): TeamSource => ({ known: false, why: "The chief's agents couldn't be read." }));
  g.__chiefTeam = { at: Date.now(), value };
  return value;
}

type Terms = { names: string[]; chief: string | null } | null;

/**
 * The admin's terminals open now, by name, and the Chief of Staff's among them, for the tickets' claims: one tmux list
 * of the sessions (chiefSessions: names and marks, never a screen), kept 10 s whoever looks; null when tmux can't be
 * asked (a claim is then "unknown", never stale for it).
 */
function terminalsNow(): Promise<Terms> {
  const c = g.__chiefTerms;
  if (c && Date.now() - c.at < 10_000) return c.value;
  const value = chiefSessions()
    .then((list): Terms => ({ names: list.map((t) => t.name), chief: chiefOf(list) }))
    .catch((): Terms => null);
  g.__chiefTerms = { at: Date.now(), value };
  return value;
}

// ─── Attachments ────────────────────────────────────────────────────────────

/** Folders the attachments' store may not be in (nor hold): the repository, the projects, the admin (as peers' files). */
const FORBIDDEN = () => [process.env.ADMIN_REPO || "/opt/project", process.env.PROJECTS_ROOT || "/opt/project/projects", process.cwd()];

/** The store, made 0700 if missing (once a process). */
let storeReady: Promise<string> | null = null;
function attachRoot(): Promise<string> {
  storeReady ??= (async () => {
    const root = attachRootOf();
    await ensureStore(root, FORBIDDEN());
    return root;
  })().catch((e) => {
    storeReady = null;
    throw e;
  });
  return storeReady;
}

const roomStore: RoomStore = {
  keptBytes: () => attach.keptBytes(db),
  evictable: () => attach.evictable(db),
  markRemoved: (ids, why) => attach.markRemoved(db, ids, why),
  orphans: () => attach.orphans(db),
  liveIds: (ids) => attach.liveIds(db, ids),
};

async function attachmentsSweep(): Promise<void> {
  const r = await sweepAttachments(roomStore, await attachRoot());
  const n = r.orphans.length + r.strays.length + r.evicted.length;
  if (n) console.log(`[chief] attachments swept: ${r.orphans.length} never sent, ${r.strays.length} stray files, ${r.evicted.length} removed for room`);
}

/** The messages' attachments as the page shows them; none on a database before migration 0048. */
async function attachmentsOf(ids: number[]): Promise<Map<number, AttachmentView[]>> {
  try {
    const m = await attach.attachmentsOfMessages(db, ids);
    return new Map([...m].map(([k, list]) => [k, list.map(attach.attachmentView)]));
  } catch (e) {
    if (e instanceof ChiefNotReady) return new Map();
    throw e;
  }
}

/** Whether the database takes files that are no picture or video (migration 0049): kept once yes, asked again 1 min after a no. */
let filesOk: { at: number; ok: boolean } | null = null;
async function filesReady(): Promise<boolean> {
  if (filesOk && (filesOk.ok || Date.now() - filesOk.at < 60_000)) return filesOk.ok;
  const ok = await attach.filesReady(db);
  filesOk = { at: Date.now(), ok };
  return ok;
}

/** The handlers of /api/chief/attachments (src/app/api/chief/attachments). */
export function attachRoutes(): AttachApi {
  return attachApi({
    store: {
      createUpload: (input) => attach.createUpload(db, input),
      get: (id) => attach.getAttachment(db, id),
      addPart: (id, n) => attach.addPart(db, id, n),
      markReady: (id, f) => attach.markUploadReady(db, id, f),
      markRemoved: (ids, why) => attach.markRemoved(db, ids, why),
      openUploads: (subject) => attach.openUploads(db, subject),
      uploadsSince: (subject, ms) => attach.uploadsSince(db, subject, ms),
      makeRoom: async (incoming) => makeRoom(roomStore, await attachRoot(), incoming),
      filesReady,
    },
    who: viewerOfRequest,
    root: attachRoot,
    free: freeBytes,
    partBytes: partBytesOf(process.env),
  });
}

/** The handlers of /api/chief (src/app/api/chief). */
export function chiefRoutes(): ChiefApi {
  return chiefApi({
    store: {
      pageDecisions: () => pageDecisions(db),
      eventsOf: (numbers) => eventsOf(db, numbers),
      recentOutcomes: (limit) => recentOutcomes(db, limit),
      countWaiting: () => countWaiting(db),
      getDecision: (n) => getDecision(db, n),
      answerDecision: (n, a, who) => answerDecision(db, n, a, who),
      askAbout: (n, q, who) => askAbout(db, n, q, who),
      snooze: (n, until, who, comment) => snooze(db, n, until, who, comment),
      deliveryState: () => deliveryState(db),
      unseenAnswers: (subject) => chat.unseenAnswers(db, subject),
    },
    who: viewerOfRequest,
    chief: chiefNow,
    answered: kickChiefSweeper,
  });
}

/** The handlers of /api/chief/chat and /api/chief/threads (src/app/api/chief): the page's chat and threads. */
export function chatRoutes(): ChatApi {
  return chatApi({
    store: {
      listThreads: () => chat.listThreads(db),
      threadsByIds: (ids) => chat.threadsByIds(db, ids),
      searchThreads: (q) => chat.searchThreads(db, q),
      closedSince: (days) => chat.closedSince(db, days),
      stream: (threadId, opts) => chat.listStream(db, threadId, opts),
      messagesByIds: (ids) => chat.messagesByIds(db, ids),
      threadsFrom: (ids) => chat.threadsFrom(db, ids),
      workersOf: (id) => chat.workersOf(db, id),
      decisionsOfThread: (id) => chat.decisionsOfThread(db, id),
      decisions: async (numbers) => (await Promise.all(numbers.map((n) => getDecision(db, n)))).filter((x): x is Decision => !!x),
      eventsOf: (numbers) => eventsOf(db, numbers),
      seenBy: (subject) => chat.seenBy(db, subject),
      markSeen: (subject, id) => chat.markSeen(db, subject, id),
      mainChangedAt: () => chat.mainChangedAt(db),
      sentRecently: (subject) => chat.sentRecently(db, subject),
      postUserMessage: (input, w) => chat.postUserMessage(db, input, w),
      openThread: (input) => chat.openThread(db, input),
      closeThread: (id, how, byName) => chat.closeThread(db, id, how, byName),
      reopenThread: (id, byName) => chat.reopenThread(db, id, byName),
      untoldCount: () => chat.untoldCount(db),
      deliveryState: () => deliveryState(db),
      closeDue: () => chat.closeDue(db),
      teamWorkers: () => chat.teamWorkers(db),
      starredTickets: (subject) => starredTickets(db, subject),
      attachmentsOf,
      projects: () => chat.projectChoices(db),
      threadLines: (id) => chat.threadLines(db, id),
      starredLive: (subject) => starredLive(db, subject),
      setProject: (id, project) => chat.setThreadProject(db, id, project),
    },
    who: viewerOfRequest,
    chief: chiefNow,
    posted: kickChiefSweeper,
    team: chiefTeam,
    terminals: terminalsNow,
    // (the Claude connector's voice focus, for its owner's page only: src/lib/mcp/voice.ts)
    voice: chiefVoice,
  });
}

/**
 * What runs now (lib/app-run-status.ts, the sidebar's dots: a pid or a port), by run slug, kept 5 s whoever looks;
 * null when it can't be read.
 */
function runsNow(): Promise<Set<string> | null> {
  const c = g.__chiefRuns;
  if (c && Date.now() - c.at < 5_000) return c.value;
  const value = getRunningInfo().then(
    (list) => new Set(list.map((r) => r.slug)),
    () => null,
  );
  g.__chiefRuns = { at: Date.now(), value };
  return value;
}

/**
 * The handlers of /api/chief/project (src/app/api/chief/project): the project panel beside a thread. Its git is its Git
 * page's repositories (listRepos), or this server's own (ADMIN_REPO) when the project's folder is a clone of it, kept
 * 30 s per project (git-glance.ts).
 */
export function panelRoutes(): PanelApi {
  g.__chiefGit ??= gitCache();
  const git = g.__chiefGit;
  return panelApi({
    rows: (slug, ticket) => projectPanelRows(db, slug, ticket),
    who: viewerOfRequest,
    running: async (p) => {
      const runs = await runsNow();
      if (!runs) return null;
      // (as the sidebar: an app runs when its dev or start server is up; its port shown when it has one)
      const up = p.apps.filter((a) => runs.has(runSlug(p.slug, a.slug, "dev")) || runs.has(runSlug(p.slug, a.slug, "start")));
      return { running: up.length > 0, ports: up.flatMap((a) => (a.port == null ? [] : [a.port])).sort((x, y) => x - y) };
    },
    git: (slug) => git(slug, async () => projectGit(await listRepos(slug), { adminRepo: process.env.ADMIN_REPO || "/opt/project" })),
    terminals: terminalsNow,
  });
}

/** Settings → Users: each user's role, or null before migration 0044. */
export const usersChiefRoles = () => usersRoles(db);
/** Settings → Users: set one (the action checks the one setting it is an admin). */
export const setChiefRole = (id: number, role: Role) => setUserRole(db, id, role);
