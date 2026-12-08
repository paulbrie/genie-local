import { portalSession } from "@/lib/portal/db";
import { portalRoute, portalTicket, ticketId } from "@/lib/portal/tickets";

export const dynamic = "force-dynamic";

/** One request with its conversation and files. */
export const GET = (req: Request, { params }: { params: Promise<{ id: string }> }) =>
  portalRoute(async () => {
    const s = await portalSession(req, "view");
    return { ticket: await portalTicket(s, ticketId((await params).id)) };
  });
