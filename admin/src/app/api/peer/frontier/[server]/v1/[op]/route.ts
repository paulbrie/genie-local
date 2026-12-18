import { frontierRoutes, peerRoutes } from "@/lib/peers";

export const dynamic = "force-dynamic";
// A battle can take minutes. Read by deployment platforms only: the admin's own server (server.mjs) sets no time limit
// on an answer, so nginx's proxy_read_timeout in front is what can cut one (AGENTS.md "Peers").
export const maxDuration = 900;

type Ctx = { params: Promise<{ server: string; op: string }> };

/**
 * The frontier bridge (src/lib/peers/frontier.ts): exactly GET v1/status, POST v1/session, DELETE v1/session and
 * POST v1/battle on a worker, for a key with the frontier scope; anything else 404.
 */
const call = async (req: Request, { params }: Ctx) => {
  const { server, op } = await params;
  return frontierRoutes().call(req, server, op);
};
export { call as GET, call as POST, call as DELETE };

const notFound = (req: Request) => peerRoutes().notFound(req);
export { notFound as PUT, notFound as PATCH, notFound as OPTIONS };
