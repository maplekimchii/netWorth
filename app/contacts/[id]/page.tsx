import Link from "next/link";
import { notFound } from "next/navigation";
import { asc, eq } from "drizzle-orm";
import { deleteMessage, markReplied, setStatus, updateContact } from "@/app/actions";
import { ConfirmButton, StatusSelect } from "@/components/client";
import { DraftControls } from "@/components/drafts";
import { ContactSuggestions } from "@/components/filters";
import { ContactDetails, ContactFormFields } from "@/components/ui";
import { db } from "@/db";
import { emailTemplates, messages } from "@/db/schema";
import { defaultChannel, getContact, STATUSES, TEMPLATE_ORDER } from "@/lib/data";
import { pickTemplate, threads } from "@/lib/templating";
import { niceDate } from "@/lib/format";
import { requireUser } from "@/lib/session";
import { DraftEditor } from "./draft-editor";

export default async function ContactPage({ params }: PageProps<"/contacts/[id]">) {
  await requireUser();
  const id = Number((await params).id);
  const c = Number.isInteger(id) ? await getContact(id) : null;
  if (!c) notFound();
  const [msgs, tpls] = await Promise.all([
    db.select().from(messages).where(eq(messages.contactId, id)).orderBy(asc(messages.id)),
    db.select({ id: emailTemplates.id, name: emailTemplates.name, kind: emailTemplates.kind, use: emailTemplates.use })
      .from(emailTemplates).orderBy(...TEMPLATE_ORDER),
  ]);
  const preferred = pickTemplate(c, msgs, tpls);
  const groups = threads(msgs).toReversed(); // newest thread first

  return (
    <>
      <title>{`${c.name} · netWorth`}</title>
      <div className="page-head">
        <div>
          <div className="row"><h1>{c.name}</h1><StatusSelect action={setStatus.bind(null, id)} current={c.status} options={STATUSES} label="Status" /></div>
          <p className="sub">
            {c.title || "Title unknown"}
            {c.company && <> · <Link href={`/companies/${c.companyId}`}>{c.company}</Link></>}
            {c.nextFollowupDate && ` · follow up ${niceDate(c.nextFollowupDate)}`}
          </p>
        </div>
        <Link className="btn btn-ghost" href="/contacts">All contacts</Link>
      </div>

      <div className="two-col">
        <div className="stack">
          <section className="card" id="draft" aria-labelledby="draft-h">
            <div className="card-head"><h2 id="draft-h">Draft an email</h2></div>
            <DraftEditor contactId={id} templates={tpls} preferredId={preferred?.id} channel={defaultChannel(c)} />
          </section>

          <section className="card" aria-labelledby="hist-h">
            <div className="card-head"><h2 id="hist-h">Email history</h2><span className="meta">{msgs.length}</span></div>
            {msgs.length ? groups.map((t) => {
              const lastSentId = t.filter((m) => m.sentAt).at(-1)?.id;
              return (
              <div key={t[0].id}>
                {groups.length > 1 && <h3 className="thread-h">Thread: {t[0].kind === "initial" ? t[0].subject || "LinkedIn message" : "follow-ups"}</h3>}
              <ol className="timeline">
                {t.toReversed().map((m) => {
                  const latest = m.id === lastSentId;
                  return (
                    <li key={m.id} className={m.repliedAt ? "replied" : m.sentAt ? "sent" : ""}>
                      <div className="title">{m.subject}</div>
                      <div className="when">
                        {m.kind === "followup" ? "Follow-up" : "First email"} · drafted {niceDate(m.createdAt)}
                        {m.sentAt ? ` · sent ${m.channel === "linkedin" ? "on LinkedIn " : ""}${niceDate(m.sentAt)}` : " · not sent"}
                        {m.repliedAt && ` · replied ${niceDate(m.repliedAt)}`}
                      </div>
                      {m.sentAt ? <details><summary>Show email</summary><pre>{m.body}</pre></details>
                        : <DraftControls m={m} to={c.email} linkedinUrl={c.linkedinUrl} name={c.name} />}
                      {m.sentAt && (
                        <div className="row actions">
                          {latest && !m.repliedAt && <form className="inline" action={markReplied.bind(null, m.id)}><button className="btn btn-sm">Mark replied</button></form>}
                          <form className="inline" action={deleteMessage.bind(null, m.id)}>
                            <ConfirmButton className="btn btn-sm btn-ghost" confirm="Delete this message from history? This can't be undone.">Delete</ConfirmButton>
                          </form>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ol>
              </div>
              );
            }) : <p className="empty">No emails yet. Draft the first one above.</p>}
          </section>
        </div>

        <div className="stack">
          <section className="card" aria-labelledby="details-h">
            <div className="card-head"><h2 id="details-h">Details</h2></div>
            <div className="card-body">
              {!c.email && <p className="note">No email on file. Add one with Edit details, or add the recipient in Outlook.</p>}
              <details className="edit">
                <summary className="btn btn-sm">Edit details</summary>
                <form action={updateContact.bind(null, id)} className="stack" style={{ gap: 10, marginTop: 12 }}>
                  <ContactFormFields v={c} notes />
                  <ContactSuggestions />
                  <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary">Save</button></div>
                </form>
              </details>
              <ContactDetails c={c} />
            </div>
          </section>
        </div>
      </div>
    </>
  );
}
