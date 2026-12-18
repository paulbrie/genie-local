import "server-only";

import os from "node:os";

import { db } from "@/db";
import { chiefOf } from "@/lib/chief-of-staff";
import { RateLimiter } from "@/lib/portal/core";
import { sendBrief } from "@/lib/task-delegate";
import { chiefSessions } from "@/lib/terminals";

import { PEER_CLI } from "./core";
import { peerFilesApi, type PeerFilesApi } from "./files";
import { FILE_LIMITS, partSizesOf, quarantineRootOf } from "./files-core";
import { PeerFilesSweeper } from "./files-sweep";
import { filesStoreOn } from "./files-store";
import { keyByPublicId, touchKey } from "./store";

// Peers' file transfers in the app: the handlers of /api/peer/files on the app's database and quarantine, and the
// sweeper (expiry, removal, telling the chief), the live admin's (src/instrumentation.ts, with the peers' own: PEERS_ON_DEV=1
// for a test instance, PEERS=off for none). The quarantine is PEER_FILES_DIR, else ~/.local/share/spiridush/peer-files.
// See AGENTS.md "Peers".

type State = { sweeper: PeerFilesSweeper; timer: NodeJS.Timeout | null; run: () => void };
const g = globalThis as unknown as {
  __peerFilesSweeper?: State;
  __peerFileLimiters?: { parts: RateLimiter; announces: RateLimiter; reads: RateLimiter; badAuth: RateLimiter; peerReads: RateLimiter };
};

/** The quarantine's folder. */
export const quarantineRoot = () => quarantineRootOf(process.env, os.homedir());

/** Folders the quarantine may not be in nor hold: the repository (and so every project), the projects, the admin's own. */
const forbidden = () => [process.env.ADMIN_REPO || "/opt/project", process.env.PROJECTS_ROOT || "/opt/project/projects", process.cwd()];

/** Every minute, a sweep: never throws, never holds the process up. */
export function startPeerFilesSweeper(): void {
  if (g.__peerFilesSweeper || process.env.PEERS === "off") return;
  const sweeper = new PeerFilesSweeper({
    store: filesStoreOn(db),
    root: quarantineRoot(),
    findChief: async () => chiefOf(await chiefSessions()),
    type: (terminal, line) => sendBrief(terminal, line),
    cli: process.env.PEER_CLI || PEER_CLI,
    log: (line) => console.warn(line),
  });
  const state: State = { sweeper, timer: null, run: () => {} };
  let notReady = false;
  state.run = () => {
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    void sweeper
      .sweep()
      .then(
        () => (notReady = false),
        (e) => {
          const words = e instanceof Error ? e.message : String(e);
          // (said once, not every minute, while the migration hasn't run)
          if (!notReady || !/not ready/i.test(words)) console.warn(`[peers] files sweep: ${words}`);
          notReady = /not ready/i.test(words);
        },
      )
      .then(() => {
        state.timer = setTimeout(state.run, FILE_LIMITS.sweepMs);
        state.timer.unref();
      });
  };
  g.__peerFilesSweeper = state;
  state.timer = setTimeout(state.run, 8_000);
  state.timer.unref();
  console.log("[peers] files sweeper started");
}

/** A file was received: sweep now, if this process sweeps (otherwise the live admin's sweep finds it within a minute). */
export function kickPeerFilesSweeper(): void {
  g.__peerFilesSweeper?.run();
}

// (limiters of their own: the peers' in ./index.ts are that module's; failed attempts are counted apart on these routes)
const limiters = () =>
  (g.__peerFileLimiters ??= { parts: new RateLimiter(), announces: new RateLimiter(), reads: new RateLimiter(), badAuth: new RateLimiter(), peerReads: new RateLimiter() });

/** The handlers of /api/peer/files (src/app/api/peer/files). */
export function peerFileRoutes(): PeerFilesApi {
  const l = limiters();
  return peerFilesApi({
    store: {
      keyByPublicId: (publicId: string) => keyByPublicId(db, publicId),
      touchKey: (id: number) => touchKey(db, id),
      postPeerMessage: () => Promise.reject(new Error("not here")),
      peerThread: () => Promise.reject(new Error("not here")),
    },
    limiters: { reads: l.peerReads, badAuth: l.badAuth },
    basePath: process.env.APP_BASE_PATH ?? "/admin",
    files: filesStoreOn(db),
    fileLimiters: { parts: l.parts, announces: l.announces, reads: l.reads },
    root: quarantineRoot(),
    forbidden: forbidden(),
    sizes: partSizesOf(),
    received: kickPeerFilesSweeper,
  });
}
