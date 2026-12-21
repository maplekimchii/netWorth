// RFC 9728: tells an MCP client which authorization server guards /api/mcp. Served at the root and at /api/mcp's path.
import { CORS, json, originOf, protectedResourceMetadata } from "@/lib/oauth";

export const GET = (req: Request) => json(protectedResourceMetadata(originOf(req.headers, req.url)));
export const OPTIONS = () => new Response(null, { status: 204, headers: CORS });
