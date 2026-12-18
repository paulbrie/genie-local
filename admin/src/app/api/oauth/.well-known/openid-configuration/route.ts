import { mcpRoutes } from "@/lib/mcp";

export const dynamic = "force-dynamic";

/**
 * The authorization server's metadata where a client looks third for an issuer with a path (<issuer>/.well-known/
 * openid-configuration, the one of the three inside /admin): OAuth's fields plus the three OpenID Connect discovery
 * requires (src/lib/mcp/core.ts authServerMetadata).
 */
export const GET = (req: Request) => mcpRoutes().authServerMetadata(req, true);
