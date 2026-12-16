import { NextResponse } from "next/server";

import { claudeLogin } from "@/lib/claude-login";
import { loginState } from "@/lib/claude-login-core";
import { requireAdmin } from "@/lib/require-admin";

export const dynamic = "force-dynamic";

async function answer(fresh: boolean) {
  try {
    await requireAdmin();
  } catch {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const { reading, checkedAt } = await claudeLogin(fresh);
  // (the reading holds only the method and the dates: no email, organisation or plan)
  return NextResponse.json(
    { ...reading, state: loginState(reading, Date.now()), checkedAt: new Date(checkedAt).toISOString() },
    { headers: { "Cache-Control": "no-store" } },
  );
}

/** When the box's Claude login ends, for the top bar (polled): the shared answer, from `claude auth status`. Signed-in admins only. */
export const GET = () => answer(false);

/** "Check again": runs the command anew (at most every 10 seconds, whoever asks). */
export const POST = () => answer(true);
