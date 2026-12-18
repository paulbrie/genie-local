import { chatRoutes } from "@/lib/chief";

export const dynamic = "force-dynamic";

/** The chat tab's data: the threads, the main chat's latest, the thread open (?thread=<n>) (src/lib/chief/chat-api.ts). */
export const GET = (req: Request) => chatRoutes().page(req);

/**
 * A message from whoever is signed in: `{ thread: <n> | null, body, clientKey? }` → 201 `{ message }`. Kept; the chief
 * is told by one fixed line in its terminal, never these words (src/lib/chief/delivery.ts).
 */
export const POST = (req: Request) => chatRoutes().post(req);
