import { mcpRoutes } from "@/lib/mcp";

export const dynamic = "force-dynamic";

/**
 * The Claude connector's MCP endpoint (src/lib/mcp, AGENTS.md "The Claude connector"): Anthropic's servers only, a
 * bearer token from this server's own OAuth (401 with the resource metadata's address without one), then the official
 * SDK, stateless, JSON answers. The proxy lets it past the session (proxy-rules.ts), never past its origin check.
 */
export const POST = (req: Request) => mcpRoutes().mcp(req);

/** POST only: no SSE stream, no sessions (405, as MCP asks of a server without them). */
const notAllowed = () => mcpRoutes().methodNotAllowed();
export { notAllowed as GET, notAllowed as PUT, notAllowed as PATCH, notAllowed as DELETE, notAllowed as OPTIONS };
