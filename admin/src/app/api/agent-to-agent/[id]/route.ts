import { agentToAgentRoutes } from "@/lib/peers/threads-app";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** One outside agent and its thread: the latest page, `?before=<id>` older, `?from=<id>` a poll, `?q=` a search. Admin session only. */
export const GET = async (req: Request, { params }: Ctx) => agentToAgentRoutes().thread(req, (await params).id);

/** `{ action: "pause" | "resume" | "revoke" }` on its key (store.ts's own functions). Admin session only. */
export const POST = async (req: Request, { params }: Ctx) => agentToAgentRoutes().act(req, (await params).id);
