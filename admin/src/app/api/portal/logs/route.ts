import { portalSession, PortalError } from "@/lib/portal/db";
import { devLog, liveLog } from "@/lib/portal/logs";
import { getPortalSharing } from "@/lib/portal/settings";
import { portalRoute } from "@/lib/portal/tickets";

export const dynamic = "force-dynamic";

/** The live site's or the test version's log (`?which=live|dev`), where the owner shares it (the Access tab). */
export const GET = (req: Request) =>
  portalRoute(async () => {
    const s = await portalSession(req, "view");
    const which = new URL(req.url).searchParams.get("which");
    if (which !== "live" && which !== "dev") throw new PortalError(400, "Which log: live or dev.");
    const sharing = await getPortalSharing(s.project.id);
    if (!(which === "live" ? sharing.liveLogs : sharing.devLogs)) throw new PortalError(403, "The project's owner doesn't share this log.");
    return which === "live" ? await liveLog(s.project.id) : await devLog(s.project.id, s.project.slug);
  });
