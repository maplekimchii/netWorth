import Link from "next/link";
import { asc, countDistinct, eq } from "drizzle-orm";
import { addCompany, deleteCompanies } from "@/app/actions";
import { AutoSelect, ConfirmButton } from "@/components/client";
import { CompanyFormFields } from "@/components/ui";
import { db } from "@/db";
import { applications, companies, contacts } from "@/db/schema";
import { niceDate, plural, SCALES } from "@/lib/format";
import { requireUser } from "@/lib/session";

export const metadata = { title: "Companies" };

export default async function Companies({ searchParams }: PageProps<"/companies">) {
  await requireUser();
  const a = await searchParams;
  const arg = (k: string) => (typeof a[k] === "string" ? (a[k] as string) : "");
  const all = await db.select({
    co: companies, people: countDistinct(contacts.id), apps: countDistinct(applications.id),
  }).from(companies)
    .leftJoin(contacts, eq(contacts.companyId, companies.id))
    .leftJoin(applications, eq(applications.companyId, companies.id)).groupBy(companies.id)
    .orderBy(asc(companies.priority), asc(companies.name));
  const unused = all.filter((r) => !r.people && !r.apps).length;
  // ponytail: filters run in memory; a few hundred companies at most. Move to SQL if that changes.
  const q = arg("q").trim().toLowerCase();
  const rows = all.filter(({ co, people }) => (!q || `${co.name} ${co.domain}`.toLowerCase().includes(q))
    && (!arg("scale") || (arg("scale") === "none" ? !co.scale : co.scale === arg("scale")))
    && (!arg("priority") || co.priority === Number(arg("priority")))
    && (!arg("people") || (arg("people") === "some" ? people > 0 : people === 0))
    && (!arg("format") || (arg("format") === "set" ? !!co.emailFormat : !co.emailFormat)));
  const filtered = ["q", "scale", "priority", "people", "format"].some((k) => arg(k));

  return (
    <>
      <div className="page-head">
        <div><h1>Companies</h1><p className="sub">{filtered ? `${rows.length} of ${plural(all.length, "company", "companies")}` : "Sorted by priority. Notes and news here feed into every email."}</p></div>
        <Link className="btn" href="/applications">Applications</Link>
      </div>
      <details className="add-form" open={!!arg("add")}>
        <summary className="btn btn-primary">Add company</summary>
        <section className="card">
          {/* Keyed on the flash so each save remounts with fresh fields and focus back on Name. */}
          <form key={arg("flash")} action={addCompany} className="card-body">
            <label className="field"><span>Name</span><input name="name" required autoFocus={!!arg("add")} /></label>
            <CompanyFormFields />
            <div className="form-actions">
              <button className="btn btn-primary">Save and add another</button>
              <button className="btn" name="next" value="open">Save and open</button>
            </div>
          </form>
        </section>
      </details>
      <form className="filters" role="search">
        <input type="search" name="q" defaultValue={arg("q")} placeholder="Search company or domain" aria-label="Search companies" />
        <div className="chips">
        <AutoSelect name="scale" defaultValue={arg("scale")} className={`chip${arg("scale") ? " on" : ""}`} aria-label="Firm tier">
          <option value="">Firm tier</option><option value="none">No tier yet</option>
          {Object.entries(SCALES).map(([g, vs]) => <optgroup key={g} label={g}>{vs.map((v) => <option key={v} value={v}>{v}</option>)}</optgroup>)}
        </AutoSelect>
        <AutoSelect name="priority" defaultValue={arg("priority")} className={`chip${arg("priority") ? " on" : ""}`} aria-label="Priority">
          <option value="">Priority</option><option value="1">P1 · top target</option><option value="2">P2</option><option value="3">P3 · maybe</option>
        </AutoSelect>
        <AutoSelect name="people" defaultValue={arg("people")} className={`chip${arg("people") ? " on" : ""}`} aria-label="People">
          <option value="">People</option><option value="some">Has contacts</option><option value="none">No contacts yet</option>
        </AutoSelect>
        <AutoSelect name="format" defaultValue={arg("format")} className={`chip${arg("format") ? " on" : ""}`} aria-label="Email format">
          <option value="">Email format</option><option value="set">Format saved</option><option value="unset">No saved format</option>
        </AutoSelect>
        {filtered && <Link className="btn btn-sm btn-ghost" href="/companies">Clear</Link>}
        </div>
      </form>
      <div className="card">
        {rows.length ? (
          <div className="table-wrap">
            <form id="bulk" action={deleteCompanies} className="card-body row" style={{ borderBottom: "1px solid var(--line-soft)" }}>
              <p className="muted small spacer">Tick companies to delete them. Their contacts stay, without a company; their applications go.</p>
              {unused > 0 && <ConfirmButton className="btn btn-sm" name="unused" value="1"
                confirm={`Delete ${plural(unused, "company")} with no contacts or applications?`}>Remove {plural(unused, "unused company")}</ConfirmButton>}
              <ConfirmButton className="btn btn-sm" confirm="Delete the ticked companies? Their contacts stay; their applications are deleted.">Delete selected</ConfirmButton>
              <ConfirmButton className="btn btn-sm btn-ghost" name="all" value="1"
                confirm="Delete ALL companies and all applications? Contacts stay, without a company. This can't be undone.">Delete all companies</ConfirmButton>
            </form>
            <table className="table">
              <thead><tr><th aria-label="Select"></th><th>Company</th><th>Scale</th><th>Priority</th><th className="num">People</th><th>News updated</th></tr></thead>
              <tbody>
                {rows.map(({ co, people }) => (
                  <tr key={co.id}>
                    <td><input type="checkbox" form="bulk" name="id" value={co.id} aria-label={`Select ${co.name}`} /></td>
                    <td><Link className="name" href={`/companies/${co.id}`}>{co.name}</Link>{co.domain && <div className="sub">{co.domain}</div>}</td>
                    <td className="sub">{co.scale}</td>
                    <td><span className={`pill ${co.priority === 1 ? "s-warn" : ""}`}>P{co.priority}</span></td>
                    <td className="num">{people}</td>
                    <td className="sub">{niceDate(co.newsUpdatedAt) || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="empty">{filtered ? "No companies match these filters." : "No companies yet. Add one above, or they appear as you save contacts."}</p>}
      </div>
    </>
  );
}
