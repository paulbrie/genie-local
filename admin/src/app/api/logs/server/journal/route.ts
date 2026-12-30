// GET ?scope=all|system|user&unit&since&until&priority&q&cursor&limit: a page of the journal, newest first (the next
// page from `cursor`, the last entry shown). Read as genie, in the adm group. An admin session only.
import { NextRequest, NextResponse } from "next/server";

import { signedInAdmin } from "@/lib/server-logs-auth";
import { parseJournalQuery } from "@/lib/server-logs-core";
import { journalEntries } from "@/lib/server-logs";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  if (!(await signedInAdmin(req))) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const q = parseJournalQuery(req.nextUrl.searchParams);
  if ("error" in q) return NextResponse.json({ error: q.error }, { status: 400 });
  const page = await journalEntries(q);
  return NextResponse.json(page, { status: page.error && page.entries.length === 0 ? 502 : 200, headers: { "Cache-Control": "no-store" } });
}
