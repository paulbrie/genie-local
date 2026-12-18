import { chatRoutes } from "@/lib/chief";

export const dynamic = "force-dynamic";

/** The tickets not done of the projects the person signed in starred, grouped by project; read only. */
export const GET = (req: Request) => chatRoutes().tickets(req);
