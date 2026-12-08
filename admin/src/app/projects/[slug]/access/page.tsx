import { notFound } from "next/navigation";

import { AccessPanel } from "@/components/portal/access-panel";
import { listPortalAudit, listPortalUsers } from "@/lib/portal/db";
import { getProject } from "@/lib/project-page";

export const dynamic = "force-dynamic";

/** /projects/<slug>/access: who may manage the project from outside the server (the project portal), and what they did. */
export default async function ProjectAccessPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const detail = await getProject(slug);
  if (!detail) notFound();
  const [users, audit] = await Promise.all([listPortalUsers(detail.project.id), listPortalAudit(detail.project.id)]);
  return (
    <AccessPanel
      slug={detail.project.slug}
      users={users.map((u) => ({ ...u, createdAt: u.createdAt.toISOString(), lastSeenAt: u.lastSeenAt?.toISOString() ?? null, revokedAt: u.revokedAt?.toISOString() ?? null }))}
      audit={audit.map((a) => ({ ...a, at: a.at.toISOString() }))}
    />
  );
}
