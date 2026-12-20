import { usageRoutes } from "@/lib/usage";

export const dynamic = "force-dynamic";

/** Today's tokens (UTC), all sources: the Chief of Staff page's header (admins only). */
export const GET = (req: Request) => usageRoutes().total(req);
