// RFC 8414: where to register, authorize and get tokens.
import { CORS, authorizationServerMetadata, json, originOf } from "@/lib/oauth";

export const GET = (req: Request) => json(authorizationServerMetadata(originOf(req.headers, req.url)));
export const OPTIONS = () => new Response(null, { status: 204, headers: CORS });
