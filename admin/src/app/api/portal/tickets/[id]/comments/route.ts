import { revalidatePath } from "next/cache";
import { z } from "zod";

import { db } from "@/db";
import { taskComments } from "@/db/schema";
import { insertTaskAttachments, setTaskStatus } from "@/lib/data";
import { outsideCommentBrief, portalAuthor, portalCan } from "@/lib/portal/core";
import { audit, PortalError, portalSession } from "@/lib/portal/db";
import { kickDiscovery } from "@/lib/portal/discovery";
import { portalRoute, portalTask, ticketId } from "@/lib/portal/tickets";
import { saveAttachment } from "@/lib/task-attachments";
import { sendBrief } from "@/lib/task-delegate";

export const dynamic = "force-dynamic";

const MAX_FILES = 6;
const MAX_FILE_BYTES = 10 * 1024 * 1024;

/**
 * A comment on a request (multipart: `body`, `files`). The agent on the ticket is told only when the person's role
 * lets their words reach agents (delegate): told that there is a comment and whose, never the text itself in its
 * terminal. Otherwise it waits on the ticket for the owner.
 */
export const POST = (req: Request, { params }: { params: Promise<{ id: string }> }) =>
  portalRoute(async () => {
    const s = await portalSession(req, "comment");
    const task = await portalTask(s, ticketId((await params).id));
    const form = await req.formData().catch(() => null);
    if (!form) throw new PortalError(400, "Couldn't read the comment.");
    const files = form.getAll("files").filter((f): f is File => f instanceof File && f.size > 0);
    if (files.length > MAX_FILES) throw new PortalError(400, `At most ${MAX_FILES} files at a time.`);
    for (const f of files) if (f.size > MAX_FILE_BYTES) throw new PortalError(400, `${f.name} is too big (10 MB at most).`);
    const body = z.string().trim().max(5000).catch("").parse(form.get("body") ?? "").replace(/\r\n?/g, "\n") || (files.length ? "(files)" : "");
    if (!body) throw new PortalError(400, "Write something first.");

    const author = portalAuthor(s.user.name);
    const [row] = await db.insert(taskComments).values({ taskId: task.id, author, body }).returning({ id: taskComments.id });
    const saved = [];
    for (const f of files) saved.push(await saveAttachment(task.id, f));
    await insertTaskAttachments(saved.map((a) => ({ ...a, taskId: task.id, author, commentId: row.id })));
    await audit(s, "comment", { taskId: task.id, detail: body });
    // (an answer in the planning conversation: the next turn, src/lib/portal/discovery.ts)
    kickDiscovery();

    if (task.assignee && portalCan(s.user.role, "start")) {
      const reopen = task.status === "done";
      try {
        await sendBrief(task.assignee, outsideCommentBrief(s.project.slug, task, s.user.name, reopen));
        if (reopen) await setTaskStatus(s.project.id, task.id, "in_progress");
      } catch {
        /* its terminal is gone or busy on a prompt: the comment stands on the ticket */
      }
    }
    revalidatePath("/projects/[slug]", "layout");
    return { id: row.id };
  });
