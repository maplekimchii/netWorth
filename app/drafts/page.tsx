import Link from "next/link";
import { eq } from "drizzle-orm";
import { bulkDrafts, deleteMessage, markReplied, markUnsent } from "@/app/actions";
import { BulkBar, ConfirmButton } from "@/components/client";
import { DraftControls } from "@/components/drafts";
import { ContactFilters, contactFilter, FILTER_KEYS } from "@/components/filters";
import { ContactDetails, FollowupActions, Pill } from "@/components/ui";
import { db } from "@/db";
import { companies } from "@/db/schema";
import { getContact, listDrafts, replyQuote, type DraftView } from "@/lib/data";
import { niceDate, plural } from "@/lib/format";
import { requireUser } from "@/lib/session";

export const metadata = { title: "Drafts" };

const DELETE = { op: "delete", label: "Delete", confirm: "Delete N drafts? This can't be undone." };
const BULK_ACTIONS: Record<DraftView, { op: string; label: string; confirm?: string }[]> = {
  unsent: [{ op: "sent", label: "Mark sent" }, { op: "later", label: "Later" }, DELETE],
  later: [{ op: "unlater", label: "Move to Unsent" }, { op: "sent", label: "Mark sent" }, DELETE],
  sent: [{ op: "replied", label: "Mark replied" },
    { op: "unsend", label: "Move to drafts", confirm: "Move N messages back to drafts? Their follow-up dates are cleared." },
    { op: "deleteSent", label: "Delete", confirm: "Delete N sent messages from history? This can't be undone." }],
};

export default async function Drafts({ searchParams }: PageProps<"/drafts">) {
  await requireUser();
  const a = await searchParams;
  const view: DraftView = a.view === "sent" || a.view === "later" ? a.view : "unsent";
  const sent = view === "sent";
  const arg = (k: string) => (typeof a[k] === "string" ? (a[k] as string) : "");
  const f = contactFilter(arg);
  const filtered = FILTER_KEYS.some((k) => arg(k));
  // Tab and draft links keep the filters.
  const viewHref = (v: DraftView, id?: number) => {
    const p = new URLSearchParams(FILTER_KEYS.filter((k) => arg(k)).map((k) => [k, arg(k)]));
    if (v !== "unsent") p.set("view", v);
    if (id) p.set("id", String(id));
    return p.size ? `/drafts?${p}` : "/drafts";
  };
  const [unsent, later, sentList] = await Promise.all([listDrafts("unsent", f), listDrafts("later", f), listDrafts("sent", f)]);
  const drafts = { unsent, later, sent: sentList }[view];
  const id = Number(a.id);
  const sel = drafts.find((d) => d.m.id === id) ?? drafts[0];
  const c = sel ? await getContact(sel.m.contactId) : null;
  const [co] = c?.companyId ? await db.select().from(companies).where(eq(companies.id, c.companyId)) : [];
  const quote = sel && !sent ? await replyQuote(sel.m.id) : null;

  return (
    <>
      <div className="page-head">
        <div><h1>Drafts</h1><p className="sub">{sent
          ? `${plural(sentList.length, "sent email")}. Track replies, or move one back to drafts if it never went out.`
          : view === "later" ? `${plural(later.length, "draft")} saved for later. They stay off the Today page until you move them back.`
          : `${plural(unsent.length, "unsent draft")}. Send in Outlook copies the body: paste it into the message and send.`}</p></div>
        <Link className="btn" href="/batch">Batch draft</Link>
      </div>
      <nav className="row tabs" aria-label="Drafts view">
        {([["unsent", "Unsent", unsent], ["later", "Later", later], ["sent", "Sent", sentList]] as const).map(([v, name, list]) => (
          <Link key={v} className={`btn btn-sm${v === view ? "" : " btn-ghost"}`} href={viewHref(v)}
            aria-current={v === view ? "page" : undefined}>{name} · {list.length}</Link>
        ))}
      </nav>
      <ContactFilters arg={arg} clearHref={view === "unsent" ? "/drafts" : `/drafts?view=${view}`}>
        {view !== "unsent" && <input type="hidden" name="view" value={view} />}
      </ContactFilters>
      {sel && c ? (
        <div className="drafts-layout">
          <nav className="card drafts-list" aria-label="Drafts">
            <BulkBar key={view} action={bulkDrafts} view={view} actions={BULK_ACTIONS[view]} />
            <ul className="list">
              {drafts.map(({ m, name, company }) => (
                <li key={m.id} className={m.id === sel.m.id ? "selected" : ""}>
                  <input type="checkbox" form="bulk" name="id" value={m.id} aria-label={`Select message to ${name}`} />
                  <Link className="grow" href={viewHref(view, m.id)} aria-current={m.id === sel.m.id ? "page" : undefined}>
                    <div className="title">{name}</div>
                    <div className="sub">{company ?? "No company"} · {m.kind === "followup" ? "follow-up" : "first email"}
                      {m.sentAt && ` · ${m.channel === "linkedin" ? "LinkedIn · " : ""}${niceDate(m.sentAt)}`}</div>
                  </Link>
                  {m.repliedAt && <Pill status="replied" />}
                </li>
              ))}
            </ul>
          </nav>

          <section className="card drafts-email" aria-label="Email">
            <div className="card-body">
              <div className="muted small">
                To: {sel.email || "no email on file"} · {sel.m.kind === "followup" ? "follow-up" : "first email"} · drafted {niceDate(sel.m.createdAt)}
                {sel.m.sentAt && ` · sent ${sel.m.channel === "linkedin" ? "on LinkedIn " : ""}${niceDate(sel.m.sentAt)}`}{sel.m.repliedAt && ` · replied ${niceDate(sel.m.repliedAt)}`}
              </div>
              {sent ? (
                <>
                  <h2>{sel.m.subject || "(no subject)"}</h2>
                  <pre className="email-sent">{sel.m.body}</pre>
                  <div className="row actions">
                    {!sel.m.repliedAt && <>
                      <form className="inline" action={markReplied.bind(null, sel.m.id)}><button className="btn btn-sm btn-primary">Mark replied</button></form>
                      <form className="inline" action={markUnsent.bind(null, sel.m.id)}><button className="btn btn-sm">Move back to drafts</button></form>
                    </>}
                    <Link className="btn btn-sm btn-ghost" href={`/contacts/${c.id}#draft`}>Draft follow-up</Link>
                    <form className="inline" action={deleteMessage.bind(null, sel.m.id)}>
                      <ConfirmButton className="btn btn-sm btn-ghost" confirm="Delete this message from history? This can't be undone.">Delete</ConfirmButton>
                    </form>
                    {c.status === "sent" && <>
                      <FollowupActions id={c.id} />
                      <span className="muted small">{c.nextFollowupDate ? `follow-up due ${niceDate(c.nextFollowupDate)}` : "follow-up dismissed"}</span>
                    </>}
                  </div>
                </>
              ) : (
                // key resets the editor when switching drafts
                <DraftControls key={sel.m.id} m={sel.m} to={sel.email} linkedinUrl={sel.linkedinUrl} name={sel.name} quote={quote} />
              )}
            </div>
          </section>

          <aside className="stack drafts-person">
            {!sent && <div id="draft-chat" />}
            <section className="card" aria-labelledby="person-h">
              <div className="card-head">
                <h2 id="person-h"><Link href={`/contacts/${c.id}`}>{c.name}</Link></h2>
                <Pill status={c.status} />
              </div>
              <div className="card-body stack" style={{ gap: 12 }}>
                <div className="muted">{c.title || "Title unknown"}{c.company && ` · ${c.company}`}</div>
                <ContactDetails c={c} />
              </div>
            </section>
            {co && (co.notes || co.news) && (
              <section className="card" aria-labelledby="co-h">
                <div className="card-head"><h2 id="co-h"><Link href={`/companies/${co.id}`}>{co.name}</Link></h2></div>
                <div className="card-body stack" style={{ gap: 12 }}>
                  {co.notes && <div><div className="muted small">Why I&apos;m interested</div><pre>{co.notes}</pre></div>}
                  {co.news && <div><div className="muted small">Recent news</div><div className="prose-news">{co.news}</div></div>}
                </div>
              </section>
            )}
          </aside>
        </div>
      ) : <div className="card"><p className="empty">{filtered ? "Nothing here matches these filters." : sent ? "No sent emails yet." : view === "later" ? "Nothing saved for later. Use Save for later on a draft to park it here." : "No unsent drafts."}</p></div>}
    </>
  );
}
