// MCP endpoint (Streamable HTTP, stateless, JSON responses). Auth: "Authorization: Bearer $MCP_TOKEN".
// proxy.ts skips this path, so the token is the only gate.
import { revalidatePath } from "next/cache";
import { handleRpc } from "@/lib/mcp";
import { authorized } from "@/lib/token";

export const maxDuration = 60; // run_batch works for up to ~40s

export async function POST(req: Request) {
  if (!authorized(req)) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } }, { status: 401 });
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 });
  }
  let wrote = false;
  const onWrite = () => { wrote = true; };
  const replies = Array.isArray(body)
    ? (await Promise.all(body.map((m) => handleRpc(m, onWrite)))).filter(Boolean)
    : [await handleRpc(body as object, onWrite)].filter(Boolean);
  if (wrote) revalidatePath("/", "layout"); // the open app shows the change
  if (!replies.length) return new Response(null, { status: 202 });
  return Response.json(Array.isArray(body) ? replies : replies[0]);
}

export function GET() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}
