import { chatRoutes } from "@/lib/chief";

export const dynamic = "force-dynamic";

/** An earlier page of a stream: `?thread=<n>|main&before=<message id>` → `{ messages, hasMore }`. */
export const GET = (req: Request) => chatRoutes().older(req);
