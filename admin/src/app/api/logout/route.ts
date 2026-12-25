import { NextRequest, NextResponse } from "next/server";

import { recordActivity } from "@/lib/activity";
import { clientIp, endSession, sessionIdOf } from "@/lib/admin-auth-log";
import { isSecureRequest, readSessionToken, SESSION_COOKIE, sessionEmail, signedOutCookies } from "@/lib/session";
import { appendCookies } from "@/lib/session-cookies";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  // Only a real session's logout is logged (and ends it in the session list).
  const session = await readSessionToken(token);
  if (token && session) {
    const id = sessionIdOf(token);
    const ip = clientIp(req);
    const userAgent = req.headers.get("user-agent");
    await endSession(id, ip, userAgent, sessionEmail(session.sub));
    recordActivity("auth.logout", { session: id, ip, ua: userAgent });
  }
  const res = NextResponse.json({ ok: true });
  // The session wherever it was set (the admin's surfaces, and Path=/ of before) and the projects' gate.
  appendCookies(res.headers, signedOutCookies(isSecureRequest(req)));
  return res;
}
