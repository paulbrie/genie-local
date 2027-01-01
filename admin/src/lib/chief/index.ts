import "server-only";

import { chiefModel } from "@/lib/usage/store";
import { db } from "@/db";
import { agentFileOf, getTeam, sessionFileOf, sessionOfTerminal } from "@/lib/agent-team";
import { tailReader, termReader } from "@/lib/agent-term";
import { getRunningInfo } from "@/lib/app-run-status";
import { chiefOf } from "@/lib/chief-of-staff";
import { listRepos } from "@/lib/git-graph";
import { chiefVoice } from "@/lib/mcp/voice";
import { SECRET_PATTERNS } from "@/lib/repo-file-guard";
import { runSlug } from "@/lib/run-slug";
import { readSessionToken, SESSION_COOKIE, sessionEmail, verifySessionToken } from "@/lib/session";
import { savedChiefPreference, tellChief } from "./model-server";
import { chiefSessions, chiefPane } from "@/lib/terminals";

import { chiefApi, type ChiefApi, type ChiefNow, type Viewer } from "./api";
import { atWorkApi, keptBlocks, type AtWorkApi, type KeptBlocks } from "./at-work-api";
import { chiefStateOf } from "./at-work-core";
import { ingestWorkLine, newWorkParse, type WorkParse } from "./at-work-parse";
import { attachApi, type AttachApi } from "./attach-api";
import { ATTACH_LIMITS, partBytesOf, type AttachmentView } from "./attach-core";
import { attachRootOf, ensureStore, freeBytes } from "./attach-disk";
import * as attach from "./attach-store";
import { makeRoom, sweepAttachments, type RoomStore } from "./attach-sweep";
import { chatApi, type ChatApi } from "./chat-api";
import { threadView } from "./chat-core";
import * as chat from "./chat-store";
import { COS_CLI, DELIVERY } from "./core";
import { ChiefDelivery } from "./delivery";
import { askMuse, dailyCap, doingOn, readMuseAccess } from "./doing-muse";
import { DoingRefresher } from "./doing-run";
import * as doing from "./doing-store";
import { gitCache, projectGit } from "./git-glance";
import { projectPanelRows } from "./panel";
import { panelApi, type PanelApi } from "./panel-api";
import { staffTermApi, type StaffTermApi } from "./staff-term-api";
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
  __chiefDoing?: { refresher: DoingRefresher; timer: NodeJS.Timeout | null; started: boolean };
  __chiefStaffTerm?: ReturnType<typeof termReader>;
  __chiefAtWork?: { reader: ReturnType<typeof tailReader<WorkParse>>; kept: KeptBlocks };
};

/** Every 10 s, a sweep when anything waits: never throws, never holds the process up. */
export function startChiefSweeper(): void {
  if (g.__chiefSweeper || process.env.CHIEF_DECISIONS === "off") return;
  const delivery = new ChiefDelivery({
    db,
    findChief: async () => chiefOf(await chiefSessions()),
    type: (_, line) => tellChief(line),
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

// ─── What the working threads are doing now (doing-*.ts) ────────────────────

/** The one refresher of this process: its page reads say an admin is looking; its tick, where started, asks Muse. */
function chiefDoing(): NonNullable<typeof g.__chiefDoing> {
  g.__chiefDoing ??= {
    timer: null,
    started: false,
    refresher: new DoingRefresher({
      store: {
        working: async () =>
          (await chat.listThreads(db)).filter((f) => threadView(f) === "working").map((f) => ({ id: f.id, title: f.title, summary: f.summary, project: f.project })),
        rows: (ids) => doing.doingRows(db, ids),
        noteSeen: (id, hash) => doing.noteSeen(db, id, hash),
        staff: () => chat.teamWorkers(db),
        chiefLatest: (id) => doing.chiefLatest(db, id),
        claim: (id, hash) => doing.claimDoing(db, id, hash),
        reserve: (daily) => doing.reserveCall(db, daily),
        today: async () => (await doing.callsToday(db)).calls,
        record: (id, r) => doing.recordDoing(db, id, r),
      },
      team: chiefTeam,
      access: () => readMuseAccess(),
      ask: (prompt, job) => askMuse(prompt, { job }),
      secret: (text) => SECRET_PATTERNS.some(([rx]) => rx.test(text)),
      on: doingOn(),
      daily: dailyCap(),
      log: (line) => console.warn(line),
    }),
  };
  return g.__chiefDoing;
}

/** A tick soon (the refresher's, where it is started in this process). */
let kickDoing: () => void = () => {};

/**
 * Every 30 s, the working threads' lines that are due (doing-core.ts planCalls: an admin looking in the last 10
 * minutes, the material changed, 3 minutes per thread, 4 calls a minute, CHIEF_DOING_DAILY a day), one Muse call after
 * another, never in a request. The live admin's (CHIEF_DOING_ON_DEV=1 for a test instance; CHIEF_DOING=off, or no
 * tools/muse settings, asks nothing: the page then shows the latest staff line).
 */
export function startChiefDoing(): void {
  const s = chiefDoing();
  if (s.started) return;
  s.started = true;
  if (!doingOn()) {
    console.log("[chief] working threads' lines: Muse is not asked (CHIEF_DOING=off, or tools/muse isn't set up): the latest staff line shows");
    return;
  }
  let quiet = false;
  const loop = () => {
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
    void s.refresher
      .tick()
      .then(
        (r) => {
          if (r.asked.length) console.log(`[chief] working threads' lines asked of Muse: ${r.asked.map((id) => `T-${id}`).join(", ")}`);
          quiet = false;
        },
        (e) => {
          const words = e instanceof Error ? e.message : String(e);
          // (said once, not every 30 s, while the migration hasn't run)
          if (!quiet) console.warn(`[chief] working threads' lines: ${words}`);
          quiet = e instanceof doing.DoingNotReady;
        },
      )
      .finally(() => {
        // (one timer at a time: a kick while it asked is replaced by the next tick)
        if (s.timer) clearTimeout(s.timer);
        s.timer = setTimeout(loop, 30_000);
        s.timer.unref();
      });
  };
  s.timer = setTimeout(loop, 10_000);
  s.timer.unref();
  // (an admin opening the page after a while: the first tick a couple of seconds later, outside the request)
  kickDoing = () => {
    if (s.timer) clearTimeout(s.timer);
    s.timer = setTimeout(loop, 2_000);
    s.timer.unref();
  };
  console.log("[chief] working threads' lines: Muse asked while an admin has the page open");
}

/** The chat's read: an admin's says the page is open; the lines as kept (never a call). */
async function doingFor(threads: Parameters<DoingRefresher["views"]>[0], me: Viewer) {
  const s = chiefDoing();
  if (me.admin && s.refresher.viewed()) kickDoing();
  return s.refresher.views(threads);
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

export function refreshChief() {
  delete g.__chiefNow;
  delete g.__chiefTeam;
  delete g.__chiefTerms;
  kickChiefSweeper();
}

/** The chief's terminal and what its pane shows, asked at most every 3 s whoever looks (also the Claude connector's). */
export function chiefNow(): Promise<ChiefNow> {
  const c = g.__chiefNow;
  if (c && Date.now() - c.at < 3_000) return c.value;
  const value = (async (): Promise<ChiefNow> => {
    const name = chiefOf(await chiefSessions());
    const preference = await savedChiefPreference();
    if (!name) return { name: null, status: null, ...preference };
    const pane = await chiefPane(name).catch(() => null);
    return { name, status: pane?.status ?? null, ...preference, fullAccess: pane?.fullAccess ?? false, selectedModel: pane?.selected ?? null };
  })().catch(() => ({ name: null, status: null }));
  g.__chiefNow = { at: Date.now(), value };
  return value;
}

/**
 * The chief's sub-agents, as a staffer's details and the sidebar's Chief of Staff row read them (lib/agent-team.ts: its
 * terminal's Claude session, then that session's agent transcripts), kept 10 s whoever looks (also the Claude
 * connector's). Never its screen.
 */
export function chiefTeam(): Promise<TeamSource> {
  const c = g.__chiefTeam;
  if (c && Date.now() - c.at < 10_000) return c.value;
  const value = (async (): Promise<TeamSource> => {
    const name = chiefOf(await chiefSessions());
    if (!name) return { known: false, why: "There's no Chief of Staff terminal." };
    if ((await chiefNow()).status?.startsWith("codex-")) return { known: true, terminal: name, agents: [] };
    const session = await sessionOfTerminal(name);
    if (!session) return { known: false, why: `The Claude session in "${name}" wasn't found (not running Claude, or not started from this admin).` };
    // (a session that never started an agent has no folder of them: none, known)
    const team = await getTeam(session);
    return { known: true, terminal: name, session, agents: (team?.agents ?? []).map((a) => ({ id: a.id, title: a.title, role: a.role, family: a.family, model: a.model, state: a.state, startedAt: a.startedAt, lastAt: a.lastAt, doing: a.doing })) };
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
      setProject: (id, project, by) => chat.setThreadProject(db, id, project, by),
      ticketProject: (ticket) => chat.ticketProject(db, ticket),
    },
    who: viewerOfRequest,
    chief: async () => {
      const chief = await chiefNow();
      if (!chief.name || !chief.status?.startsWith("claude")) return chief;
      const session = await sessionOfTerminal(chief.name).catch(() => null);
      const model = session ? await chiefModel(db, session).catch(() => null) : null;
      return { ...chief, model };
    },
    posted: kickChiefSweeper,
    team: chiefTeam,
    terminals: terminalsNow,
    // (the Claude connector's voice focus, for its owner's page only: src/lib/mcp/voice.ts)
    voice: chiefVoice,
    // (what the working threads are doing now: Muse's line, else the latest staff line; doing-run.ts)
    doing: doingFor,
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

export function refreshPanelGit() {
  delete g.__chiefGit;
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

/**
 * The handlers of /api/chief/staff-terminal (src/app/api/chief/staff-terminal): the project panel's staff terminal, a
 * thread's staff and the steps of the one picked, read from its transcript's tail (agent-term.ts).
 */
export function staffTermRoutes(): StaffTermApi {
  const reader = (g.__chiefStaffTerm ??= termReader(agentFileOf));
  return staffTermApi({
    who: viewerOfRequest,
    threadExists: async (id) => (await chat.getThread(db, id)) !== null,
    workers: () => chat.teamWorkers(db),
    team: chiefTeam,
    term: (session, agent, cursor) => reader.read(session, agent, cursor),
  });
}

/**
 * The handlers of /api/chief/at-work (src/app/api/chief/at-work): the "at work" blocks under a stream's people's
 * messages, from the chief's own transcript (its Claude session's `<session>.jsonl`, sessionFileOf), read from its
 * last 8 MB by the staff terminal's reader with its own parse (at-work-parse.ts), then only what was appended.
 */
export function atWorkRoutes(): AtWorkApi {
  const s = (g.__chiefAtWork ??= {
    reader: tailReader<WorkParse>(async (session) => sessionFileOf(session), { fresh: newWorkParse, line: ingestWorkLine }, { kept: 4, tail: 8 * 1024 * 1024 }),
    kept: keptBlocks(),
  });
  return atWorkApi({
    who: viewerOfRequest,
    threadExists: async (id) => (await chat.getThread(db, id)) !== null,
    messages: (threadId) => chat.toldMessages(db, threadId),
    chief: async () => {
      const [team, now] = await Promise.all([chiefTeam(), chiefNow()]);
      if (now.status?.startsWith("codex-")) return { session: null, state: null, why: "The chief runs Codex now: its steps aren't in a transcript the admin reads." };
      if (!team.known) return { session: null, state: null, why: team.why };
      return { session: team.session ?? null, state: chiefStateOf(now.status), why: team.session ? null : "The chief's Claude session wasn't found." };
    },
    read: (session) => s.reader.get(session, "main"),
    kept: s.kept,
  });
}

/** Settings → Users: each user's role, or null before migration 0044. */
export const usersChiefRoles = () => usersRoles(db);
/** Settings → Users: set one (the action checks the one setting it is an admin). */
export const setChiefRole = (id: number, role: Role) => setUserRole(db, id, role);
