import { mcpRoutes } from "@/lib/mcp";

export const dynamic = "force-dynamic";

/**
 * The consent page's answer (decision=approve|deny): behind the session and the origin check (the proxy's), the owner
 * rule again (src/lib/mcp/api.ts), then back to Claude with a code or access_denied.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return mcpRoutes().consent(req, id);
}
