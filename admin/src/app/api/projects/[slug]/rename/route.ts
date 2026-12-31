// Renaming a project (project-rename.ts). GET ?to=<new name>: what it would change and leave, or why it can't (nothing
// is changed). POST {"to": "<new name>"}: does it. For the server's admins only: the shared login, or a user whose role
// is admin (a member is refused with 403); behind the proxy's session check, and the origin check again here.
import { revalidatePath } from "next/cache";
import { NextRequest, NextResponse } from "next/server";

import { viewerOfRequest } from "@/lib/chief";
import { originAllowed } from "@/lib/origin";
import { PROJECT_RE } from "@/lib/chief/core";
import { previewRename, renameProject } from "@/lib/project-rename";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ slug: string }> };
const noStore = { "Cache-Control": "no-store" };

async function guard(req: NextRequest, slug: string): Promise<NextResponse | null> {
  const who = await viewerOfRequest(req);
  if (!who) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!who.admin) return NextResponse.json({ error: "Only an admin can rename a project." }, { status: 403 });
  if (!PROJECT_RE.test(slug)) return NextResponse.json({ error: "no such project" }, { status: 404 });
  return null;
}

export async function GET(req: NextRequest, { params }: Ctx) {
  const { slug } = await params;
  const denied = await guard(req, slug);
  if (denied) return denied;
  const to = (req.nextUrl.searchParams.get("to") ?? "").trim();
  const r = await previewRename(slug, to);
  return NextResponse.json(r, { status: r.ok ? 200 : "notFound" in r && r.notFound ? 404 : 200, headers: noStore });
}

export async function POST(req: NextRequest, { params }: Ctx) {
  const { slug } = await params;
  if (!originAllowed(req)) return NextResponse.json({ error: "forbidden origin" }, { status: 403 });
  const denied = await guard(req, slug);
  if (denied) return denied;
  const body = (await req.json().catch(() => null)) as { to?: unknown } | null;
  const to = typeof body?.to === "string" ? body.to.trim() : "";
  const r = await renameProject(slug, to);
  if (r.ok) {
    revalidatePath("/", "layout");
    return NextResponse.json(r, { headers: noStore });
  }
  return NextResponse.json(r, { status: "notFound" in r && r.notFound ? 404 : r.error ? 500 : 409, headers: noStore });
}
