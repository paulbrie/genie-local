import { mcpRoutes } from "@/lib/mcp";

export const dynamic = "force-dynamic";

/** The Claude connector's protected resource metadata (RFC 9728): what /api/mcp is and who issues its tokens. */
export const GET = (req: Request) => mcpRoutes().resourceMetadata(req);
