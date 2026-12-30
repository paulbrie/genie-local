import { atWorkRoutes } from "@/lib/chief";

export const dynamic = "force-dynamic";

/** The "at work" blocks under a stream's people's messages: what the chief did on each; read only (src/lib/chief/at-work-api.ts). */
export const GET = (req: Request) => atWorkRoutes().get(req);
