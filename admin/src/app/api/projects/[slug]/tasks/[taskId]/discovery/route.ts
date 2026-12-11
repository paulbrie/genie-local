// The planning conversation on a request from the portal, the owner's side (src/lib/portal/discovery.ts): GET its
// state (stage, decisions, the plan) for the ticket's drawer; POST `approve` (the plan goes onto the ticket, work
// can start), `sendback` with a `note` (the planning goes on), or `skip` (the request stands as written).
import { revalidatePath } from "next/cache";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { getProjectIdBySlug, taskInProject } from "@/lib/data";
import { approveDiscovery, discoveryOf, sendBackDiscovery, skipDiscovery } from "@/lib/portal/discovery";
import { requireAdmin } from "@/lib/require-admin";
import { readSessionToken, SESSION_COOKIE, sessionEmail } from "@/lib/session";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ slug: string; taskId: string }> };

async function ctx(req: NextRequest, params: Ctx["params"]): Promise<{ projectId: number; taskId: number; by: string } | NextResponse> {
  try {
    await requireAdmin();
  } catch {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const { slug, taskId: rawTaskId } = await params;
  const taskId = Number(rawTaskId);
  const projectId = await getProjectIdBySlug(slug);
  if (projectId == null || !Number.isInteger(taskId) || !(await taskInProject(projectId, taskId))) {
    return NextResponse.json({ error: "no such task" }, { status: 404 });
  }
  const session = await readSessionToken(req.cookies.get(SESSION_COOKIE)?.value);
  const by = (session && sessionEmail(session.sub)) || "the owner";
  return { projectId, taskId, by };
}

export async function GET(req: NextRequest, { params }: Ctx) {
  const c = await ctx(req, params);
  if (c instanceof NextResponse) return c;
  return NextResponse.json({ planning: await discoveryOf(c.taskId) }, { headers: { "Cache-Control": "no-store" } });
}

const body = z.object({ action: z.enum(["approve", "sendback", "skip"]), note: z.string().max(2000).optional() });

export async function POST(req: NextRequest, { params }: Ctx) {
  const c = await ctx(req, params);
  if (c instanceof NextResponse) return c;
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "approve, sendback (with a note) or skip" }, { status: 400 });
  let result: { ok: true } | { ok: false; error: string };
  if (parsed.data.action === "approve") result = await approveDiscovery(c.projectId, c.taskId, c.by);
  else if (parsed.data.action === "sendback") result = await sendBackDiscovery(c.projectId, c.taskId, parsed.data.note ?? "", c.by);
  else result = (await skipDiscovery(c.taskId, c.by)) ? { ok: true } : { ok: false, error: "There is no planning to skip on this one." };
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: 409 });
  revalidatePath("/projects/[slug]", "layout");
  return NextResponse.json({ ok: true, planning: await discoveryOf(c.taskId) });
}
