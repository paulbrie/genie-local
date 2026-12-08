import { portalSession } from "@/lib/portal/db";
import { portalMemory } from "@/lib/portal/memory";
import { portalRoute } from "@/lib/portal/tickets";

export const dynamic = "force-dynamic";

/** What the project has in memory on the server now, and the most it had today (the page polls it with the list). */
export const GET = (req: Request) =>
  portalRoute(async () => {
    const s = await portalSession(req, "view");
    return await portalMemory(s.project.slug);
  });
