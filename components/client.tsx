"use client";
import { Trash2 } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useActionState, useEffect, useState } from "react";
import { useFormStatus } from "react-dom";
import { composeUrl, label as pretty, outlookHtml, safeUrl } from "@/lib/format";

/** A status dropdown styled as a pill that saves as soon as it changes. */
export function StatusSelect({ action, name = "status", current, options, label, hidden }: {
  action: (fd: FormData) => Promise<void>; name?: string; current: string; options: readonly string[];
  label: string; hidden?: Record<string, string>;
}) {
  return (
    <form className="inline" action={action}>
      {Object.entries(hidden ?? {}).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
      <select name={name} defaultValue={current} className={`pill-select s-${current}`} aria-label={label}
        onChange={(e) => e.currentTarget.form?.requestSubmit()}>
        {options.map((s) => <option key={s} value={s}>{pretty(s)}</option>)}
      </select>
    </form>
  );
}

/** Plain select that submits its form on change (referrer pickers, sheet picker). */
export function AutoSelect(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} onChange={(e) => e.currentTarget.form?.requestSubmit()} />;
}

/** Submit button that asks first. For deletes. */
export function ConfirmButton({ confirm, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement> & { confirm: string }) {
  return <button {...rest} onClick={(e) => { if (!window.confirm(confirm)) e.preventDefault(); }} />;
}

/** Submit button that shows a working label while its form's action runs (AI calls take a while). */
export function Submit({ children, pending, className = "btn", ...rest }:
  React.ButtonHTMLAttributes<HTMLButtonElement> & { pending?: string }) {
  const status = useFormStatus();
  return (
    <button className={className} {...rest} disabled={status.pending || rest.disabled}>
      {status.pending && pending ? pending : children}
    </button>
  );
}

export function Flash() {
  const msg = useSearchParams().get("flash");
  return msg ? <div className="flash" role="status">{msg}</div> : null;
}

export function NavLink({ href, children, count }: { href: string; children: React.ReactNode; count?: number }) {
  const path = usePathname();
  const current = href === "/" ? path === "/" : path.startsWith(href);
  return (
    <Link className="nav-link" href={href} aria-current={current ? "page" : undefined}>
      {children}{count ? <span className="count" aria-label={`${count} due`}>{count}</span> : null}
    </Link>
  );
}


/** Opens the email in Outlook on the web. A body too long for a URL is copied to the clipboard instead. */
function copyBody(body: string) {
  void navigator.clipboard.write([new ClipboardItem({
    "text/html": new Blob([outlookHtml(body)], { type: "text/html" }),
    "text/plain": new Blob([body], { type: "text/plain" }),
  })]);
}

export function OpenInOutlook({ to, subject, body }: { to: string; subject: string; body: string }) {
  return (
    <a className="btn btn-sm btn-primary" target="_blank" rel="noopener" href={composeUrl(to, subject, "")}
      title="Body is copied: paste it into the message with Cmd/Ctrl+V" onClick={() => copyBody(body)}>
      Send in Outlook (paste body)
    </a>
  );
}

/** Opens the person's LinkedIn profile (or a LinkedIn search for them) with the message copied, ready to paste. */
export function OpenInLinkedin({ url, name, body, primary }: { url: string; name: string; body: string; primary: boolean }) {
  const href = safeUrl(url) !== "#" ? safeUrl(url)
    : `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(name)}`;
  return (
    <a className={`btn btn-sm ${primary ? "btn-primary" : ""}`} target="_blank" rel="noopener" href={href}
      title="Message is copied: paste it into LinkedIn with Cmd/Ctrl+V" onClick={() => void navigator.clipboard.writeText(body)}>
      Send on LinkedIn (paste message)
    </a>
  );
}

/** Inbox-style bulk bar for the Drafts list: select-all box, count, and actions that apply to ticked rows.
 * Row checkboxes live in the list and join this form with form="bulk". */
export function BulkBar({ action, view, actions }: {
  action: (fd: FormData) => Promise<void>; view: string;
  actions: { op: string; label: string; confirm?: string }[];
}) {
  const [n, setN] = useState(0);
  const [total, setTotal] = useState(0);
  const boxes = () => [...document.querySelectorAll<HTMLInputElement>('input[form="bulk"][name="id"]')];
  useEffect(() => {
    const count = () => { const b = boxes(); setN(b.filter((x) => x.checked).length); setTotal(b.length); };
    count();
    document.addEventListener("change", count);
    return () => document.removeEventListener("change", count);
  }, []);
  const all = (on: boolean) => { boxes().forEach((b) => { b.checked = on; }); setN(on ? total : 0); };
  return (
    <form id="bulk" action={action} className="bulk-bar">
      <input type="hidden" name="view" value={view} />
      <input type="checkbox" aria-label="Select all" checked={total > 0 && n === total}
        ref={(el) => { if (el) el.indeterminate = n > 0 && n < total; }} onChange={(e) => all(e.target.checked)} />
      <span className="muted small">{n || ""}</span>
      <span className="spacer" />
      {actions.map((a) => (
        <button key={a.op} name="op" value={a.op} className={`btn btn-sm${a.op === "delete" ? " btn-ghost" : ""}`} disabled={!n}
          aria-label={a.label} title={a.label}
          onClick={(e) => { if (a.confirm && !window.confirm(a.confirm.replace("N", String(n)))) e.preventDefault(); }}>
          {a.op === "delete" ? <Trash2 size={14} aria-hidden /> : a.label}</button>
      ))}
    </form>
  );
}

/** Read a newline-delimited JSON response as it streams (draft chat, assistant). */
export async function* readEvents<T>(res: Response): AsyncGenerator<T> {
  // A signed-out request is redirected to the login page, which is HTML, not our stream.
  if (!res.body || !res.headers.get("content-type")?.includes("ndjson")) throw new Error("Signed out: reload and sign in.");
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buf += value;
    const lines = buf.split("\n");
    buf = lines.pop()!;
    for (const line of lines.filter(Boolean)) yield JSON.parse(line) as T;
  }
}

const GO: Record<string, [string, string]> = {
  t: ["/", "Today"], d: ["/drafts", "Drafts"], c: ["/contacts", "Contacts"], o: ["/companies", "Companies"],
  n: ["/graph", "Network graph"], a: ["/find", "Add people"], b: ["/batch", "Batch AI"],
  e: ["/templates", "Email templates"], p: ["/profile", "Profile"],
};
const ROWS = "main :is(a.name, a.title, .drafts-list a.grow)";

/** Global keys: g+letter goes to a page, / searches, j/k move through the list, ? shows this help. Off while typing. */
export function Shortcuts() {
  const router = useRouter();
  const [help, setHelp] = useState(false);
  useEffect(() => {
    let g = 0;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key === "Escape" && t.closest(".email-editor")) { // back from the editor to the list
        (document.querySelector<HTMLElement>(".drafts-list a[aria-current]") ?? t).focus(); return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || t.isContentEditable || t.closest("input, textarea, select")) return;
      if (g && Date.now() - g < 1000 && GO[e.key]) { g = 0; e.preventDefault(); router.push(GO[e.key][0]); return; }
      g = e.key === "g" ? Date.now() : 0;
      if (e.key === "?") setHelp((h) => !h);
      else if (e.key === "Escape") setHelp(false);
      else if (e.key === "e") {
        const body = document.querySelector<HTMLTextAreaElement>("main .email-body");
        if (body) { e.preventDefault(); body.focus(); }
      }
      else if (e.key === "/") {
        const s = document.querySelector<HTMLInputElement>('main input[type="search"]');
        if (s) { e.preventDefault(); s.focus(); s.select(); }
      } else if (e.key === "j" || e.key === "k") {
        const rows = [...document.querySelectorAll<HTMLAnchorElement>(ROWS)];
        if (!rows.length) return;
        const at = rows.findIndex((r) => r === document.activeElement || r.getAttribute("aria-current") === "page");
        const next = rows[Math.min(rows.length - 1, Math.max(0, at < 0 ? 0 : at + (e.key === "j" ? 1 : -1)))];
        e.preventDefault();
        next.focus();
        next.scrollIntoView({ block: "nearest" });
        if (next.closest(".drafts-list")) next.click(); // Drafts: moving selects, so the editor follows
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [router]);
  if (!help) return null;
  return (
    <div className="shortcuts card" role="dialog" aria-label="Keyboard shortcuts">
      <h2>Keyboard shortcuts</h2>
      <dl>
        {Object.entries(GO).map(([k, [, name]]) => <div key={k}><dt><kbd>g</kbd> <kbd>{k}</kbd></dt><dd>{name}</dd></div>)}
        <div><dt><kbd>/</kbd></dt><dd>Search</dd></div>
        <div><dt><kbd>j</kbd> <kbd>k</kbd></dt><dd>Next / previous in list, <kbd>Enter</kbd> opens</dd></div>
        <div><dt><kbd>e</kbd></dt><dd>Edit the draft, <kbd>Esc</kbd> goes back to the list</dd></div>
        <div><dt><kbd>⌘</kbd> <kbd>S</kbd></dt><dd>Save draft</dd></div>
        <div><dt><kbd>⌘</kbd> <kbd>K</kbd></dt><dd>Assistant</dd></div>
        <div><dt><kbd>?</kbd></dt><dd>Show or hide this</dd></div>
      </dl>
    </div>
  );
}

/** A value with a copy button: the MCP URL, a command, a new API key. */
export function CopyField({ value, label, secret }: { value: string; label: string; secret?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="copy-field">
      <code className={secret ? "secret" : undefined} aria-label={label}>{value}</code>
      <button type="button" className="btn btn-sm" onClick={() => {
        void navigator.clipboard.writeText(value).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); });
      }}>{copied ? "Copied" : "Copy"}</button>
    </div>
  );
}

/** Creates an API key and shows it once; it's never shown again (only its hash is stored). */
export function NewKeyForm({ action }: { action: (prev: { key?: string; name?: string } | null, fd: FormData) => Promise<{ key?: string; name?: string }> }) {
  const [state, formAction] = useActionState(action, null);
  return (
    <div className="stack" style={{ gap: 10 }}>
      <form action={formAction} className="row">
        <input name="name" placeholder="What it's for, e.g. Outlook add-in" maxLength={60} required className="spacer" aria-label="Key name" />
        <Submit className="btn" pending="Creating…">Create key</Submit>
      </form>
      {state?.key && (
        <div className="new-key" role="status">
          <p className="small"><strong>{state.name}</strong>: copy it now. You won&apos;t see it again.</p>
          <CopyField value={state.key} label="New API key" secret />
        </div>
      )}
    </div>
  );
}
