import "server-only";

import { db } from "@/db";
import { viewerOfRequest } from "@/lib/chief";

import { revokeKey, setPaused, keyByName } from "./store";
import { activity, agentById, agents, searchThread, threadPage, threadSince, unansweredTotal } from "./threads";
import { threadsApi, type ThreadsApi } from "./threads-api";

// Agent to Agent in the app: the owner's page's handlers (threads-api.ts) on the app's database, each checking that the
// session is an admin of the server (viewerOfRequest, as /api/chief: the shared login, or a user whose role is admin)
// (src/app/api/agent-to-agent). See AGENTS.md "Peers".

export function agentToAgentRoutes(): ThreadsApi {
  return threadsApi({
    viewer: viewerOfRequest,
    store: {
      agents: () => agents(db),
      agentById: (id) => agentById(db, id),
      unansweredTotal: () => unansweredTotal(db),
      threadPage: (id, opts) => threadPage(db, id, opts),
      threadSince: (id, from) => threadSince(db, id, from),
      searchThread: (id, q) => searchThread(db, id, q),
      activity: (opts) => activity(db, opts),
      liveKeyId: async (name) => {
        const k = await keyByName(db, name);
        return k && !k.revokedAt ? k.id : null;
      },
      setPaused: (name, paused) => setPaused(db, name, paused),
      revokeKey: (name) => revokeKey(db, name),
    },
    log: (line) => console.log(line),
  });
}
