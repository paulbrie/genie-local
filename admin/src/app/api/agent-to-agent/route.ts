import { agentToAgentRoutes } from "@/lib/peers/threads-app";

export const dynamic = "force-dynamic";

/**
 * The Agent to Agent page's reads (src/lib/peers/threads-api.ts), an admin session only: the outside agents with their
 * threads' counts; `?view=activity` the latest messages across threads; `?view=badge` the sidebar's count.
 */
export const GET = (req: Request) => agentToAgentRoutes().list(req);
