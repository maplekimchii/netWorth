import Link from "next/link";
import { addContact, deleteContacts, setStatus } from "@/app/actions";
import { ConfirmButton, StatusSelect } from "@/components/client";
import { ContactFormFields } from "@/components/ui";
import { ContactFilters, contactFilter, ContactSuggestions, FILTER_KEYS } from "@/components/filters";
import { listContacts, STATUSES } from "@/lib/data";
import { label, niceDate, plural, today } from "@/lib/format";
import { requireUser } from "@/lib/session";

export const metadata = { title: "Contacts" };

export default async function Contacts({ searchParams }: PageProps<"/contacts">) {
  await requireUser();
  const a = await searchParams;
  const arg = (k: string) => (typeof a[k] === "string" ? (a[k] as string) : "");
  const filtered = FILTER_KEYS.some((k) => arg(k));
  const rows = await listContacts(contactFilter(arg));
  const now = today();

  return (
    <>
      <div className="page-head">
        <div><h1>Contacts</h1><p className="sub">{plural(rows.length, "person", "people")}</p></div>
      </div>

      <details className="add-form" open={!!arg("add")}>
        <summary className="btn btn-primary">Add contact</summary>
        <section className="card">
          {/* Keyed on the flash so each save remounts with fresh fields and focus back on Name. */}
          <form key={arg("flash")} action={addContact} className="card-body">
            <input type="hidden" name="source" value="paste" />
            <ContactFormFields v={{ company: arg("company") }} notes focus={!!arg("add")} />
            <ContactSuggestions />
            <div className="form-actions">
              <button className="btn btn-primary">Save and add another</button>
              <button className="btn" name="next" value="open">Save and open</button>
            </div>
          </form>
        </section>
      </details>

      <ContactFilters arg={arg} clearHref="/contacts" />

      <div className="card">
        {rows.length ? (
          <div className="table-wrap">
            {/* Row checkboxes join this form through form="bulk": each status pill is its own form, and forms can't nest. */}
            <form id="bulk" action={deleteContacts} className="card-body row" style={{ borderBottom: "1px solid var(--line-soft)" }}>
              <p className="muted small spacer">Tick contacts to delete them. Their drafts and messages go too.</p>
              <ConfirmButton className="btn btn-sm" confirm="Delete the ticked contacts and their drafts and messages?">Delete selected</ConfirmButton>
            </form>
            <table className="table">
              <thead><tr><th aria-label="Select"></th><th>Name</th><th>Company</th><th>Type</th><th>Status</th><th>Follow up</th><th>Source</th></tr></thead>
              <tbody>
                {rows.map((c) => (
                  <tr key={c.id}>
                    <td><input type="checkbox" form="bulk" name="id" value={c.id} aria-label={`Select ${c.name}`} /></td>
                    <td><Link className="name" href={`/contacts/${c.id}`}>{c.name}</Link>{c.title && <div className="sub">{c.title}</div>}</td>
                    <td>{c.company ?? ""}</td>
                    <td className="sub">{c.type}</td>
                    <td><StatusSelect action={setStatus.bind(null, c.id)} current={c.status} options={STATUSES} label={`Status for ${c.name}`} /></td>
                    <td>{c.nextFollowupDate && (
                      <span className={c.nextFollowupDate <= now && c.status === "sent" ? "late-text" : "sub"}>{niceDate(c.nextFollowupDate)}</span>
                    )}</td>
                    <td className="sub">{c.attributes.source || label(c.source)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : filtered ? <p className="empty">No contacts match these filters.</p> : (
          <p className="empty">No contacts yet. <Link href="/find">Find people or import your LinkedIn connections</Link>.</p>
        )}
      </div>
    </>
  );
}
