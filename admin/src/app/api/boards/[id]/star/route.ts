// PUT: star a board for the person signed in; DELETE: unstar it (src/lib/board-stars.ts). The Boards page lists the
// starred ones first, and the sidebar always, before the boards opened lately. A session only: an agent with the boards'
// API key is nobody, so it has no stars.
import { NextRequest, NextResponse } from "next/server";

import { parseBoardId } from "@/lib/boards/db";
import { missingTable, setBoardStar } from "@/lib/board-stars";
import { sessionSubject } from "@/lib/project-stars";
import { SESSION_COOKIE } from "@/lib/session";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

async function star(req: NextRequest, { params }: Ctx, on: boolean) {
  const subject = await sessionSubject(req.cookies.get(SESSION_COOKIE)?.value ?? null);
  if (!subject) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const id = parseBoardId((await params).id);
  if (id === null) return NextResponse.json({ error: "bad id" }, { status: 400 });
  let result: Awaited<ReturnType<typeof setBoardStar>>;
  try {
    result = await setBoardStar(subject, id, on);
  } catch (e) {
    // (a build that went live before its migration: the lists show none starred, and this says why)
    if (missingTable(e))
      return NextResponse.json(
        { error: "stars aren't set up on this server yet: its database needs the board_stars migration (0039)" },
        { status: 503 },
      );
    console.error("[board stars]", e);
    return NextResponse.json({ error: "the database refused it" }, { status: 500 });
  }
  if (result === "missing") return NextResponse.json({ error: "no such board" }, { status: 404 });
  if (result === "archived") return NextResponse.json({ error: "the board is archived" }, { status: 409 });
  return NextResponse.json({ id, starred: on }, { headers: { "Cache-Control": "no-store" } });
}

export function PUT(req: NextRequest, ctx: Ctx) {
  return star(req, ctx, true);
}

export function DELETE(req: NextRequest, ctx: Ctx) {
  return star(req, ctx, false);
}
