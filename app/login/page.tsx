import { signIn } from "@/auth";

/** Only a path on this site: after sign-in we go back there (e.g. to /oauth/authorize mid-connect), never elsewhere. */
function backTo(callbackUrl: unknown): string {
  const raw = typeof callbackUrl === "string" ? callbackUrl : "";
  try {
    const u = new URL(raw, "http://x");
    const path = u.pathname + u.search;
    return path.startsWith("/") && !path.startsWith("//") && !path.startsWith("/login") ? path : "/";
  } catch {
    return "/";
  }
}

export default async function Login({ searchParams }: PageProps<"/login">) {
  const { error, callbackUrl } = await searchParams;
  const redirectTo = backTo(callbackUrl);
  const connecting = redirectTo.startsWith("/oauth/authorize");
  return (
    <div className="page-narrow">
      <h1>Sign in</h1>
      {connecting && <p className="sub">Sign in to netWorth to finish connecting the app.</p>}
      {error === "AccessDenied" && <div className="flash" role="alert">That GitHub account is not allowed.</div>}
      {error && error !== "AccessDenied" && <div className="flash" role="alert">Sign-in failed: {String(error)}</div>}
      <form action={async () => { "use server"; await signIn("github", { redirectTo }); }}>
        <button className="btn btn-primary">Sign in with GitHub</button>
      </form>
    </div>
  );
}
