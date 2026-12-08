import { PORTAL_ROLE_LABELS, portalCan, type PortalRole } from "@/lib/portal/core";
import { portalSession } from "@/lib/portal/db";
import { portalLinks } from "@/lib/portal/links";
import { portalRoute } from "@/lib/portal/tickets";

export const dynamic = "force-dynamic";

/** Who the token is, on which project, what they may do there, and where the project can be seen. */
export const GET = (req: Request) =>
  portalRoute(async () => {
    const s = await portalSession(req, "view");
    const links = await portalLinks(s.project.id, s.project.slug);
    const role = s.user.role;
    return {
      user: { name: s.user.name, role: PORTAL_ROLE_LABELS[role as PortalRole] ?? role },
      project: { name: s.project.name || s.project.slug },
      links,
      can: {
        ticket: portalCan(role, "ticket"),
        comment: portalCan(role, "comment"),
        start: portalCan(role, "start"),
        chat: portalCan(role, "chat"),
        // (one's own requests, tickets.ts says which are)
        delete: portalCan(role, "delete"),
        // (where the owner turned it on, and there is a test version to restart)
        restart: portalCan(role, "restart") && links.restart.length > 0,
      },
    };
  });
