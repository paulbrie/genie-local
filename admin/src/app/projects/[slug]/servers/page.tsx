import { notFound } from "next/navigation";

import { ServersPanel } from "@/components/servers-panel";
import { getProject } from "@/lib/project-page";
import { hasServers } from "@/lib/servers";

export const dynamic = "force-dynamic";

/** /projects/<slug>/servers: the project's work servers (only for a project with some configured, servers.ts). */
export default async function ProjectServersPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const detail = await getProject(slug);
  if (!detail || !hasServers(detail.project.slug)) notFound();
  return <ServersPanel slug={detail.project.slug} />;
}
