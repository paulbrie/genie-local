import { NextResponse } from "next/server";

import { listBrowsers, ollamaGateway } from "@/lib/browsers/db";

export const dynamic = "force-dynamic";

/**
 * Browsers paired with the Spiridush Bridge extension: whether each is connected,
 * and the tabs it shares. Auth via proxy.ts (session cookie, or x-api-key =
 * BROWSERS_API_KEY for agents).
 */
export async function GET() {
  return NextResponse.json({ browsers: await listBrowsers(), ollamaGateway: ollamaGateway() }, { headers: { "Cache-Control": "no-store" } });
}
