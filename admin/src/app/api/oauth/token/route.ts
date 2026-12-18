import { mcpRoutes } from "@/lib/mcp";

export const dynamic = "force-dynamic";

/** The Claude connector's token endpoint (form-encoded): a code with its PKCE verifier, or a refresh token (rotated). */
export const POST = (req: Request) => mcpRoutes().token(req);
