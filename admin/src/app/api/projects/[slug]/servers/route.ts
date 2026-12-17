// GET: what the project's work servers are doing (the Servers tab; src/lib/servers.ts). Read only, a session only:
// the proxy lets no API key or portal token here, and this checks the session itself too. Each server is asked when
// its last answer is over 15 s old, so this is what drives the reading: nothing is asked while nobody looks.
import { NextRequest, NextResponse } from "next/server";

import { sessionSubject } from "@/lib/project-stars";
import { serversStatus } from "@/lib/servers";
import { SESSION_COOKIE } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  if (!(await sessionSubject(req.cookies.get(SESSION_COOKIE)?.value ?? null)))
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { slug } = await params;
  const status = await serversStatus(slug);
  if (!status) return NextResponse.json({ error: "no servers configured for this project" }, { status: 404 });
  if ("error" in status) return NextResponse.json({ error: status.error }, { status: 500 });
  return NextResponse.json(status, { headers: { "Cache-Control": "no-store" } });
}
