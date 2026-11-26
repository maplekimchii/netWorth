import { deleteContacts } from "@/app/actions";
import { ConfirmButton } from "@/components/client";
import { requireUser } from "@/lib/session";

export const metadata = { title: "Data" };

export default async function DataPage() {
  await requireUser();
  return (
    <div className="page-narrow">
      <div className="page-head"><div><h1>Data</h1><p className="sub">Back up everything, or start over.</p></div></div>
      <div className="stack">
        <section className="card">
          <div className="card-head"><h2>Export</h2></div>
          <div className="card-body row">
            <p className="muted small spacer">Everything in one <code>.xlsx</code>, one sheet per table.</p>
            <a className="btn" href="/export">Download .xlsx</a>
          </div>
        </section>
        <section className="card">
          <div className="card-head"><h2>Delete all contacts</h2></div>
          <form action={deleteContacts} className="card-body row">
            <p className="muted small spacer">Removes every contact with their drafts and messages. Export first: this can&apos;t be undone.</p>
            <ConfirmButton className="btn" name="all" value="1"
              confirm="Delete ALL contacts with their drafts and messages? This can't be undone.">Delete all contacts</ConfirmButton>
          </form>
        </section>
      </div>
    </div>
  );
}
