// Consent screen: an MCP client (Claude, Claude Code, ...) sent the user here to approve a connection.
import { ArrowLeftRight, Check, Mail, ShieldCheck } from "lucide-react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { Submit } from "@/components/client";
import { checkAuthorize, clientLabel, originOf } from "@/lib/oauth";
import { requireUser } from "@/lib/session";
import { decide } from "./actions";

export const metadata = { title: "Connect an app" };

const PARAMS = ["response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "resource", "scope"];
const host = (u: string) => { try { return new URL(u).host || u; } catch { return u; } };

export default async function Authorize({ searchParams }: PageProps<"/oauth/authorize">) {
  const session = await requireUser();
  const sp = await searchParams;
  const params = Object.fromEntries(PARAMS.filter((k) => typeof sp[k] === "string").map((k) => [k, sp[k] as string]));
  const r = await checkAuthorize(params, originOf(await headers()));
  if ("redirect" in r) redirect(r.redirect);

  if ("pageError" in r) {
    return (
      <div className="consent">
        <div className="consent-card">
          <h1>Can&apos;t connect this app</h1>
          <p className="muted">{r.pageError}</p>
          <div className="consent-actions"><a className="btn" href="/settings">Go to Connections</a></div>
        </div>
      </div>
    );
  }

  const app = clientLabel(r.ok.client);
  const back = host(r.ok.redirectUri);
  const who = session.user?.name || session.user?.email || "you";
  return (
    <div className="consent">
      <form action={decide} className="consent-card">
        <div className="consent-logos" aria-hidden>
          <span className="consent-logo app">{app.slice(0, 1).toUpperCase()}</span>
          <ArrowLeftRight size={16} strokeWidth={1.75} className="muted" />
          <span className="consent-logo nw">n</span>
        </div>
        <h1><strong>{app}</strong> wants to connect to your netWorth</h1>
        <p className="muted small">Signed in as {who}</p>
        <ul className="consent-list">
          <li><Check size={15} strokeWidth={2} aria-hidden />See your contacts, companies, applications, drafts, templates and profile</li>
          <li><Check size={15} strokeWidth={2} aria-hidden />Add and change them, write drafts and run Batch AI, like you can in the app</li>
          <li><ShieldCheck size={15} strokeWidth={2} aria-hidden />It&apos;s told to check with you before deleting anything for good</li>
          <li><Mail size={15} strokeWidth={2} aria-hidden />It can&apos;t send anything: you still send every email</li>
        </ul>
        <p className="muted small">After you allow it, you&apos;ll go back to <strong>{back}</strong>. Disconnect it any time under Connections.</p>
        {Object.entries(params).map(([k, v]) => <input key={k} type="hidden" name={`p_${k}`} value={v} />)}
        <div className="consent-actions">
          <button className="btn" name="allow" value="0">Cancel</button>
          <Submit className="btn btn-primary" name="allow" value="1" pending="Connecting…" autoFocus>Allow</Submit>
        </div>
      </form>
    </div>
  );
}
