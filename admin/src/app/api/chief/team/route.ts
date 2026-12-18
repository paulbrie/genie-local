import { chatRoutes } from "@/lib/chief";

export const dynamic = "force-dynamic";

/** The chief's team at a glance: its sub-agents active (workers, advisors) and its threads' workers, one entry each. */
export const GET = (req: Request) => chatRoutes().team(req);
