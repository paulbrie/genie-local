import { chatRoutes } from "@/lib/chief";

export const dynamic = "force-dynamic";

/** Threads by their titles' words, closed ones too: `?q=` → `{ threads }`. */
export const GET = (req: Request) => chatRoutes().search(req);

/** A thread opened on the page: `{ title, body?, fromMessage?, note? }` (a first message, or a main-chat message split off). */
export const POST = (req: Request) => chatRoutes().create(req);
