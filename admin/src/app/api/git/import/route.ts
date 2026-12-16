// The Git tab of a project with no repository: Import (src/lib/git-import.ts), a clone in the background.
//   GET    ?project=                          → { folder, job }   (job: the import under way or just ended, or null)
//   POST   {project, url, branch?, token?}    → 202 { job }       (a folder not empty: 409 { error, entries, more })
//   DELETE {project}                          → { job }           (cancel: git stopped, the folder as it was)
// The token is never sent back, nor written anywhere but encrypted in git_credentials once the clone is in place.
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { cancelImport, folderState, GitSetupError, importJob, startImport } from "@/lib/git-import";
import { requireAdmin } from "@/lib/require-admin";

export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "no-store" };

const fail = (err: unknown) =>
  err instanceof GitSetupError
    ? NextResponse.json({ error: err.message, ...err.extra }, { status: err.status })
    : NextResponse.json(
        { error: err instanceof z.ZodError ? "bad request" : err instanceof Error ? err.message : String(err) },
        { status: 400 },
      );

async function admin() {
  try {
    await requireAdmin();
    return null;
  } catch {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
}

export async function GET(req: NextRequest) {
  const denied = await admin();
  if (denied) return denied;
  const project = req.nextUrl.searchParams.get("project") ?? "";
  try {
    return NextResponse.json({ folder: await folderState(project), job: importJob(project) }, { headers: noStore });
  } catch (err) {
    return fail(err);
  }
}

const Post = z.object({
  project: z.string().min(1).max(200),
  url: z.string().min(1).max(500),
  branch: z.string().max(200).nullish(),
  token: z.string().max(500).nullish(),
});

export async function POST(req: NextRequest) {
  const denied = await admin();
  if (denied) return denied;
  try {
    const b = Post.parse(await req.json());
    const job = await startImport(b.project, { url: b.url, branch: b.branch, token: b.token });
    return NextResponse.json({ job }, { status: 202, headers: noStore });
  } catch (err) {
    return fail(err);
  }
}

export async function DELETE(req: NextRequest) {
  const denied = await admin();
  if (denied) return denied;
  try {
    const b = z.object({ project: z.string().min(1).max(200) }).parse(await req.json());
    return NextResponse.json({ job: cancelImport(b.project) }, { headers: noStore });
  } catch (err) {
    return fail(err);
  }
}
