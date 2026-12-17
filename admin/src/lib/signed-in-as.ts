import "server-only";

import { cookies } from "next/headers";

import { requireAdmin } from "@/lib/require-admin";
import { readSessionToken, SESSION_COOKIE, sessionEmail } from "@/lib/session";

/** Who is signed in, for an audit line: their email (Sign in with Genie) or "admin" (the shared login). Throws when nobody is. */
export async function signedInAs(): Promise<string> {
  await requireAdmin();
  const session = await readSessionToken((await cookies()).get(SESSION_COOKIE)?.value);
  return session ? (sessionEmail(session.sub) ?? session.sub) : "admin";
}
