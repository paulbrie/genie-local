import { chatRoutes } from "@/lib/chief";

export const dynamic = "force-dynamic";

/**
 * `{ action: "close" | "reopen" }`, or `{ action: "project", project: <folder name> | null }`: an admin of the server's
 * only (403 otherwise; src/lib/chief/chat-api.ts).
 */
export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return chatRoutes().patch(req, id);
}
