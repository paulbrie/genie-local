import { attachRoutes } from "@/lib/chief";

export const dynamic = "force-dynamic";

/** The raw bytes of part n of an upload (its exact length; part 0 is type-checked at once: src/lib/chief/attach-api.ts). */
export async function PUT(req: Request, ctx: { params: Promise<{ id: string; n: string }> }) {
  const { id, n } = await ctx.params;
  return attachRoutes().part(req, id, n);
}
