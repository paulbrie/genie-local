import Link from "next/link";
import { notFound } from "next/navigation";

import { DeleteProjectButton } from "@/components/delete-project-button";
import { ProjectFrame } from "@/components/project-frame";
import { ProjectStarButton } from "@/components/project-star";
import { ProjectTabNav } from "@/components/project-tab-nav";
import { RenameProjectButton } from "@/components/rename-project-dialog";
import { RescanProjectButton } from "@/components/rescan-project-button";
import { RestoreProjectButton } from "@/components/restore-project-button";
import { getNotes, getProduction, getTasks } from "@/lib/data";
import { nextDependency } from "@/lib/next-dir";
import { getProject } from "@/lib/project-page";
import { isProjectStarred, sessionSubject } from "@/lib/project-stars";
import { appScripts } from "@/lib/app-command";
import { hasServers } from "@/lib/servers";

/**
 * A project: its header and the tab bar. Each tab is its own page
 * (/projects/<slug>/scripts, /production, /vercel, /servers, /tasks, /access, /notes, /memory, /files, /next, /git, /git/<hash>).
 * Next.js shows when an app depends on `next`; Servers when the project has work servers configured (servers.ts). Git always shows: with no repository it offers to import or start one.
 */
export default async function ProjectLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const detail = await getProject(slug);
  if (!detail) notFound();
  const { project, apps } = detail;
  const subject = await sessionSubject();

  const [notes, tasks, production, scriptsOf, appNext, starred] = await Promise.all([
    getNotes(project.id),
    getTasks(project.id),
    getProduction(project.id),
    Promise.all(apps.map(({ app }) => appScripts(app.path, app.runCommand))),
    Promise.all(apps.map(({ app }) => nextDependency(app.path))),
    subject ? isProjectStarred(subject, project.id).catch(() => false) : false,
  ]);
  const scriptCount = scriptsOf.reduce((n, s) => n + Object.keys(s).length, 0);
  const tabs = [
    { id: "scripts", label: `Scripts (${scriptCount})` },
    { id: "production", label: "Production" },
    { id: "vercel", label: "Vercel" },
    { id: "railway", label: "Railway" },
    ...(hasServers(project.slug) ? [{ id: "servers", label: "Servers" }] : []),
    { id: "tasks", label: `Tasks (${tasks.length})` },
    { id: "access", label: "Access" },
    { id: "notes", label: `Notes (${notes.length})` },
    { id: "memory", label: "Memory" },
    { id: "files", label: "Files" },
    ...(appNext.some((v) => v !== null) ? [{ id: "next", label: "Next.js" }] : []),
    { id: "git", label: "Git" },
  ];

  return (
    <ProjectFrame>
      {/* (on a phone the buttons wrap under the title, right-aligned, rather than off the screen) */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0">
          <Link href="/" className="text-sm text-muted-foreground hover:underline">
            ← All projects
          </Link>
          {/* (its star: listed first, the sidebar folding the rest away) */}
          <div className="mt-1 flex items-center gap-1.5">
            <h1 className="text-2xl font-semibold tracking-tight">{project.slug}</h1>
            {!project.archived && <ProjectStarButton slug={project.slug} starred={starred} variant="head" />}
          </div>
          <p className="font-mono text-xs text-muted-foreground">
            {project.path} · {apps.length} {apps.length === 1 ? "app" : "apps"}
            {production && (
              <>
                {" · "}
                <a href={production.url} target="_blank" rel="noreferrer" className="hover:underline" title="Production">
                  {production.url.replace(/^https?:\/\//, "").replace(/\/$/, "")} ↗
                </a>
              </>
            )}
          </p>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <RescanProjectButton slug={project.slug} />
          {!project.archived && <RenameProjectButton slug={project.slug} />}
          {!project.archived && <DeleteProjectButton slug={project.slug} />}
        </div>
      </div>

      {project.archived && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">
          <span className="text-amber-900 dark:text-amber-200">
            This project is removed from the dashboard. Its files on disk are untouched.
          </span>
          <RestoreProjectButton slug={project.slug} />
        </div>
      )}

      <div className="space-y-4">
        <ProjectTabNav slug={project.slug} tabs={tabs} />
        {children}
      </div>
    </ProjectFrame>
  );
}
