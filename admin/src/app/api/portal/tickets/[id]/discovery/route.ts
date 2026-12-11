import { revalidatePath } from "next/cache";
import { z } from "zod";

import { filedBy } from "@/lib/portal/core";
import { audit, PortalError, portalSession } from "@/lib/portal/db";
import { discoveryOf, skipDiscovery } from "@/lib/portal/discovery";
import { portalRoute, portalTask, ticketId } from "@/lib/portal/tickets";

export const dynamic = "force-dynamic";

const schema = z.object({ action: z.literal("skip") });

/**
 * The planning conversation on a request (src/lib/portal/discovery.ts), from the person who filed it: `skip` has
 * it built as written, no more questions (the answers themselves are ordinary comments on the ticket).
 */
export const POST = (req: Request, { params }: { params: Promise<{ id: string }> }) =>
  portalRoute(async () => {
    const s = await portalSession(req, "ticket");
    const task = await portalTask(s, ticketId((await params).id));
    const parsed = schema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) throw new PortalError(400, "Say what to do.");
    if (!filedBy(task.description, s.user.name)) throw new PortalError(403, "Only the person who filed a request can skip its planning.");
    const planning = await discoveryOf(task.id);
    if (!planning || !["asking", "ready"].includes(planning.stage)) throw new PortalError(409, "There is no planning to skip on this one.");
    await skipDiscovery(task.id, s.user.name);
    await audit(s, "skip", { taskId: task.id, detail: "planning skipped" });
    revalidatePath("/projects/[slug]", "layout");
    return { ok: true };
  });
