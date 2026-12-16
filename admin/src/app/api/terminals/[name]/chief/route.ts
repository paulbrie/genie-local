// The Chief of Staff (src/lib/chief-of-staff.ts): PUT makes this terminal it (another one stops being it), DELETE
// takes it off. A mark on its tmux session, so every browser sees the same one. → { chief: the one's name, or null }.
import { NextResponse } from "next/server";

import { setChief } from "@/lib/terminals";

export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "no-store" };

type Ctx = { params: Promise<{ name: string }> };

async function mark({ params }: Ctx, on: boolean) {
  const { name } = await params;
  try {
    return NextResponse.json({ chief: await setChief(name, on) }, { headers: noStore });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 422, headers: noStore });
  }
}

export function PUT(_req: Request, ctx: Ctx) {
  return mark(ctx, true);
}

export function DELETE(_req: Request, ctx: Ctx) {
  return mark(ctx, false);
}
