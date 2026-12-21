// OAuth 2.1 authorization server for the MCP endpoint, so Claude (claude.ai, Duet, Desktop, Code) connects like any app:
// discovery (RFC 9728 + RFC 8414) → client registration (RFC 7591, or a client metadata document URL) → the user approves on
// /oauth/authorize (signed in with GitHub) → code + PKCE (S256) → access token (1 h) + rotating refresh token.
// Also API keys for clients that only take a fixed bearer token (the Outlook add-in, scripts). Secrets are stored as SHA-256.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, desc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { connections, oauthClients, tokens } from "@/db/schema";

const CODE_TTL = 10 * 60_000;
const ACCESS_TTL = 60 * 60_000;
const REFRESH_TTL = 180 * 24 * 60 * 60_000;
const SCOPE = "networth";

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const secret = (prefix: string) => `${prefix}_${randomBytes(32).toString("base64url")}`;
const later = (ms: number) => new Date(Date.now() + ms);
const safeEqual = (a: string, b: string) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

// --- where we are: the public origin, from the request (Vercel sets x-forwarded-*) ---

export function originOf(h: Headers, url?: string): string {
  if (process.env.AUTH_URL) return new URL(process.env.AUTH_URL).origin;
  const host = h.get("x-forwarded-host") ?? h.get("host");
  if (!host) return new URL(url ?? "http://localhost:3000").origin;
  const proto = h.get("x-forwarded-proto")?.split(",")[0] ?? (/^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? "http" : "https");
  return `${proto}://${host}`;
}

export const mcpUrl = (origin: string) => `${origin}/api/mcp`;
export const resourceMetadataUrl = (origin: string) => `${origin}/.well-known/oauth-protected-resource/api/mcp`;

export function protectedResourceMetadata(origin: string) {
  return {
    resource: mcpUrl(origin), authorization_servers: [origin], scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"], resource_name: "netWorth",
  };
}

export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/register`,
    revocation_endpoint: `${origin}/api/oauth/revoke`,
    scopes_supported: [SCOPE],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    code_challenge_methods_supported: ["S256"],
    client_id_metadata_document_supported: true,
    service_documentation: `${origin}/settings`,
  };
}

/** Browser-based clients (MCP Inspector, web apps) call discovery, registration and token endpoints cross-origin. */
export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
  "Access-Control-Max-Age": "86400",
};
export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...CORS, "Cache-Control": "no-store", ...headers } });

export class OAuthError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message); }
  body() { return { error: this.code, error_description: this.message }; }
}

/** OAuth bodies are form-encoded; some clients send JSON. */
export async function readForm(req: Request): Promise<URLSearchParams> {
  if (req.headers.get("content-type")?.includes("application/json")) {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    return new URLSearchParams(Object.entries(body ?? {}).map(([k, v]) => [k, String(v)]));
  }
  return new URLSearchParams(await req.text());
}

// --- redirect URIs ---

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])$/;

function validRedirect(uri: string): boolean {
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (u.hash) return false;
  if (u.protocol === "https:") return true;
  if (u.protocol === "http:") return LOOPBACK.test(u.hostname);
  return /^[a-z][a-z0-9+.-]*\.[a-z0-9+.-]+:$/.test(u.protocol); // private-use scheme of a native app, e.g. com.example.app:
}

/** Exact match, except a loopback redirect may use any port (RFC 8252 §7.3): native apps pick a free one per sign-in. */
export function redirectAllowed(registered: string[], uri: string): boolean {
  if (registered.includes(uri)) return true;
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (u.protocol !== "http:" || !LOOPBACK.test(u.hostname)) return false;
  return registered.some((r) => {
    try {
      const v = new URL(r);
      return v.protocol === "http:" && v.hostname === u.hostname && v.pathname === u.pathname && v.search === u.search;
    } catch { return false; }
  });
}

// --- clients ---

type Client = typeof oauthClients.$inferSelect;
const strArr = (v: unknown) => (Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null);
const httpsUrl = (s: string) => { try { return new URL(s).protocol === "https:"; } catch { return false; } };

/** RFC 7591 dynamic registration. Public clients (PKCE only) by default; a secret when the client asks for one. */
export async function registerClient(body: Record<string, unknown>) {
  const uris = strArr(body.redirect_uris);
  if (!uris?.length) throw new OAuthError("invalid_redirect_uri", "redirect_uris must be a non-empty array of strings.");
  const bad = uris.find((u) => !validRedirect(u));
  if (bad) throw new OAuthError("invalid_redirect_uri", `Not an allowed redirect URI: ${bad} (https, http on localhost, or an app scheme).`);
  const method = typeof body.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method : "none";
  if (!["none", "client_secret_post", "client_secret_basic"].includes(method))
    throw new OAuthError("invalid_client_metadata", `Unsupported token_endpoint_auth_method: ${method}`);
  const grants = strArr(body.grant_types) ?? ["authorization_code", "refresh_token"];
  if (grants.some((g) => !["authorization_code", "refresh_token"].includes(g)))
    throw new OAuthError("invalid_client_metadata", "Only authorization_code and refresh_token grants are supported.");
  const name = String(body.client_name ?? "").trim().slice(0, 100);
  const uri = typeof body.client_uri === "string" && httpsUrl(body.client_uri) ? body.client_uri : "";

  // registrations nobody approved within a day are clutter
  await db.delete(oauthClients).where(and(lt(oauthClients.createdAt, later(-24 * 60 * 60_000)),
    sql`not exists (select 1 from ${connections} where ${connections.clientId} = ${oauthClients.id})`, sql`${oauthClients.id} not like 'https://%'`));

  const id = `nwc_${randomBytes(16).toString("base64url")}`;
  const clientSecret = method === "none" ? null : secret("nws");
  await db.insert(oauthClients).values({ id, name, uri, redirectUris: uris, secretHash: clientSecret && sha256(clientSecret) });
  return {
    client_id: id, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name || undefined, client_uri: uri || undefined,
    redirect_uris: uris, grant_types: grants, response_types: ["code"], token_endpoint_auth_method: method,
    ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
  };
}

/** A client_id that is an https URL names its own metadata document (Client ID Metadata Documents); fetched and cached. */
async function fetchClientDocument(id: string): Promise<Client> {
  let doc: Record<string, unknown>;
  try {
    const r = await fetch(id, { headers: { Accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const text = await r.text();
    if (text.length > 20_000) throw new Error("too large");
    doc = JSON.parse(text);
  } catch (e) {
    throw new OAuthError("invalid_client", `Couldn't load the app's details from ${id} (${(e as Error).message}).`);
  }
  if (doc.client_id !== id) throw new OAuthError("invalid_client", "The app's metadata document names a different client_id.");
  const uris = strArr(doc.redirect_uris);
  if (!uris?.length || uris.some((u) => !validRedirect(u))) throw new OAuthError("invalid_client", "The app's metadata document has no valid redirect_uris.");
  const row = {
    id, name: String(doc.client_name ?? "").slice(0, 100), redirectUris: uris,
    uri: typeof doc.client_uri === "string" && httpsUrl(doc.client_uri) ? doc.client_uri : "",
  };
  const [saved] = await db.insert(oauthClients).values(row)
    .onConflictDoUpdate({ target: oauthClients.id, set: { name: row.name, uri: row.uri, redirectUris: row.redirectUris } }).returning();
  return saved;
}

export async function getClient(id: string, { refresh = false } = {}): Promise<Client | null> {
  if (!id) return null;
  const [c] = await db.select().from(oauthClients).where(eq(oauthClients.id, id));
  if (id.startsWith("https://") && httpsUrl(id) && (!c || refresh)) return fetchClientDocument(id);
  return c ?? null;
}

/** What the consent screen shows: the app's name, or failing that the host it sends you back to. */
export function clientLabel(c: { name: string; uri: string; redirectUris: string[]; clientId?: string; id?: unknown }): string {
  if (c.name) return c.name;
  for (const u of [c.uri, c.clientId ?? String(c.id ?? ""), ...c.redirectUris]) {
    try { const h = new URL(u).hostname; if (h) return h; } catch { /* next */ }
  }
  return "An app";
}

// --- authorize ---

export type AuthorizeRequest = { client: Client; redirectUri: string; state: string; challenge: string; resource: string; scope: string };

/** Errors before the redirect URI is trusted are shown on the page (never redirected); later ones go back to the app. */
export async function checkAuthorize(p: Record<string, string>, origin: string):
  Promise<{ ok: AuthorizeRequest } | { pageError: string } | { redirect: string }> {
  let client: Client | null;
  try {
    client = await getClient(p.client_id ?? "", { refresh: true });
  } catch (e) {
    return { pageError: (e as Error).message };
  }
  if (!client) return { pageError: "This app isn't registered with netWorth. Start connecting again from the app." };
  const redirectUri = p.redirect_uri || (client.redirectUris.length === 1 ? client.redirectUris[0] : "");
  if (!redirectUri || !redirectAllowed(client.redirectUris, redirectUri))
    return { pageError: "The app asked to send you back to an address it didn't register, so netWorth stopped here." };
  const back = (error: string, description: string) => ({ redirect: withParams(redirectUri, { error, error_description: description, state: p.state, iss: origin }) });
  if (p.response_type !== "code") return back("unsupported_response_type", "Only response_type=code is supported.");
  if (!p.code_challenge || p.code_challenge_method !== "S256") return back("invalid_request", "PKCE with code_challenge_method=S256 is required.");
  if (!/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge)) return back("invalid_request", "code_challenge must be a base64url SHA-256.");
  if (p.resource && !sameOrigin(p.resource, origin)) return back("invalid_target", "Unknown resource.");
  return { ok: { client, redirectUri, state: p.state ?? "", challenge: p.code_challenge, resource: p.resource ?? "", scope: SCOPE } };
}

function sameOrigin(u: string, origin: string) {
  try { return new URL(u).origin === origin; } catch { return false; }
}

function withParams(uri: string, params: Record<string, string | undefined>) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  return u.toString();
}

/** The user said yes: one connection per app (reconnecting reuses it), and a one-time code for the app. */
export async function approve(req: AuthorizeRequest, origin: string): Promise<string> {
  const [conn] = await db.insert(connections).values({ clientId: req.client.id })
    .onConflictDoUpdate({ target: connections.clientId, set: { clientId: req.client.id } }).returning();
  const code = secret("nwcode");
  await db.insert(tokens).values({
    hash: sha256(code), kind: "code", connectionId: conn.id, expiresAt: later(CODE_TTL),
    data: { redirectUri: req.redirectUri, challenge: req.challenge, resource: req.resource },
  });
  return withParams(req.redirectUri, { code, state: req.state, iss: origin });
}

export const deny = (req: AuthorizeRequest, origin: string) =>
  withParams(req.redirectUri, { error: "access_denied", error_description: "The user declined.", state: req.state, iss: origin });

// --- token endpoint ---

/** client_secret_basic, client_secret_post, or a public client naming itself with client_id. */
function clientCredentials(form: URLSearchParams, authorization: string | null) {
  const basic = authorization?.match(/^Basic\s+(.+)$/i);
  if (basic) {
    const [id, pw] = Buffer.from(basic[1], "base64").toString().split(":");
    return { id: decodeURIComponent(id ?? ""), secret: decodeURIComponent(pw ?? "") };
  }
  return { id: form.get("client_id") ?? "", secret: form.get("client_secret") ?? "" };
}

async function authenticateClient(form: URLSearchParams, authorization: string | null): Promise<Client> {
  const cred = clientCredentials(form, authorization);
  const client = await getClient(cred.id);
  if (!client) throw new OAuthError("invalid_client", "Unknown client.", 401);
  if (client.secretHash && !(cred.secret && safeEqual(sha256(cred.secret), client.secretHash)))
    throw new OAuthError("invalid_client", "Wrong client secret.", 401);
  return client;
}

async function issue(connectionId: number) {
  const access = secret("nwat");
  const refresh = secret("nwrt");
  await db.insert(tokens).values([
    { hash: sha256(access), kind: "access", connectionId, expiresAt: later(ACCESS_TTL) },
    { hash: sha256(refresh), kind: "refresh", connectionId, expiresAt: later(REFRESH_TTL) },
  ]);
  await db.delete(tokens).where(and(eq(tokens.connectionId, connectionId), lt(tokens.expiresAt, new Date())));
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL / 1000, refresh_token: refresh, scope: SCOPE };
}

/** Takes a single-use token of this kind that belongs to this client, or throws invalid_grant. */
async function consume(raw: string, kind: "code" | "refresh", client: Client) {
  const [row] = await db.delete(tokens).where(and(eq(tokens.hash, sha256(raw)), eq(tokens.kind, kind))).returning();
  if (!row || !row.connectionId || (row.expiresAt && row.expiresAt < new Date()))
    throw new OAuthError("invalid_grant", kind === "code" ? "The code is invalid, used or expired." : "The refresh token is invalid or expired.");
  const [conn] = await db.select().from(connections).where(eq(connections.id, row.connectionId));
  if (!conn || conn.clientId !== client.id) throw new OAuthError("invalid_grant", "This grant was issued to another client.");
  return row;
}

export async function token(form: URLSearchParams, authorization: string | null) {
  const grant = form.get("grant_type");
  if (grant !== "authorization_code" && grant !== "refresh_token")
    throw new OAuthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token.");
  const client = await authenticateClient(form, authorization);
  if (grant === "authorization_code") {
    const row = await consume(form.get("code") ?? "", "code", client);
    const d = row.data ?? {};
    if ((form.get("redirect_uri") ?? d.redirectUri) !== d.redirectUri) throw new OAuthError("invalid_grant", "redirect_uri doesn't match the authorization request.");
    const verifier = form.get("code_verifier") ?? "";
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw new OAuthError("invalid_request", "code_verifier is missing or malformed.");
    if (createHash("sha256").update(verifier).digest("base64url") !== d.challenge) throw new OAuthError("invalid_grant", "PKCE verification failed.");
    return issue(row.connectionId!);
  }
  const row = await consume(form.get("refresh_token") ?? "", "refresh", client); // rotation: the old one is gone
  return issue(row.connectionId!);
}

/** RFC 7009: always succeeds; revoking a refresh token ends the whole connection's tokens. */
export async function revoke(raw: string) {
  if (!raw) return;
  const [row] = await db.delete(tokens).where(and(eq(tokens.hash, sha256(raw)), inArray(tokens.kind, ["access", "refresh"]))).returning();
  if (row?.kind === "refresh" && row.connectionId) await db.delete(tokens).where(eq(tokens.connectionId, row.connectionId));
}

// --- checking a bearer token on /api/mcp and /api/addin ---

const bearerOf = (req: Request) => req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1].trim() ?? "";

/** An OAuth access token, an API key, or the legacy MCP_TOKEN env var. Marks what was used (at most once a minute). */
export async function verifyBearer(req: Request): Promise<boolean> {
  const got = bearerOf(req);
  if (!got) return false;
  const env = process.env.MCP_TOKEN;
  if (env && env.length >= 32 && safeEqual(got, env)) return true;
  const now = new Date();
  const [row] = await db.select({ id: tokens.id, connectionId: tokens.connectionId, lastUsedAt: tokens.lastUsedAt }).from(tokens)
    .where(and(eq(tokens.hash, sha256(got)), inArray(tokens.kind, ["access", "key"]), or(isNull(tokens.expiresAt), gt(tokens.expiresAt, now))));
  if (!row) return false;
  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > 60_000) {
    await db.update(tokens).set({ lastUsedAt: now }).where(eq(tokens.id, row.id));
    if (row.connectionId) await db.update(connections).set({ lastUsedAt: now }).where(eq(connections.id, row.connectionId));
  }
  return true;
}

export function unauthorized(origin: string, message = "Sign in to netWorth to use this.") {
  return json({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }, 401, {
    "WWW-Authenticate": `Bearer realm="netWorth", resource_metadata="${resourceMetadataUrl(origin)}", scope="${SCOPE}"`,
  });
}

// --- the Settings page ---

export async function listConnections() {
  return db.select({
    id: connections.id, clientId: connections.clientId, name: oauthClients.name, uri: oauthClients.uri, redirectUris: oauthClients.redirectUris,
    createdAt: connections.createdAt, lastUsedAt: connections.lastUsedAt,
    live: sql<boolean>`exists (select 1 from ${tokens} where ${tokens.connectionId} = ${connections.id} and ${tokens.kind} = 'refresh' and ${tokens.expiresAt} > now())`,
  }).from(connections).innerJoin(oauthClients, eq(oauthClients.id, connections.clientId)).orderBy(desc(connections.createdAt));
}

export async function disconnect(id: number) {
  await db.delete(connections).where(eq(connections.id, id));
}

export async function createKey(name: string) {
  const key = secret("nwk");
  await db.insert(tokens).values({ hash: sha256(key), kind: "key", name: name.trim().slice(0, 60) || "API key", hint: key.slice(-4) });
  return key;
}

export const listKeys = () =>
  db.select({ id: tokens.id, name: tokens.name, hint: tokens.hint, createdAt: tokens.createdAt, lastUsedAt: tokens.lastUsedAt })
    .from(tokens).where(eq(tokens.kind, "key")).orderBy(desc(tokens.createdAt));

export async function deleteKey(id: number) {
  await db.delete(tokens).where(and(eq(tokens.id, id), eq(tokens.kind, "key")));
}
