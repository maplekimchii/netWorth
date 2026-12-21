// RFC 7591 dynamic client registration: an MCP client registers itself before sending the user to /oauth/authorize.
import { CORS, OAuthError, json, registerClient } from "@/lib/oauth";

export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "invalid_client_metadata", error_description: "Body must be a JSON object." }, 400);
  try {
    return json(await registerClient(body as Record<string, unknown>), 201);
  } catch (e) {
    if (e instanceof OAuthError) return json(e.body(), e.status);
    throw e;
  }
}

export const OPTIONS = () => new Response(null, { status: 204, headers: CORS });
