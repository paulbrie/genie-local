import { voiceRoutes } from "@/lib/voice";

export const dynamic = "force-dynamic";

/**
 * One of a voice call's tools, run by the owner's page with its session: the Claude connector's own tool functions
 * (src/lib/mcp/tools.ts toolRunner); a write in two steps, its read-back first, posted only with the confirmation
 * (src/lib/voice/api.ts).
 */
export const POST = (req: Request) => voiceRoutes().tool(req);
