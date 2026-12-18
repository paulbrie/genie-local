import { frontierRoutes, peerRoutes } from "@/lib/peers";

export const dynamic = "force-dynamic";
// A battle can take an hour: 65 minutes (BATTLE_TIMEOUT_MS) and a margin. Read by deployment platforms only: the
// admin's own server (server.mjs) sets no time limit on an answer, so the proxies in front are what cut one silent too
// long (nginx's proxy_read_timeout, the platform's edge); X-Bridge-Wait: stream or async is how a peer outlasts them
// (AGENTS.md "Peers").
export const maxDuration = 3960;

type Ctx = { params: Promise<{ server: string; op: string }> };

/**
 * The frontier bridge (src/lib/peers/frontier.ts): exactly GET v1/status, POST v1/session, DELETE v1/session and
 * POST v1/battle on a worker (X-Bridge-Wait: plain, stream or async; Idempotency-Key with async), for a key with the
 * frontier scope, and GET v1/battle, the bridge's own: the key's async battles on that worker; anything else 404.
 */
const call = async (req: Request, { params }: Ctx) => {
  const { server, op } = await params;
  return frontierRoutes().call(req, server, op);
};
export { call as GET, call as POST, call as DELETE };

const notFound = (req: Request) => peerRoutes().notFound(req);
export { notFound as PUT, notFound as PATCH, notFound as OPTIONS };
