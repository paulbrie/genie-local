// POST: a bug report or an idea from whoever is signed in, sent to Genie: an issue in this server's tracker project,
// and a notice to its admins (an email and a chat message through genie-notify). The admin keeps no copy.
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { FEEDBACK_BODY_MAX, FEEDBACK_KINDS, FEEDBACK_TITLE_MAX, feedbackIssue, feedbackNotice, refOf } from "@/lib/feedback-core";
import { callGenieTool, GenieError, hasGenieService } from "@/lib/genie-mcp";
import { readGenieIdentity } from "@/lib/genie-sso-core";
import { requestHost } from "@/lib/request-host.mjs";
import { readSessionToken, SESSION_COOKIE, sessionEmail } from "@/lib/session";
import { describeUserAgent } from "@/lib/user-agent";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  kind: z.enum(FEEDBACK_KINDS),
  title: z.string().trim().min(3, "Give it a title.").max(FEEDBACK_TITLE_MAX),
  body: z.string().max(FEEDBACK_BODY_MAX).default(""),
  page: z.string().max(2000).optional(),
  screen: z.string().max(40).optional(),
});

/** GET: whether this server can send reports (Genie's tracker is set up). */
export async function GET() {
  return NextResponse.json({ ok: await hasGenieService("tracker") }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(req: NextRequest) {
  const session = await readSessionToken(req.cookies.get(SESSION_COOKIE)?.value);
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "That report isn't right." }, { status: 400 });
  const { kind, title, body, page, screen } = parsed.data;

  const identity = readGenieIdentity();
  const ctx = {
    who: sessionEmail(session.sub),
    page: page ?? null,
    server: identity?.publicOrigin ?? (requestHost(req.headers.get("host")) || null),
    build: process.env.ADMIN_BUILT_COMMIT?.slice(0, 7) || null,
    browser: describeUserAgent(req.headers.get("user-agent")) || null,
    screen: screen ?? null,
    when: new Date(),
  };
  const issue = feedbackIssue(kind, title, body, ctx);
  let ref: string | null;
  try {
    ref = refOf(await callGenieTool("tracker", "tracker_create_issue", { title: issue.title, description: issue.description, status: issue.status }));
  } catch (e) {
    const message = e instanceof GenieError ? e.message : "Couldn't send it to Genie.";
    console.error("[feedback] tracker", e);
    return NextResponse.json({ error: message }, { status: e instanceof GenieError ? 502 : 500 });
  }
  // The admins' notice: best effort, the report is filed either way.
  const notice = feedbackNotice(kind, title, body, ctx, ref);
  const notified = (
    await Promise.all([
      callGenieTool("notify", "notify_send_email", { subject: notice.subject, body: notice.body }).then(() => true, (e) => (console.warn("[feedback] email", e instanceof Error ? e.message : e), false)),
      callGenieTool("notify", "notify_send_chat_message", { message: notice.chat }).then(() => true, (e) => (console.warn("[feedback] chat", e instanceof Error ? e.message : e), false)),
    ])
  ).some(Boolean);
  console.log(`[feedback] ${kind} from ${ctx.who ?? "the shared login"}${ref ? ` filed as ${ref}` : ""}${notified ? "" : " (the admins' notice failed)"}`);
  return NextResponse.json({ ok: true, ref, notified });
}
