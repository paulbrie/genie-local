import { armataRoutes, peerRoutes } from "@/lib/peers";

export const dynamic = "force-dynamic";
// A battle's limit is armata.json's, 30 minutes unless set and 240 at most: this covers the most, with a margin. Read by
// deployment platforms only, as the frontier bridge's (the admin's own server sets no limit on an answer; the proxies in
// front decide, and X-Bridge-Wait: stream or async outlasts them; AGENTS.md "Peers").
export const maxDuration = 14460;

type Ctx = { params: Promise<{ server: string; op: string }> };

/**
 * The Armata bridge (src/lib/peers/armata.ts): exactly GET v1/status and POST v1/battle on a worker (stateless;
 * X-Bridge-Wait: plain, stream or async; Idempotency-Key with async), for a key with the armata scope and a grant naming
 * the worker, and GET v1/battle, the bridge's own: the key's async battles on that worker; anything else 404.
 */
const call = async (req: Request, { params }: Ctx) => {
  const { server, op } = await params;
  return armataRoutes().call(req, server, op);
};
export { call as GET, call as POST };

const notFound = (req: Request) => peerRoutes().notFound(req);
export { notFound as PUT, notFound as PATCH, notFound as DELETE, notFound as OPTIONS };
