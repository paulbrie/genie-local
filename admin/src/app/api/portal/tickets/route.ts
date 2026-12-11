import { revalidatePath } from "next/cache";
import { z } from "zod";

import { addTask, insertTaskAttachments } from "@/lib/data";
import { portalAuthor, ticketDescription } from "@/lib/portal/core";
import { audit, PortalError, portalSession } from "@/lib/portal/db";
import { startDiscovery } from "@/lib/portal/discovery";
import { portalRoute, portalTickets } from "@/lib/portal/tickets";
import { saveAttachment } from "@/lib/task-attachments";

export const dynamic = "force-dynamic";

/** What an outside user may attach to one request or comment. */
const MAX_FILES = 6;
const MAX_FILE_BYTES = 10 * 1024 * 1024;

/** The files of a portal form, checked; throws what to tell the person. */
function filesOf(form: FormData): File[] {
  const files = form.getAll("files").filter((f): f is File => f instanceof File && f.size > 0);
  if (files.length > MAX_FILES) throw new PortalError(400, `At most ${MAX_FILES} files at a time.`);
  for (const f of files) if (f.size > MAX_FILE_BYTES) throw new PortalError(400, `${f.name} is too big (10 MB at most).`);
  return files;
}

/** A page of the project's requests (`?page=`), those matching `?q=` when given. */
export const GET = (req: Request) =>
  portalRoute(async () => {
    const s = await portalSession(req, "view");
    const url = new URL(req.url);
    return await portalTickets(s, { q: url.searchParams.get("q") ?? "", page: Number(url.searchParams.get("page") ?? 1) || 1 });
  });

/**
 * A new request. Multipart: `title`, `details`, `files`, and from the Chrome side panel the page they were on
 * (`pageUrl`, `pageTitle`; its screenshot is one of the files). It starts the planning conversation on it.
 */
export const POST = (req: Request) =>
  portalRoute(async () => {
    const s = await portalSession(req, "ticket");
    const form = await req.formData().catch(() => null);
    if (!form) throw new PortalError(400, "Couldn't read the request.");
    // (a form's lines arrive as \r\n)
    const text = (k: string, max: number) => z.string().trim().max(max).catch("").parse(form.get(k) ?? "").replace(/\r\n?/g, "\n");
    const title = text("title", 300);
    if (!title) throw new PortalError(400, "Say in a few words what you need (300 characters at most).");
    const files = filesOf(form);
    const description = ticketDescription(text("details", 5000), s.user.name, { url: text("pageUrl", 2000), title: text("pageTitle", 300) });
    const id = await addTask(s.project.id, title, description);
    const saved = [];
    for (const f of files) saved.push(await saveAttachment(id, f));
    await insertTaskAttachments(saved.map((a) => ({ ...a, taskId: id, author: portalAuthor(s.user.name) })));
    await audit(s, "ticket", { taskId: id, detail: title });
    // The planning conversation (src/lib/portal/discovery.ts): its first questions on the ticket within a minute.
    await startDiscovery(id);
    revalidatePath("/projects/[slug]", "layout");
    return { id };
  });
