import { peerRoutes } from "@/lib/peers";
import { peerFileRoutes } from "@/lib/peers/files-app";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; n: string }> };

/**
 * A part of a transfer (src/lib/peers/files.ts): PUT its raw bytes, the bytes from n × partSize, at most partSize
 * (X-Part-Sha256 optional); in any order, again to replace it.
 */
export const PUT = async (req: Request, { params }: Ctx) => {
  const { id, n } = await params;
  return peerFileRoutes().part(req, id, n);
};

const notFound = (req: Request) => peerRoutes().notFound(req);
export { notFound as GET, notFound as POST, notFound as PATCH, notFound as DELETE, notFound as OPTIONS };
