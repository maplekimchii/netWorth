// RFC 7009 token revocation. Always 200, whether or not the token existed.
import { CORS, json, readForm, revoke } from "@/lib/oauth";

export async function POST(req: Request) {
  await revoke((await readForm(req)).get("token") ?? "");
  return json({});
}

export const OPTIONS = () => new Response(null, { status: 204, headers: CORS });
