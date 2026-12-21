// MCP endpoint (Streamable HTTP, stateless, JSON responses). Auth: an OAuth access token (lib/oauth.ts), an API key from
// Settings, or the legacy MCP_TOKEN env var. proxy.ts skips this path, so the bearer token is the only gate.
// Without one, the 401 points the client at /.well-known/oauth-protected-resource and it starts the OAuth flow.
import { revalidatePath } from "next/cache";
import { handleRpc } from "@/lib/mcp";
import { CORS, json, originOf, unauthorized, verifyBearer } from "@/lib/oauth";

export const maxDuration = 60; // run_batch works for up to ~40s

export async function POST(req: Request) {
  if (!(await verifyBearer(req))) return unauthorized(originOf(req.headers, req.url));
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }
  let wrote = false;
  const onWrite = () => { wrote = true; };
  const replies = Array.isArray(body)
    ? (await Promise.all(body.map((m) => handleRpc(m, onWrite)))).filter(Boolean)
    : [await handleRpc(body as object, onWrite)].filter(Boolean);
  if (wrote) revalidatePath("/", "layout"); // the open app shows the change
  if (!replies.length) return new Response(null, { status: 202, headers: CORS });
  return json(Array.isArray(body) ? replies : replies[0]);
}

// No server-to-client stream and no sessions: GET and DELETE aren't offered (allowed by the Streamable HTTP spec).
export function GET() {
  return new Response(null, { status: 405, headers: { ...CORS, Allow: "POST, OPTIONS" } });
}

export const OPTIONS = () => new Response(null, { status: 204, headers: CORS });
