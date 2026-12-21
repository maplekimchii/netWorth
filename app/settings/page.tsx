// Settings › Connections: connect Claude (and other MCP apps) over OAuth, see and disconnect connected apps, and API keys.
import { headers } from "next/headers";
import { ConfirmButton, CopyField, NewKeyForm } from "@/components/client";
import { niceDate } from "@/lib/format";
import { clientLabel, listConnections, listKeys, mcpUrl, originOf } from "@/lib/oauth";
import { requireUser } from "@/lib/session";
import { createApiKey, deleteApiKey, disconnectApp } from "./actions";

export const metadata = { title: "Connections" };

const ago = (d: Date | null) => {
  if (!d) return "never used";
  const min = Math.round((Date.now() - d.getTime()) / 60_000);
  if (min < 2) return "used just now";
  if (min < 60) return `used ${min} min ago`;
  if (min < 24 * 60) return `used ${Math.round(min / 60)} h ago`;
  return `used ${niceDate(d)}`;
};
const host = (u: string) => { try { return new URL(u).host; } catch { return ""; } };

export default async function SettingsPage() {
  await requireUser();
  const url = mcpUrl(originOf(await headers()));
  const [apps, keys] = await Promise.all([listConnections(), listKeys()]);
  const legacy = (process.env.MCP_TOKEN ?? "").length >= 32;
  return (
    <div className="page-narrow">
      <div className="page-head">
        <div><h1>Connections</h1><p className="sub">Connect Claude and other apps to netWorth. They get the same tools as the Assistant.</p></div>
      </div>
      <div className="stack">
        <section className="card">
          <div className="card-head"><h2>Connect Claude</h2><span className="meta">MCP · OAuth</span></div>
          <div className="card-body stack" style={{ gap: 16 }}>
            <div>
              <div className="field-label">Server URL</div>
              <CopyField value={url} label="MCP server URL" />
            </div>
            <div className="connect-steps">
              <div>
                <h3>Claude <span className="hint">claude.ai, desktop, mobile, Duet</span></h3>
                <ol className="small">
                  <li>In Claude, open <strong>Settings › Connectors</strong> and choose <strong>Add custom connector</strong>.</li>
                  <li>Name it <strong>netWorth</strong>, paste the server URL, and add it. Leave the OAuth fields empty.</li>
                  <li>Click <strong>Connect</strong>, sign in here with GitHub if asked, and choose <strong>Allow</strong>.</li>
                </ol>
                <p className="muted small">Connectors you add on claude.ai follow your account into the desktop and mobile apps.</p>
              </div>
              <div>
                <h3>Claude Code</h3>
                <CopyField value={`claude mcp add --transport http networth ${url}`} label="Claude Code command" />
                <p className="muted small">Then run <code>/mcp</code> in Claude Code, pick <strong>networth</strong> and choose Authenticate. Your browser opens this page to approve.</p>
              </div>
            </div>
          </div>
        </section>

        <section className="card">
          <div className="card-head"><h2>Connected apps</h2><span className="meta">{apps.length || "None yet"}</span></div>
          {apps.length ? (
            <ul className="list">
              {apps.map((a) => (
                <li key={a.id} className={a.live ? undefined : "dim"}>
                  <span className="app-mark" aria-hidden>{clientLabel(a).slice(0, 1).toUpperCase()}</span>
                  <div className="grow">
                    <div className="title">{clientLabel(a)}</div>
                    <div className="sub">
                      {[host(a.uri) || host(a.redirectUris[0] ?? ""), `connected ${niceDate(a.createdAt)}`, ago(a.lastUsedAt), a.live ? "" : "signed out"].filter(Boolean).join(" · ")}
                    </div>
                  </div>
                  <form action={disconnectApp}>
                    <ConfirmButton className="btn btn-sm" name="id" value={a.id} confirm={`Disconnect ${clientLabel(a)}? It loses access right away; connect again from the app to undo.`}>Disconnect</ConfirmButton>
                  </form>
                </li>
              ))}
            </ul>
          ) : (
            <div className="card-body"><p className="muted small">Apps you allow show up here. Disconnecting one signs it out immediately.</p></div>
          )}
        </section>

        <section className="card">
          <div className="card-head"><h2>API keys</h2><span className="meta">For apps without OAuth</span></div>
          <div className="card-body stack" style={{ gap: 12 }}>
            <p className="muted small">The Outlook add-in and scripts send a key as <code>Authorization: Bearer &lt;key&gt;</code> to {url} or <code>/api/addin</code>. A key works until you delete it.</p>
            <NewKeyForm action={createApiKey} />
          </div>
          {keys.length > 0 && (
            <ul className="list" style={{ borderTop: "1px solid var(--line-soft)" }}>
              {keys.map((k) => (
                <li key={k.id}>
                  <div className="grow">
                    <div className="title">{k.name}</div>
                    <div className="sub"><code>nwk_…{k.hint}</code> · created {niceDate(k.createdAt)} · {ago(k.lastUsedAt)}</div>
                  </div>
                  <form action={deleteApiKey}>
                    <ConfirmButton className="btn btn-sm" name="id" value={k.id} confirm={`Delete the key "${k.name}"? Anything using it stops working.`}>Delete</ConfirmButton>
                  </form>
                </li>
              ))}
            </ul>
          )}
          {legacy && (
            <div className="card-body" style={{ borderTop: "1px solid var(--line-soft)" }}>
              <p className="note">The old <code>MCP_TOKEN</code> environment variable is set in Vercel and still works as a key. Once everything uses OAuth or a key from here, remove it from Vercel.</p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
