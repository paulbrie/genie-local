"use server";

import { cookies, headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { BASE_PATH } from "@/lib/config";
import { getProjectIdBySlug } from "@/lib/data";
import { MailNotReady, setProjectPersonMailRole } from "@/lib/mail-requests";
import { MAIL_ROLES } from "@/lib/mail-requests/core";
import { inviteLink, PORTAL_ROLES } from "@/lib/portal/core";
import { invitePortalUser, relinkPortalUser, revokePortalUser, setPortalRole } from "@/lib/portal/db";
import { setPortalSharing } from "@/lib/portal/settings";
import { applyNginx } from "@/lib/nginx";
import { setOneAtATime } from "@/lib/project-lock";
import { setProjectSignin, SigninNotReady } from "@/lib/project-signin";
import { requestHost } from "@/lib/request-host.mjs";
import { requireAdmin } from "@/lib/require-admin";
import { readSessionToken, SESSION_COOKIE, sessionEmail } from "@/lib/session";

// The project's Access tab: who may manage it from outside, through the project portal (src/lib/portal).

const role = z.enum(PORTAL_ROLES);
const userId = z.number().int().positive();

/** The signed-in admin and the project, or a throw. */
async function owner(slug: string) {
  await requireAdmin();
  const projectId = await getProjectIdBySlug(z.string().min(1).max(100).parse(slug));
  if (projectId == null) throw new Error(`Unknown project: ${slug}`);
  const session = await readSessionToken((await cookies()).get(SESSION_COOKIE)?.value);
  return { projectId, by: session ? (sessionEmail(session.sub) ?? session.sub) : "admin" };
}

/** The link to send them: on the address the admin is being used from. */
async function linkFor(token: string) {
  const h = await headers();
  const host = requestHost(h.get("host"));
  const proto = h.get("x-forwarded-proto") ?? (/^(127\.0\.0\.1|localhost)/.test(host) ? "http" : "https");
  return inviteLink(`${proto}://${host}`, BASE_PATH, token);
}

const done = () => revalidatePath("/projects/[slug]/access", "page");

export async function inviteAction(slug: string, input: { name: string; email: string; role: string }): Promise<{ link: string } | { error: string }> {
  const { projectId, by } = await owner(slug);
  const parsed = z
    .object({ name: z.string().trim().min(1, "a name is needed").max(80), email: z.union([z.literal(""), z.string().trim().toLowerCase().email("not an email address").max(200)]), role })
    .safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "invalid input" };
  const { token } = await invitePortalUser(projectId, { name: parsed.data.name, email: parsed.data.email || null, role: parsed.data.role }, by);
  done();
  return { link: await linkFor(token) };
}

export async function setRoleAction(slug: string, id: number, newRole: string): Promise<void> {
  const { projectId, by } = await owner(slug);
  await setPortalRole(projectId, userId.parse(id), role.parse(newRole), by);
  done();
}

export async function revokeAction(slug: string, id: number): Promise<void> {
  const { projectId, by } = await owner(slug);
  await revokePortalUser(projectId, userId.parse(id), by);
  done();
}

/** A new link for them: the old one stops working (and a revoked access comes back). */
export async function relinkAction(slug: string, id: number): Promise<{ link: string } | { error: string }> {
  const { projectId, by } = await owner(slug);
  const r = await relinkPortalUser(projectId, userId.parse(id), by);
  if (!r) return { error: "no such person" };
  done();
  return { link: await linkFor(r.token) };
}

/**
 * Someone's right by email on this project (src/lib/mail-requests): off, or Can ask with their address (checked,
 * lowercase, nobody else live on the project with it). "Can ask and start work" is refused: users of this server only.
 */
export async function setMailRoleAction(slug: string, id: number, input: { role: string | null; email: string }): Promise<{ ok: true } | { error: string }> {
  const { projectId, by } = await owner(slug);
  const parsed = z.object({ role: z.enum(MAIL_ROLES).nullable(), email: z.string().max(320) }).safeParse(input);
  if (!parsed.success) return { error: "invalid input" };
  try {
    const r = await setProjectPersonMailRole({ projectId, userId: userId.parse(id), role: parsed.data.role, email: parsed.data.role === null ? null : parsed.data.email, by });
    if ("error" in r) return r;
  } catch (e) {
    if (e instanceof MailNotReady) return { error: e.message };
    throw e;
  }
  done();
  revalidatePath("/settings/email");
  return { ok: true };
}

/** What the portal shows besides the requests: the live site's link and log, the test version's link and log. */
export async function setSharingAction(slug: string, patch: { showLive?: boolean; showDev?: boolean; liveLogs?: boolean; devLogs?: boolean; devRestart?: boolean }): Promise<void> {
  const { projectId } = await owner(slug);
  const parsed = z.object({ showLive: z.boolean().optional(), showDev: z.boolean().optional(), liveLogs: z.boolean().optional(), devLogs: z.boolean().optional(), devRestart: z.boolean().optional() }).parse(patch);
  await setPortalSharing(projectId, parsed);
  done();
}

/** One ticket at a time for the project (src/lib/project-lock.ts): claims, delegations and the portal's Start work wait for the one under way. */
export async function setOneAtATimeAction(slug: string, on: boolean): Promise<void> {
  const { projectId } = await owner(slug);
  await setOneAtATime(projectId, z.boolean().parse(on));
  done();
  revalidatePath("/projects/[slug]", "layout");
}

/**
 * The project's apps for those signed in to the admin only, or public (src/lib/project-signin.ts): kept, then the
 * include written again and nginx reloaded, as a port change does. What nginx said, for the toast.
 */
export async function setSigninAction(slug: string, on: boolean): Promise<{ ok: boolean; message: string }> {
  const { projectId } = await owner(slug);
  try {
    await setProjectSignin(projectId, z.boolean().parse(on));
  } catch (e) {
    if (e instanceof SigninNotReady) return { ok: false, message: e.message };
    throw e;
  }
  const result = await applyNginx();
  let message = result.message;
  if (!result.ok) {
    // nginx kept the old include: put the flag back too, or the switch would say On while the apps stay public
    try {
      await setProjectSignin(projectId, !on);
      message = `${message} The setting was put back (${on ? "off" : "on"}).`;
    } catch (e) {
      message = `${message} The setting could not be put back: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  done();
  revalidatePath("/nginx");
  return { ok: result.ok, message };
}
