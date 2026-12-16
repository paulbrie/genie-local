// The Git tab of a project with no repository: Start a new repository (src/lib/git-import.ts).
//   POST {project, remoteUrl?, token?} → { branch, origin, check, apps }   (check: whether origin answers, when given)
// git init on main in the project's folder; files already there stay as they are. The token is never sent back.
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { GitSetupError, initRepo } from "@/lib/git-import";
import { requireAdmin } from "@/lib/require-admin";

export const dynamic = "force-dynamic";

const Post = z.object({
  project: z.string().min(1).max(200),
  remoteUrl: z.string().max(500).nullish(),
  token: z.string().max(500).nullish(),
});

export async function POST(req: NextRequest) {
  try {
    await requireAdmin();
  } catch {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const b = Post.parse(await req.json());
    return NextResponse.json(await initRepo(b.project, { remoteUrl: b.remoteUrl, token: b.token }));
  } catch (err) {
    if (err instanceof GitSetupError) return NextResponse.json({ error: err.message }, { status: err.status });
    const msg = err instanceof z.ZodError ? "bad request" : err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
