import { peerRoutes } from "@/lib/peers";
import { peerFileRoutes } from "@/lib/peers/files-app";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** A transfer of the key's (src/lib/peers/files.ts): GET its state and the parts missing; DELETE drops it, not once accepted. */
export const GET = async (req: Request, { params }: Ctx) => peerFileRoutes().state(req, (await params).id);
export const DELETE = async (req: Request, { params }: Ctx) => peerFileRoutes().remove(req, (await params).id);

const notFound = (req: Request) => peerRoutes().notFound(req);
export { notFound as POST, notFound as PUT, notFound as PATCH, notFound as OPTIONS };
