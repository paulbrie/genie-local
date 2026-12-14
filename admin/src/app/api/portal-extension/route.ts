import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { NextResponse } from "next/server";

import { requireAdmin } from "@/lib/require-admin";
import { zip } from "@/lib/zip";

export const dynamic = "force-dynamic";

const EXT_DIR = join(process.cwd(), "portal-extension");
/** Not part of what Chrome loads (or of a Web Store upload). */
const SKIP = new Set(["CHROMEWEBSTORE.md", "README.md"]);

/**
 * The Spiridush Portal extension as a zip (the project's Access tab): for chrome://extensions → Load unpacked, or as
 * the Chrome Web Store upload. The same for every server: it learns where to go from the person's invitation link.
 */
export async function GET() {
  try {
    await requireAdmin();
  } catch {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const files = [];
  for (const name of (await readdir(EXT_DIR)).sort()) {
    if (!SKIP.has(name)) files.push({ name, data: await readFile(join(EXT_DIR, name)) });
  }
  return new NextResponse(new Uint8Array(zip(files)), {
    headers: { "Content-Type": "application/zip", "Content-Disposition": 'attachment; filename="spiridus-portal.zip"', "Cache-Control": "no-store" },
  });
}
