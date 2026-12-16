import { notFound } from "next/navigation";

import { CodeReviewPanel } from "@/components/code-review-panel";
import { GitGraphView } from "@/components/git-graph";
import { GitSetup } from "@/components/git-setup";
import { listRepos } from "@/lib/git-graph";
import { folderState, importJob } from "@/lib/git-import";
import { getProject } from "@/lib/project-page";

export const dynamic = "force-dynamic";

/**
 * /projects/<slug>/git[?app=<app>][&view=branch:<b>|wt:<path>]: the history; a commit opens /git/<hash>. A project
 * with no repository of its own (its folder's or its apps': git-graph.ts `listRepos`, never /opt/project's around
 * it) gets the way to one instead: import from a URL, or start a new one (git-setup.tsx).
 */
export default async function ProjectGitPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ app?: string | string[]; view?: string | string[] }>;
}) {
  const { slug } = await params;
  const { app, view } = await searchParams;
  const detail = await getProject(slug);
  if (!detail) notFound();
  const repos = await listRepos(detail.project.slug).catch(() => []);
  if (repos.length === 0)
    return <GitSetup slug={detail.project.slug} folder={await folderState(detail.project.slug)} job={importJob(detail.project.slug)} />;
  return (
    <div className="space-y-3">
      <CodeReviewPanel slug={detail.project.slug} />
      <GitGraphView
        projectSlug={detail.project.slug}
        initialApp={Array.isArray(app) ? app[0] : app}
        initialView={Array.isArray(view) ? view[0] : view}
      />
    </div>
  );
}
