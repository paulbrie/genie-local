import { NextRequest, NextResponse } from "next/server";

import { SESSION_COOKIE, verifyGateToken, verifySessionToken } from "@/lib/session";
import { GATE_COOKIE } from "@/lib/session-cookies";

// nginx's `auth_request` for the project apps behind the sign-in (the generated include's /__spiridus/app-auth: apps
// run by a command, and the projects marked "only for those signed in"). The session cookie is no longer sent to
// /projects/… (session-cookies.ts), so this asks the projects' gate cookie: 200 when the request carries a valid one
// whose person may still use the admin, or a valid session (a browser still holding the Path=/ cookie of before, until
// the proxy sets its cookies again), 401 otherwise. No body, no side effects. Reachable signed out (proxy-rules.ts:
// the answer is the check itself); never a way into the admin: a gate is refused everywhere else.
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const ok = (await verifyGateToken(req.cookies.get(GATE_COOKIE)?.value)) || (await verifySessionToken(req.cookies.get(SESSION_COOKIE)?.value));
  return new NextResponse(null, { status: ok ? 200 : 401, headers: { "Cache-Control": "no-store" } });
}
