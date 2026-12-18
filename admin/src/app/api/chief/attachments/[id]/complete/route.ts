import { attachRoutes } from "@/lib/chief";

export const dynamic = "force-dynamic";

/** Every part there: the whole checked (size, type, its limit), hashed and kept → `{ attachment }` (src/lib/chief/attach-api.ts). */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return attachRoutes().complete(req, (await ctx.params).id);
}
