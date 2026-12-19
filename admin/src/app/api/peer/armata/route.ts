import { armataRoutes, peerRoutes } from "@/lib/peers";

export const dynamic = "force-dynamic";

/** The Armata battle workers a key may use, by name, each with its status or why it couldn't be read (the armata scope). */
export const GET = (req: Request) => armataRoutes().pool(req);

const notFound = (req: Request) => peerRoutes().notFound(req);
export { notFound as POST, notFound as PUT, notFound as PATCH, notFound as DELETE, notFound as OPTIONS };
