import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { BASE_PATH } from "@/lib/config";
import { requestHost } from "@/lib/request-host.mjs";
import { zip } from "@/lib/zip";

export const dynamic = "force-dynamic";

const EXT_DIR = join(process.cwd(), "extension");

/**
 * The Spiridush Bridge extension as a zip, its config.js pointing at this
 * Spiridush (the address this was downloaded from), ready for chrome://extensions
 * → Developer mode → Load unpacked.
 */
export async function GET(req: NextRequest) {
  const host = requestHost(req.headers.get("host"));
  const proto = req.headers.get("x-forwarded-proto") ?? (host.startsWith("127.0.0.1") || host.startsWith("localhost") ? "http" : "https");
  const server = `${proto}://${host}${BASE_PATH}`;
  const files = [];
  for (const name of (await readdir(EXT_DIR)).sort()) {
    let data = await readFile(join(EXT_DIR, name));
    if (name === "config.js") data = Buffer.from(`// Written by the download on ${server}/browsers; the popup can change it.\nexport const DEFAULT_SERVER = ${JSON.stringify(server)};\n`);
    files.push({ name: `spiridus-bridge/${name}`, data });
  }
  return new NextResponse(new Uint8Array(zip(files)), {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": 'attachment; filename="spiridus-bridge.zip"',
      "Cache-Control": "no-store",
    },
  });
}
