// The Chief of Staff (src/lib/chief-of-staff.ts): PUT makes this terminal it (another one stops being it), DELETE
// takes it off. A mark on its tmux session, so every browser sees the same one; made it, the terminal is renamed
// "Chief of Staff" (the one called so before gets its own name back first), taken off, it gets its own name back
// (setChiefOfStaff in task-delegate.ts, with their tickets). → { chief: the one's name, or null; renamed: [{ from, to }]
// in order; error: the step refused, the ones before it done, or null }. 422 for no such terminal.
import { NextResponse } from "next/server";

import { setChiefOfStaff } from "@/lib/task-delegate";

export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "no-store" };

type Ctx = { params: Promise<{ name: string }> };

async function mark({ params }: Ctx, on: boolean) {
  const { name } = await params;
  try {
    return NextResponse.json(await setChiefOfStaff(name, on), { headers: noStore });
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
