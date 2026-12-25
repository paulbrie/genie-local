import { notFound } from "next/navigation";

import { and, eq, isNotNull, isNull } from "drizzle-orm";

import { AccessPanel } from "@/components/portal/access-panel";
import { db } from "@/db";
import { apps, projectRailway, projectVercel } from "@/db/schema";
import { getProduction } from "@/lib/data";
import { mailState, projectMailRoles } from "@/lib/mail-requests";
import { projectAddress } from "@/lib/mail-requests/core";
import { mountPath } from "@/lib/nginx";
import { listPortalAudit, listPortalUsers } from "@/lib/portal/db";
import { getPortalSharing } from "@/lib/portal/settings";
import { getProject } from "@/lib/project-page";
import { projectSignin } from "@/lib/project-signin";

export const dynamic = "force-dynamic";

/** /projects/<slug>/access: who may manage the project from outside the server (the project portal), and what they did. */
export default async function ProjectAccessPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const detail = await getProject(slug);
  if (!detail) notFound();
  const id = detail.project.id;
  const [users, audit, sharing, production, routed, vercel, railway, mailRoles, mail, signin] = await Promise.all([
    listPortalUsers(id),
    listPortalAudit(id),
    getPortalSharing(id),
    getProduction(id),
    // (as the portal lists them: an app run by a command is for those signed in to the admin only)
    db.select({ slug: apps.slug }).from(apps).where(and(eq(apps.projectId, id), isNotNull(apps.port), isNull(apps.runCommand))).orderBy(apps.slug),
    db.select({ id: projectVercel.projectId }).from(projectVercel).where(eq(projectVercel.projectId, id)),
    db.select({ id: projectRailway.projectId }).from(projectRailway).where(eq(projectRailway.projectId, id)),
    projectMailRoles(id),
    mailState(),
    projectSignin(id),
  ]);
  const liveLogSources = [vercel.length ? "Vercel" : "", railway.length ? "Railway" : ""].filter(Boolean);
  return (
    <AccessPanel
      slug={detail.project.slug}
      users={users.map((u) => ({ ...u, createdAt: u.createdAt.toISOString(), lastSeenAt: u.lastSeenAt?.toISOString() ?? null, revokedAt: u.revokedAt?.toISOString() ?? null }))}
      audit={audit.map((a) => ({ ...a, at: a.at.toISOString() }))}
      sharing={sharing}
      oneAtATime={detail.project.oneAtATime}
      signin={signin}
      mail={{
        ready: mailRoles !== null,
        enabled: mail.enabled,
        roles: Object.fromEntries(mailRoles ?? []),
        address: mail.address ? projectAddress(mail.address, detail.project.slug) : null,
      }}
      shown={{
        live: production?.url ?? null,
        dev: routed.map((a) => `${mountPath(detail.project.slug, a.slug, routed.length === 1)}/`),
        liveLogSources,
      }}
    />
  );
}
