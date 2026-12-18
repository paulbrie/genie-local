import { chiefRoutes } from "@/lib/chief";

export const dynamic = "force-dynamic";

/** How many decisions wait for an answer (open, not put off): the sidebar's badge. */
export const GET = (req: Request) => chiefRoutes().count(req);
