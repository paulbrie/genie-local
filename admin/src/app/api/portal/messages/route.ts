import { z } from "zod";

import { audit, PortalError, portalSession } from "@/lib/portal/db";
import { portalThread, sendPortalMessage } from "@/lib/portal/messages";
import { portalRoute } from "@/lib/portal/tickets";

export const dynamic = "force-dynamic";

/** The conversation with someone on the project (`?with=<id>`); reading it marks their messages read. */
export const GET = (req: Request) =>
  portalRoute(async () => {
    const s = await portalSession(req, "view");
    const withId = Number(new URL(req.url).searchParams.get("with"));
    if (!Number.isInteger(withId) || withId <= 0) throw new PortalError(404, "No such person on this project.");
    return await portalThread(s, withId);
  });

const schema = z.object({ to: z.number().int().positive(), body: z.string().trim().min(1).max(2000) });

/** A message to someone on the project: `{ to, body }`. The audit log says to whom, never what. */
export const POST = (req: Request) =>
  portalRoute(async () => {
    const s = await portalSession(req, "message");
    const parsed = schema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) throw new PortalError(400, "Write something (2000 characters at most).");
    const sent = await sendPortalMessage(s, parsed.data.to, parsed.data.body.replace(/\r\n?/g, "\n"));
    await audit(s, "message", { detail: sent.to.name });
    return { id: sent.id };
  });
