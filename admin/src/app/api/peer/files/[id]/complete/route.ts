import { peerRoutes } from "@/lib/peers";
import { peerFileRoutes } from "@/lib/peers/files-app";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** POST: every part there, the size and SHA-256 checked: 200 received, or 422 and the bytes discarded (src/lib/peers/files.ts). */
export const POST = async (req: Request, { params }: Ctx) => peerFileRoutes().complete(req, (await params).id);

const notFound = (req: Request) => peerRoutes().notFound(req);
export { notFound as GET, notFound as PUT, notFound as PATCH, notFound as DELETE, notFound as OPTIONS };
