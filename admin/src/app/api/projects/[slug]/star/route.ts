// PUT: star a project for the person signed in; DELETE: unstar it (src/lib/project-stars.ts). The lists put the
// starred ones first and the sidebar folds the rest away.
import { NextRequest, NextResponse } from "next/server";

import { sessionSubject, setProjectStar } from "@/lib/project-stars";
import { SESSION_COOKIE } from "@/lib/session";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ slug: string }> };

async function star(req: NextRequest, { params }: Ctx, on: boolean) {
  const subject = await sessionSubject(req.cookies.get(SESSION_COOKIE)?.value ?? null);
  if (!subject) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { slug } = await params;
  let found: boolean;
  try {
    found = await setProjectStar(subject, slug, on);
  } catch (e) {
    // (a build that went live before its migration: the lists show none starred, and this says why)
    if (missingTable(e))
      return NextResponse.json(
        { error: "stars aren't set up on this server yet: its database needs the project_stars migration (0037)" },
        { status: 503 },
      );
    console.error("[stars]", e);
    return NextResponse.json({ error: "the database refused it" }, { status: 500 });
  }
  if (!found) return NextResponse.json({ error: "no such project" }, { status: 404 });
  return NextResponse.json({ slug, starred: on }, { headers: { "Cache-Control": "no-store" } });
}

/** Postgres's "relation does not exist" (42P01), on the error or the one drizzle wrapped. */
function missingTable(e: unknown): boolean {
  for (let x: unknown = e, i = 0; x && i < 3; x = (x as { cause?: unknown }).cause, i++)
    if ((x as { code?: unknown }).code === "42P01") return true;
  return false;
}

export function PUT(req: NextRequest, ctx: Ctx) {
  return star(req, ctx, true);
}

export function DELETE(req: NextRequest, ctx: Ctx) {
  return star(req, ctx, false);
}
