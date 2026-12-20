import { panelRoutes } from "@/lib/chief";

export const dynamic = "force-dynamic";

/** The project panel beside a thread: the project, its tickets and its git; read only (src/lib/chief/panel-api.ts). */
export const GET = (req: Request) => panelRoutes().get(req);
