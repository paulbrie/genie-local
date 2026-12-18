import "server-only";

import { db } from "@/db";
import { chiefOf } from "@/lib/chief-of-staff";
import { readSessionToken, SESSION_COOKIE, sessionEmail, verifySessionToken } from "@/lib/session";
import { sendBrief } from "@/lib/task-delegate";
import { chiefSessions, paneStatus } from "@/lib/terminals";

import { chiefApi, type ChiefApi, type ChiefNow, type Viewer } from "./api";
import { COS_CLI, DELIVERY } from "./core";
import { ChiefDelivery } from "./delivery";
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
  type Role,
} from "./store";

// The Chief of Staff's decisions in the app: the page's handlers on the app's database, who is signed in and whether
// they're an admin, the chief's terminal, and the sweeper that tells the chief of answers (the live admin's,
// src/instrumentation.ts, or CHIEF_ON_DEV=1; CHIEF_DECISIONS=off stops it). See AGENTS.md "Chief of Staff page".

type State = { delivery: ChiefDelivery; timer: NodeJS.Timeout | null; run: () => void };
const g = globalThis as unknown as { __chiefSweeper?: State; __chiefNow?: { at: number; value: Promise<ChiefNow> } };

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
      .then(() => {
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

/** The chief's terminal and what its pane shows, asked at most every 3 s whoever looks. */
function chiefNow(): Promise<ChiefNow> {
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
    },
    who: viewerOfRequest,
    chief: chiefNow,
    answered: kickChiefSweeper,
  });
}

/** Settings → Users: each user's role, or null before migration 0044. */
export const usersChiefRoles = () => usersRoles(db);
/** Settings → Users: set one (the action checks the one setting it is an admin). */
export const setChiefRole = (id: number, role: Role) => setUserRole(db, id, role);
