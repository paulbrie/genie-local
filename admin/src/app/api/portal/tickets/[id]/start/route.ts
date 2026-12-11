import { revalidatePath } from "next/cache";

import { assignTask } from "@/lib/data";
import { outsideNote } from "@/lib/portal/core";
import { audit, PortalError, portalSession } from "@/lib/portal/db";
import { discoveryOf } from "@/lib/portal/discovery";
import { portalBlockReason } from "@/lib/portal/discovery-core";
import { portalRoute, portalTask, ticketId } from "@/lib/portal/tickets";
import { delegateBrief, NEW_AGENT, newAgentName, startAgent } from "@/lib/task-delegate";
import { projectLockReason } from "@/lib/project-lock";
import { listTerminals } from "@/lib/terminals";

export const dynamic = "force-dynamic";

/** Agents started from the portal that may run at once in one project: the box is shared. */
const MAX_RUNNING = 2;

/**
 * Start work on a request (delegate role): a new agent on the ticket, as the Tasks tab's "new agent" does, told
 * whose request it is. Only a request nobody is on yet, and only a couple at a time.
 */
export const POST = (req: Request, { params }: { params: Promise<{ id: string }> }) =>
  portalRoute(async () => {
    const s = await portalSession(req, "start");
    const task = await portalTask(s, ticketId((await params).id));
    if (task.status !== "open" || task.assignee) throw new PortalError(409, task.status === "done" ? "This one is done already." : "Someone is already on it.");
    // The planning first (src/lib/portal/discovery.ts): the questions answered, the plan approved by the owner.
    const planned = portalBlockReason((await discoveryOf(task.id))?.stage);
    if (planned) throw new PortalError(409, planned);
    const name = newAgentName(s.project.slug, task.id);
    const live = (await listTerminals()).filter((t) => !t.dead);
    if (live.some((t) => t.name === name)) throw new PortalError(409, "Someone is already on it.");
    const mine = new RegExp(`^${s.project.slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d+$`);
    if (live.filter((t) => mine.test(t.name)).length >= MAX_RUNNING) {
      throw new PortalError(409, "The team is busy on other requests right now. Try again when one of them is done.");
    }
    // One ticket at a time, where the owner set it (src/lib/project-lock.ts): the one under way comes first.
    if (await projectLockReason(s.project.id, task.id)) {
      throw new PortalError(409, "This project takes one request at a time, and another is being built. Try again when it's done.");
    }
    try {
      await startAgent(name, s.project.path, delegateBrief(s.project.slug, task, outsideNote(s.user.name)));
    } catch (e) {
      console.error("[portal] start", e);
      throw new PortalError(500, "Couldn't start work on it. The project's owner has been told on the request.");
    }
    await assignTask(s.project.id, task.id, name, `a new agent (${NEW_AGENT.model}, ${NEW_AGENT.effort} effort), started from the portal by ${s.user.name}`);
    await audit(s, "start", { taskId: task.id, detail: name });
    revalidatePath("/projects/[slug]", "layout");
    return { ok: true };
  });
