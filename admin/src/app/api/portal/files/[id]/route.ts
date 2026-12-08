import { readFile } from "node:fs/promises";

import { NextResponse } from "next/server";

import { getTaskAttachment } from "@/lib/data";
import { PortalError, portalSession } from "@/lib/portal/db";
import { isImage, portalRoute, portalTask, ticketId } from "@/lib/portal/tickets";
import { attachmentAbsPath } from "@/lib/task-attachments";

export const dynamic = "force-dynamic";

/** A picture on one of the project's requests (the page fetches it with the token and shows it from a blob). */
export const GET = (req: Request, { params }: { params: Promise<{ id: string }> }) =>
  portalRoute(async () => {
    const s = await portalSession(req, "view");
    const file = await getTaskAttachment(ticketId((await params).id));
    if (!file || !isImage(file.mime)) throw new PortalError(404, "No such file.");
    await portalTask(s, file.taskId); // 404 unless it is on a ticket of their project
    const bytes = await readFile(attachmentAbsPath(file.path)).catch(() => null);
    if (!bytes) throw new PortalError(404, "No such file.");
    return new NextResponse(new Uint8Array(bytes), {
      headers: { "Content-Type": file.mime, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=3600" },
    });
  });
