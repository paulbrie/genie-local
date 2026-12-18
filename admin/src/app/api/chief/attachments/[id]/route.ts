import { attachRoutes } from "@/lib/chief";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * An attachment's bytes, by its id only (never a path): for anyone signed in once its message is sent, its sender
 * before. Its detected type, nosniff, a sandboxing CSP; one Range → 206 from disk; ?download=1 to save it.
 */
export async function GET(req: Request, ctx: Ctx) {
  return attachRoutes().serve(req, (await ctx.params).id);
}

export async function HEAD(req: Request, ctx: Ctx) {
  return attachRoutes().serve(req, (await ctx.params).id);
}

/** Its sender drops an upload not sent with a message (src/lib/chief/attach-api.ts). */
export async function DELETE(req: Request, ctx: Ctx) {
  return attachRoutes().remove(req, (await ctx.params).id);
}
