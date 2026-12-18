import "server-only";

import { createHmac, randomBytes } from "node:crypto";

import { cookies } from "next/headers";

import { db } from "@/db";
import { viewerOf } from "@/lib/chief";
import { chiefOf } from "@/lib/chief-of-staff";
import { RateLimiter } from "@/lib/portal/core";
import { requireAdmin } from "@/lib/require-admin";
import { SESSION_COOKIE } from "@/lib/session";
import { sendBrief } from "@/lib/task-delegate";
import { chiefSessions } from "@/lib/terminals";

import { peerApi, type PeerApi } from "./api";
import { PEER_CLI, PEER_LIMITS } from "./core";
import { PeerDelivery } from "./delivery";
import { bridgeDir, frontierApi, readConfig, type FrontierApi } from "./frontier";
import { frontierAdmin, type FrontierAdmin } from "./frontier-admin";
import { FRONTIER_WAIT } from "./frontier-core";
import { FrontierJobs } from "./frontier-jobs";
import { changeKey, createFrontierKey, frontierDbState, recentFrontierEvents, recordFrontierEvent, type FrontierEvent } from "./frontier-store";
import { keyByPublicId, listKeys, PeerNotReady, peerThread, postPeerMessage, touchKey } from "./store";

// Peers in the app: the API's handlers on the app's database, and the sweeper that tells the chief (the live admin's,
// src/instrumentation.ts, or PEERS_ON_DEV=1; PEERS=off stops it). See AGENTS.md "Peers".

type State = { delivery: PeerDelivery; timer: NodeJS.Timeout | null; run: () => void };
const g = globalThis as unknown as {
  __peerSweeper?: State;
  __peerLimiters?: { reads: RateLimiter; badAuth: RateLimiter; frontier: RateLimiter };
  __frontierJobs?: FrontierJobs;
};

/** Every 30 s, a sweep: never throws, never holds the process up. */
export function startPeerSweeper(): void {
  if (g.__peerSweeper || process.env.PEERS === "off") return;
  const delivery = new PeerDelivery({
    db,
    findChief: async () => chiefOf(await chiefSessions()),
    type: (terminal, line) => sendBrief(terminal, line),
    cli: process.env.PEER_CLI || PEER_CLI,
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
          // (said once, not every 30 s, while the migration hasn't run)
          if (!notReady || !/not ready/i.test(words)) console.warn(`[peers] sweep: ${words}`);
          notReady = /not ready/i.test(words);
        },
      )
      .then(() => {
        state.timer = setTimeout(state.run, PEER_LIMITS.sweepMs);
        state.timer.unref();
      });
  };
  g.__peerSweeper = state;
  state.timer = setTimeout(state.run, 5_000);
  state.timer.unref();
  console.log("[peers] sweeper started");
}

/** A message came in: sweep now, if this process sweeps (otherwise the live admin's sweep finds it within 30 s). */
export function kickPeerSweeper(): void {
  g.__peerSweeper?.run();
}

const limiters = () => (g.__peerLimiters ??= { reads: new RateLimiter(), badAuth: new RateLimiter(), frontier: new RateLimiter() });

const deps = () => {
  const { reads, badAuth } = limiters();
  return {
    store: {
      keyByPublicId: (publicId: string) => keyByPublicId(db, publicId),
      touchKey: (id: number) => touchKey(db, id),
      postPeerMessage: (keyId: number, body: string, idem: string | null) => postPeerMessage(db, keyId, body, idem),
      peerThread: (keyId: number, after?: number) => peerThread(db, keyId, after),
    },
    limiters: { reads, badAuth },
    basePath: process.env.APP_BASE_PATH ?? "/admin",
    posted: kickPeerSweeper,
    // (a battle's limit as the Frontier page set it, for GET /api/peer)
    battleMinutes: async () => {
      const r = await readConfig();
      return r.state === "ok" ? r.config.bridge.battleMinutes : null;
    },
  };
};

let eventsNotReady = false;
/** The bridge's activity, for the Frontier page: never waited for; before migration 0045, said once and dropped. */
function recordEvent(e: FrontierEvent): void {
  recordFrontierEvent(db, e).then(
    () => (eventsNotReady = false),
    (err) => {
      if (err instanceof PeerNotReady) {
        if (!eventsNotReady) console.warn("[peers] frontier activity not kept: migration 0045 hasn't run");
        eventsNotReady = true;
      } else console.warn(`[peers] frontier activity: ${err instanceof Error ? err.message : String(err)}`);
    },
  );
}

/** The handlers of /api/peer (src/app/api/peer). */
export function peerRoutes(): PeerApi {
  return peerApi(deps());
}

/**
 * The async battles of this process, one store for every route (each is a bundle of its own). Their ids are signed
 * with a secret derived from APP_ENC_KEY, so after a restart a job of the process before reads "lost" to its key;
 * without APP_ENC_KEY, a secret of this process's (such a job is then a 404). Finished ones are swept every minute.
 */
function jobs(): FrontierJobs {
  if (!g.__frontierJobs) {
    const enc = process.env.APP_ENC_KEY;
    const secret = enc ? createHmac("sha256", enc).update("frontier-bridge-jobs").digest() : randomBytes(32);
    const store = new FrontierJobs({ secret });
    setInterval(() => store.prune(), 60_000).unref();
    g.__frontierJobs = store;
  }
  return g.__frontierJobs;
}

/** A test instance's shorter heartbeat (FRONTIER_HEARTBEAT_MS, 1 to 15 s), to try it behind a proxy cutting at 5 s. */
function heartbeatMs(): number | undefined {
  const v = Number(process.env.FRONTIER_HEARTBEAT_MS);
  return Number.isInteger(v) && v >= 1000 && v <= FRONTIER_WAIT.heartbeatMs ? v : undefined;
}

/** The frontier bridge's handlers (src/app/api/peer/frontier), for keys with the frontier scope. */
export function frontierRoutes(): FrontierApi {
  return frontierApi({ ...deps(), frontierLimiter: limiters().frontier, jobs: jobs(), heartbeatMs: heartbeatMs(), record: recordEvent });
}

/**
 * Who is on the Frontier page (and the Agent to Agent page, src/app/agent-to-agent): an admin of this server (the
 * shared login, or a user whose role is admin: Settings → Users, migration 0044; before it, every user), by the name
 * its activity is recorded under. Anyone else, a member included, is refused: the page hands out keys to the workers
 * and replaces the bridge's certificates.
 */
export async function frontierViewer(): Promise<{ admin: boolean; name: string } | null> {
  await requireAdmin();
  const me = await viewerOf((await cookies()).get(SESSION_COOKIE)?.value ?? null);
  return me ? { admin: me.admin, name: me.name } : null;
}

async function frontierAdminName(): Promise<string> {
  const me = await frontierViewer();
  if (!me?.admin) throw new Error("Only an admin of this server uses the Frontier page.");
  return me.name;
}

/** The Frontier page's reads and changes (src/app/frontier), each for an admin of the server only (frontierViewer). */
export function frontierPage(): FrontierAdmin {
  return frontierAdmin({
    who: frontierAdminName,
    dir: bridgeDir,
    keys: {
      state: () => frontierDbState(db),
      list: () => listKeys(db),
      create: (input) => createFrontierKey(db, input),
      change: (id, c) => changeKey(db, id, c),
      events: (limit) => recentFrontierEvents(db, limit),
    },
  });
}
