import { mcpRoutes } from "@/lib/mcp";

export const dynamic = "force-dynamic";

/** The authorization server's metadata (RFC 8414), path-appended to the issuer, for clients that look there. */
export const GET = (req: Request) => mcpRoutes().authServerMetadata(req, false);
