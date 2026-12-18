import { peerRoutes } from "@/lib/peers";

export const dynamic = "force-dynamic";

/** The key's own thread with the Chief of Staff, both sides, after `?after=<id>` (src/lib/peers/api.ts). */
export const GET = (req: Request) => peerRoutes().thread(req);

/** A message to the Chief of Staff: `{ body, idempotencyKey? }` → 201 `{ message }`; it is told in its terminal. */
export const POST = (req: Request) => peerRoutes().post(req);

const notFound = (req: Request) => peerRoutes().notFound(req);
export { notFound as PUT, notFound as PATCH, notFound as DELETE, notFound as OPTIONS };
