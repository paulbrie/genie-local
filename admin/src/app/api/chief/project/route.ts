import { z } from "zod";
import { db } from "@/db";
import { panelRoutes, refreshPanelGit, viewerOfRequest } from "@/lib/chief";
import { PROJECT_RE } from "@/lib/chief/core";
import { projectGit } from "@/lib/chief/git-glance";
import { projectPanelRows } from "@/lib/chief/panel";
import { pushTimeoutMs } from "@/lib/code-review";
import { pushStream } from "@/lib/code-review/push-stream";
import { gitRemoteEnv } from "@/lib/git-auth";
import { pushBranch } from "@/lib/git-commit";
import { listRepos } from "@/lib/git-graph";

export const dynamic = "force-dynamic";

export const GET = (req: Request) => panelRoutes().get(req);

const pushRequest = z.object({
  slug: z.string().regex(PROJECT_RE),
  app: z.string(),
  own: z.boolean(),
  branch: z.string().min(1),
  sha: z.string().regex(/^[a-f0-9]{4,64}$/),
});

export async function POST(req: Request) {
  const user = await viewerOfRequest(req);
  if (!user?.admin) return Response.json({ error: "Admin access required." }, { status: user ? 403 : 401 });
  const result = pushRequest.safeParse(await req.json().catch(() => null));
  if (!result.success) return Response.json({ error: "Invalid push request." }, { status: 400 });
  const expected = result.data;
  const { slug } = expected;
  if (!(await projectPanelRows(db, slug)).project) return Response.json({ error: "Unknown project." }, { status: 404 });
  // Resolve the same checkout as the panel, including this server's own
  // repository. Never accept a directory or a remote from the client.
  const g = await projectGit(await listRepos(slug), { adminRepo: process.env.ADMIN_REPO || "/opt/project" });
  if (g.state !== "ok" || g.app !== expected.app || g.own !== expected.own || g.branch !== expected.branch ||
      g.commits[0]?.sha !== expected.sha || !g.sync?.origin || g.sync.behind || (g.sync.onOrigin && !g.sync.ahead)) {
    refreshPanelGit();
    return Response.json({ error: "The checkout or sync status changed. Review the refreshed Git section." }, { status: 409 });
  }
  const env = g.own ? {} : await gitRemoteEnv(slug, g.app);
  const timeoutMs = await pushTimeoutMs(g.dir);
  return pushStream(async onStart => {
    try {
      return await pushBranch(g.dir, { kind: "all" }, env, { timeoutMs, onStart, expected });
    } finally {
      refreshPanelGit();
    }
  });
}
