import { peerRoutes } from "@/lib/peers";
import { peerFileRoutes } from "@/lib/peers/files-app";

export const dynamic = "force-dynamic";

/**
 * Files sent to this server by an outside agent with the files scope (src/lib/peers/files.ts). GET: the key's
 * transfers. POST {name, size, sha256, note?, partSize?}: announces one → 201 {id, partSize, parts, expires}.
 */
export const GET = (req: Request) => peerFileRoutes().list(req);
export const POST = (req: Request) => peerFileRoutes().announce(req);

const notFound = (req: Request) => peerRoutes().notFound(req);
export { notFound as PUT, notFound as PATCH, notFound as DELETE, notFound as OPTIONS };
