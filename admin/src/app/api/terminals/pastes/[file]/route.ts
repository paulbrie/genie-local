// GET a screenshot pasted into a terminal (saved under /tmp/admin-terminal-pastes by the image route, its path typed
// into the pane): the bytes, inline, so the path printed in a terminal opens as a picture when clicked
// (terminal-bridge.ts links such paths here). The name is checked, never the path: one file of that folder, an image.
import fs from "node:fs/promises";
import path from "node:path";

import { NextRequest, NextResponse } from "next/server";

import { requireAdmin } from "@/lib/require-admin";
import { PASTE_DIR, pasteMime } from "@/lib/terminal-pastes";

export const dynamic = "force-dynamic";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ file: string }> }) {
  try {
    await requireAdmin();
  } catch {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const { file } = await params;
  const mime = pasteMime(file);
  if (!mime) return NextResponse.json({ error: "not a pasted image" }, { status: 404 });
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(path.join(PASTE_DIR, file));
  } catch {
    return NextResponse.json({ error: "no such paste (the folder is wiped on reboot)" }, { status: 404 });
  }
  return new NextResponse(new Uint8Array(bytes), {
    headers: {
      "Content-Type": mime,
      "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(file)}`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=3600",
    },
  });
}
