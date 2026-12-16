// GET: active projects with a running flag, open / in-progress ticket counts and whether the person asking starred
// them, for the sidebar's Projects list (and the Projects widget, ⌘K).
import { NextRequest, NextResponse } from "next/server";

import { getProjectNav } from "@/lib/dashboard-metrics";
import { sessionSubject } from "@/lib/project-stars";
import { SESSION_COOKIE } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const subject = await sessionSubject(req.cookies.get(SESSION_COOKIE)?.value ?? null);
  return NextResponse.json(
    { projects: await getProjectNav(subject) },
    { headers: { "Cache-Control": "no-store" } },
  );
}
