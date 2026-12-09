// Bearer-token gate for the routes proxy.ts skips (MCP, Outlook add-in): "Authorization: Bearer $MCP_TOKEN".
import { createHash, timingSafeEqual } from "node:crypto";

const digest = (s: string) => createHash("sha256").update(s).digest();

export function authorized(req: Request) {
  const token = process.env.MCP_TOKEN;
  const got = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  return !!token && token.length >= 32 && timingSafeEqual(digest(got), digest(token));
}
