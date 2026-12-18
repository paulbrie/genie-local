import { mcpRoutes } from "@/lib/mcp";

export const dynamic = "force-dynamic";

/**
 * The Claude connector's authorization endpoint (src/lib/mcp/api.ts): the client, its exact redirect, PKCE S256 and the
 * resource checked, then the owner's browser goes to the consent page (/oauth/consent/<id>, behind the login).
 */
export const GET = (req: Request) => mcpRoutes().authorize(req);
