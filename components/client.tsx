"use client";
import { Trash2 } from "lucide-react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { useFormStatus } from "react-dom";
import { composeUrl, label as pretty, safeUrl } from "@/lib/format";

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
// Outlook web styles typed text per line (<div class="elementToProof" style=...>) but inserts a link's
// body as a bare, unstyled node, so it shows in the editor's base font. Copy the body in Outlook's own markup instead.
const OUTLOOK_STYLE = "font-family: Aptos, Aptos_EmbeddedFont, Aptos_MSFontService, Calibri, Helvetica, sans-serif; "
  + "font-size: 12pt; color: rgb(0, 0, 0);";

function copyBody(body: string) {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html = body.split("\n")
    .map((line) => `<div class="elementToProof" style="${OUTLOOK_STYLE}">${esc(line) || "<br>"}</div>`).join("");
  void navigator.clipboard.write([new ClipboardItem({
    "text/html": new Blob([html], { type: "text/html" }),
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
