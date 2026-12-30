// The server logs' trims (#971), through the root helper ft-logs-trim only (src/lib/logs-trim.ts).
//   GET: the helper's state and the last trims.
//   POST { action, …, dryRun: true }: the dry run, with a confirmation for that trim; then
//   POST { action, …, dryRun: false, confirmId }: the run, recorded with who, when, what and the bytes freed.
// An admin session only (checked here, not only by the proxy).
import { NextRequest, NextResponse } from "next/server";

import { helperStatus, readHistory, trim } from "@/lib/logs-trim";
import { signedInAdmin } from "@/lib/server-logs-auth";
import { LOGS_FLOOR_DAYS, parseTrimRequest } from "@/lib/server-logs-core";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  if (!(await signedInAdmin(req))) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const [helper, history] = await Promise.all([helperStatus(), readHistory(50)]);
  return NextResponse.json({ helper, history }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(req: NextRequest) {
  const sub = await signedInAdmin(req);
  if (!sub) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const body = await req.json().catch(() => null);
  const helper = await helperStatus();
  // (the stricter of the two floors: the helper enforces its own, this admin its own)
  const parsed = parseTrimRequest(body, Math.max(helper.floorDays, LOGS_FLOOR_DAYS));
  if ("error" in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const dryRun = (body as { dryRun?: unknown }).dryRun !== false;
  const answer = await trim(parsed, dryRun, sub, (body as { confirmId?: unknown }).confirmId);
  if (!answer.ok) return NextResponse.json(answer, { status: answer.status });
  return NextResponse.json(answer, { headers: { "Cache-Control": "no-store" } });
}
