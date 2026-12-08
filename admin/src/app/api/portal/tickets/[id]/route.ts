import { revalidatePath } from "next/cache";

import { deleteTask } from "@/lib/data";
import { filedBy, plainStatus } from "@/lib/portal/core";
import { audit, PortalError, portalSession } from "@/lib/portal/db";
import { portalRoute, portalTask, portalTicket, ticketId } from "@/lib/portal/tickets";
import { removeTaskAttachmentDir } from "@/lib/task-attachments";

export const dynamic = "force-dynamic";

/** One request with its conversation and files. */
export const GET = (req: Request, { params }: { params: Promise<{ id: string }> }) =>
  portalRoute(async () => {
    const s = await portalSession(req, "view");
    return { ticket: await portalTicket(s, ticketId((await params).id)) };
  });

/**
 * Delete one's own request (filed from the portal by this person, its note says): with its conversation and files.
 * Not while someone is building it: the work under way would lose its ticket.
 */
export const DELETE = (req: Request, { params }: { params: Promise<{ id: string }> }) =>
  portalRoute(async () => {
    const s = await portalSession(req, "delete");
    const task = await portalTask(s, ticketId((await params).id));
    if (!filedBy(task.description, s.user.name)) throw new PortalError(403, "Only the person who filed a request can delete it.");
    if (plainStatus(task) === "building") throw new PortalError(409, "Someone is working on it: it can't be deleted now. Leave a message on it instead.");
    await deleteTask(s.project.id, task.id);
    await removeTaskAttachmentDir(task.id);
    await audit(s, "delete", { taskId: task.id, detail: task.title.slice(0, 200) });
    revalidatePath("/projects/[slug]", "layout");
    return { ok: true };
  });
