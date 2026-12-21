# 1. Claude connects to the MCP server over OAuth, served by netWorth itself

**Status:** accepted · 2026-12-21

## Context

`/api/mcp` only accepted a fixed `Authorization: Bearer $MCP_TOKEN`. Claude's custom connectors (claude.ai, desktop, mobile,
Duet) have no field for a fixed header: they support OAuth or no auth. Claude Code supports both.

## Decision

netWorth is its own OAuth 2.1 authorization server for the MCP endpoint (`lib/oauth.ts`), following the MCP authorization spec:

- Discovery: `/.well-known/oauth-protected-resource` (RFC 9728) and `/.well-known/oauth-authorization-server` (RFC 8414);
  a 401 from `/api/mcp` carries `WWW-Authenticate: Bearer resource_metadata=…`.
- Clients register dynamically (RFC 7591) or name an https client metadata document as their `client_id`.
- `/oauth/authorize` is a consent screen behind the existing GitHub sign-in. Code + PKCE S256 only.
- Access tokens last 1 hour; refresh tokens 180 days and rotate on use. One connection per app, listed under
  Connections (`/settings`), where disconnecting deletes its tokens.
- API keys (made on the same page) replace `MCP_TOKEN` for clients without OAuth: the Outlook add-in, scripts.
  `MCP_TOKEN` still works until it's removed from Vercel.
- Every secret is stored as its SHA-256 (`tokens` table).

## Rejected

- **Token in the URL** (`/api/mcp/<token>` as a no-auth connector): quick, but the secret lands in logs and history, and
  there's no per-app list or revoke.
- **An external identity provider** (Auth0, WorkOS, …): another account and service for a one-user app. GitHub sign-in
  already proves it's the user, so netWorth only needs to issue tokens.
