// Token endpoint: authorization_code (with PKCE) and refresh_token grants. Form-encoded per OAuth; JSON accepted too.
import { CORS, OAuthError, json, readForm, token } from "@/lib/oauth";

export async function POST(req: Request) {
  try {
    return json(await token(await readForm(req), req.headers.get("authorization")));
  } catch (e) {
    if (e instanceof OAuthError) return json(e.body(), e.status, e.status === 401 ? { "WWW-Authenticate": "Basic" } : {});
    throw e;
  }
}

export const OPTIONS = () => new Response(null, { status: 204, headers: CORS });
