// A terminal's cockpit (`sp cockpit`, tools/sp): a narrow pane at the right of its own with the agent's ticket, model,
// tokens, review and what it runs. GET → { open }; POST opens it, or closes it when it's open → { open }.
import { existsSync } from "node:fs";
import path from "node:path";

import { NextResponse } from "next/server";

import { cockpitPane, toggleCockpit } from "@/lib/terminals";

export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "no-store" };

// The repo's tools/sp (ADMIN_REPO says otherwise, as for updates): the live admin runs from a release of admin/
// alone (ops/admin-ctl), with no tools/ beside it.
const SP_DIR = path.join(process.env.ADMIN_REPO || "/opt/project", "tools", "sp");

type Ctx = { params: Promise<{ name: string }> };

export async function GET(_req: Request, { params }: Ctx) {
  const { name } = await params;
  try {
    return NextResponse.json({ open: !!(await cockpitPane(name)) }, { headers: noStore });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 404, headers: noStore });
  }
}

export async function POST(_req: Request, { params }: Ctx) {
  const { name } = await params;
  // (an instance updated before its packages were: say so, rather than a pane that opens and closes at once)
  if (!existsSync(path.join(SP_DIR, "node_modules", "tui"))) {
    return NextResponse.json({ error: `sp isn't installed yet: cd ${SP_DIR} && npm install` }, { status: 503, headers: noStore });
  }
  try {
    const open = await toggleCockpit(name, [path.join(SP_DIR, "bin", "sp"), "cockpit", name]);
    return NextResponse.json({ open }, { headers: noStore });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 422, headers: noStore });
  }
}
