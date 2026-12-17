// GET ?server=t3&job=<id>[&lines=60]: a recorded job's last log lines, read from its server on demand (cleaned and
// redacted; src/lib/servers.ts). A session only, as the status route.
import { NextRequest, NextResponse } from "next/server";

import { sessionSubject } from "@/lib/project-stars";
import { jobLogTail } from "@/lib/servers";
import { SESSION_COOKIE } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  if (!(await sessionSubject(req.cookies.get(SESSION_COOKIE)?.value ?? null)))
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { slug } = await params;
  const q = req.nextUrl.searchParams;
  const out = await jobLogTail(slug, q.get("server") ?? "", q.get("job") ?? "", Number(q.get("lines") ?? 60) || 60);
  if ("error" in out) return NextResponse.json({ error: out.error }, { status: out.status });
  return NextResponse.json(out, { headers: { "Cache-Control": "no-store" } });
}
