import type { NextRequest } from "next/server";

import { readSessionToken, SESSION_COOKIE, verifySessionToken } from "@/lib/session";

/**
 * The signed-in admin's subject ("admin" for the password login, "user:<email>"), or null. Every server-logs route
 * (src/app/api/logs/server) checks it itself, not only through proxy.ts: auth.log and the journal hold addresses and
 * user names, and a trim runs a root helper. A portal person, an agent's API key or the projects' gate is no session.
 */
export async function signedInAdmin(req: NextRequest): Promise<string | null> {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  if (!token || !(await verifySessionToken(token))) return null;
  return (await readSessionToken(token))?.sub ?? null;
}
