import { chiefRoutes } from "@/lib/chief";

export const dynamic = "force-dynamic";

/** The Chief of Staff page's data: its decisions, the last outcomes, the chief's terminal now (src/lib/chief/api.ts). */
export const GET = (req: Request) => chiefRoutes().page(req);
