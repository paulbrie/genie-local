import { PORTAL_ROLE_LABELS, portalCan, type PortalRole } from "@/lib/portal/core";
import { portalSession } from "@/lib/portal/db";
import { portalRoute } from "@/lib/portal/tickets";

export const dynamic = "force-dynamic";

/** Who the token is, on which project, and what they may do there. */
export const GET = (req: Request) =>
  portalRoute(async () => {
    const s = await portalSession(req, "view");
    return {
      user: { name: s.user.name, role: PORTAL_ROLE_LABELS[s.user.role as PortalRole] ?? s.user.role },
      project: { name: s.project.name || s.project.slug },
      can: { ticket: portalCan(s.user.role, "ticket"), comment: portalCan(s.user.role, "comment"), start: portalCan(s.user.role, "start"), chat: portalCan(s.user.role, "chat") },
    };
  });
