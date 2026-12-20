import { staffTermRoutes } from "@/lib/chief";

export const dynamic = "force-dynamic";

/** The project panel's staff terminal: a thread's staff and what the one picked did lately; read only (src/lib/chief/staff-term-api.ts). */
export const GET = (req: Request) => staffTermRoutes().get(req);
