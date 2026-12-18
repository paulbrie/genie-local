import { peerRoutes } from "@/lib/peers";

export const dynamic = "force-dynamic";

/**
 * Agent to agent (src/lib/peers): an outside agent's API key (X-Api-Key or Bearer, never a cookie; the proxy lets
 * /api/peer past the session and origin checks, proxy-rules.ts). GET: who the key is, what it may do, the limits.
 */
export const GET = (req: Request) => peerRoutes().about(req);

const notFound = (req: Request) => peerRoutes().notFound(req);
export { notFound as POST, notFound as PUT, notFound as PATCH, notFound as DELETE, notFound as OPTIONS };
