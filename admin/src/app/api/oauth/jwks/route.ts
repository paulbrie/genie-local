import { mcpRoutes } from "@/lib/mcp";

export const dynamic = "force-dynamic";

/** An empty key set: the OpenID-style discovery document must name one, and no ID token is ever signed here. */
export const GET = () => mcpRoutes().jwks();
