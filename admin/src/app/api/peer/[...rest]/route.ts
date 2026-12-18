import { peerRoutes } from "@/lib/peers";

export const dynamic = "force-dynamic";

/** Anything else under /api/peer: 401 without a valid key, else a JSON 404 (src/lib/peers/api.ts). */
const notFound = (req: Request) => peerRoutes().notFound(req);
export { notFound as GET, notFound as POST, notFound as PUT, notFound as PATCH, notFound as DELETE, notFound as OPTIONS };
