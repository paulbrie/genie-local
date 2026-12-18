import { chiefRoutes } from "@/lib/chief";

export const dynamic = "force-dynamic";

/**
 * Answers, questions and "later"s from the page: `{ via: "card" | "batch" | "all", items, tzOffset? }` → `{ results }`.
 * An admin of the server's only (403 otherwise); the first answer to a decision wins (src/lib/chief/api.ts).
 */
export const POST = (req: Request) => chiefRoutes().answer(req);
