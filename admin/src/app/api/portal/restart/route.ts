import { revalidatePath } from "next/cache";
import { z } from "zod";

import { audit, PortalError, portalSession } from "@/lib/portal/db";
import { restartTestVersion } from "@/lib/portal/restart";
import { portalRoute } from "@/lib/portal/tickets";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ app: z.string().max(200).optional() });

/**
 * Restart the project's test version (restart.ts): `{ app }` names it (its slug, from me.links.restart) when the
 * project has several; `{}` when one. Where the owner turned it on, for the people who can file requests.
 */
export const POST = (req: Request) =>
  portalRoute(async () => {
    const s = await portalSession(req, "restart");
    const parsed = bodySchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) throw new PortalError(400, "That request isn't right.");
    const done = await restartTestVersion(s, parsed.data.app ?? null);
    await audit(s, "restart", { detail: done.name });
    revalidatePath("/projects/[slug]", "layout");
    return { ok: true, ...done };
  });
