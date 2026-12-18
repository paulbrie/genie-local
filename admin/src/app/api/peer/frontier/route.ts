import { frontierRoutes, peerRoutes } from "@/lib/peers";

export const dynamic = "force-dynamic";

/** The frontier workers by name, each with its status or why it couldn't be read (a key with the frontier scope). */
export const GET = (req: Request) => frontierRoutes().pool(req);

const notFound = (req: Request) => peerRoutes().notFound(req);
export { notFound as POST, notFound as PUT, notFound as PATCH, notFound as DELETE, notFound as OPTIONS };
