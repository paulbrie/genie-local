// GET ?path=<relative to /var/log>&end=<n>&bytes=<n>: a page of a server log, its tail by default (a compressed one
// streamed through, only the page kept); wtmp and btmp decoded by `last`. An admin session only: auth.log holds
// addresses and user names.
import { NextRequest, NextResponse } from "next/server";

import { signedInAdmin } from "@/lib/server-logs-auth";
import { DEFAULT_PAGE_BYTES, logsRoot, readServerLog } from "@/lib/server-logs";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  if (!(await signedInAdmin(req))) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const p = req.nextUrl.searchParams;
  const rel = p.get("path");
  if (!rel) return NextResponse.json({ error: "missing path" }, { status: 400 });
  const num = (k: string) => {
    const v = p.get(k);
    return v !== null && /^[0-9]{1,15}$/.test(v) ? Number(v) : null;
  };
  const page = await readServerLog(logsRoot(), rel, { end: num("end"), bytes: num("bytes") ?? DEFAULT_PAGE_BYTES });
  if ("error" in page) return NextResponse.json({ error: page.error }, { status: page.status });
  return NextResponse.json(page, { headers: { "Cache-Control": "no-store" } });
}
