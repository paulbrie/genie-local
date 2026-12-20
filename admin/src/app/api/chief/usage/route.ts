import { usageRoutes } from "@/lib/usage";

export const dynamic = "force-dynamic";

/** The Usage tab: tokens by model, by thread and by project, today, the last 7 days and since the start (admins only). */
export const GET = (req: Request) => usageRoutes().usage(req);
