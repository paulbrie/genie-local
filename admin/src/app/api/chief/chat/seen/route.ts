import { chatRoutes } from "@/lib/chief";

export const dynamic = "force-dynamic";

/** The person signed in looked at a thread now (`{ thread: <n> | null }`, null: the main chat): the rail's dots. */
export const POST = (req: Request) => chatRoutes().seen(req);
