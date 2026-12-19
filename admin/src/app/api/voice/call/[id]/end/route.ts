import { voiceRoutes } from "@/lib/voice";

export const dynamic = "force-dynamic";

/** A voice call ended by the owner's page ({how}: ended, silence, hidden, error…): once (src/lib/voice/api.ts). */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return voiceRoutes().end(req, id);
}
