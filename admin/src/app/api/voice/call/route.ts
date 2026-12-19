import { voiceRoutes } from "@/lib/voice";

export const dynamic = "force-dynamic";

/**
 * The voice call in the admin (src/lib/voice, AGENTS.md "The voice call in the admin"): GET, whether the owner can call
 * now (404 while voice calls are off, 403 for anyone but the Claude connector's owner); POST, a new call (one at a time).
 */
export const GET = (req: Request) => voiceRoutes().status(req);
export const POST = (req: Request) => voiceRoutes().start(req);
