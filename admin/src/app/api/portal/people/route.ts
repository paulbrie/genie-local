import { portalSession } from "@/lib/portal/db";
import { portalPeople } from "@/lib/portal/messages";
import { portalRoute } from "@/lib/portal/tickets";

export const dynamic = "force-dynamic";

/** The others with access to the project, each with how many of their messages are unread. */
export const GET = (req: Request) =>
  portalRoute(async () => {
    const s = await portalSession(req, "view");
    return { people: await portalPeople(s) };
  });
