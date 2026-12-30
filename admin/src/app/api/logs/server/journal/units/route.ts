// GET: the units the journal has entries of, for the picker (system and genie's own); ?top=1 adds the units that
// wrote the most in the last 24 hours (lines and message bytes, a few seconds to count; ?fresh=1 counts again). An
// admin session only.
import { NextRequest, NextResponse } from "next/server";

import { signedInAdmin } from "@/lib/server-logs-auth";
import { journalTopUnits, journalUnits } from "@/lib/server-logs";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  if (!(await signedInAdmin(req))) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const p = req.nextUrl.searchParams;
  if (p.get("top") === "1") return NextResponse.json({ top: await journalTopUnits(p.get("fresh") === "1") }, { headers: { "Cache-Control": "no-store" } });
  return NextResponse.json(await journalUnits(), { headers: { "Cache-Control": "no-store" } });
}
