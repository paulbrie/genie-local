// POST: a note from a tab's hang watch (src/lib/hang-watch-core.ts): its page stalled, answered again, or ran a long
// frame. One line in the admin's log (journalctl -u admin), nothing kept. Auth is enforced by proxy.ts.
import { NextRequest } from "next/server";

import { browserOf, hangNoteSchema, noteLine } from "@/lib/hang-watch-core";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const text = (await req.text().catch(() => "")).slice(0, 32_768);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return new Response(null, { status: 400 });
  }
  const parsed = hangNoteSchema.safeParse(json);
  if (!parsed.success) return new Response(null, { status: 400 });
  console.warn(noteLine(parsed.data, browserOf(req.headers.get("user-agent"), req.headers.get("sec-ch-ua-platform"))));
  return new Response(null, { status: 204 });
}
