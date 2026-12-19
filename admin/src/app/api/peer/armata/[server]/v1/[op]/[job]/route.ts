import { armataRoutes, peerRoutes } from "@/lib/peers";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ server: string; op: string; job: string }> };

/**
 * An async Armata battle of the key's (X-Bridge-Wait: async, src/lib/peers/armata.ts): exactly GET v1/battle/<job>; any
 * other op or method 404. 202 while it runs, 200 with its outcome, "lost" or "expired".
 */
export const GET = async (req: Request, { params }: Ctx) => {
  const { server, op, job } = await params;
  return armataRoutes().job(req, server, op, job);
};

const notFound = (req: Request) => peerRoutes().notFound(req);
export { notFound as POST, notFound as PUT, notFound as PATCH, notFound as DELETE, notFound as OPTIONS };
