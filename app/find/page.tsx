import { ContactSuggestions } from "@/components/filters";
import { FIELDS } from "@/lib/importers";
import { requireUser } from "@/lib/session";
import { FindClient } from "./find-client";
import { ImportClient } from "./import-client";

export const metadata = { title: "Add people" };

/** Every way to bring people in: AI web search, a LinkedIn export, or any spreadsheet. */
export default async function AddPeople() {
  await requireUser();
  return (
    <div className="page-narrow">
      <div className="page-head">
        <div><h1>Add people</h1><p className="sub">Search the web with AI, or import a list. Duplicates (same name at the same company) are skipped.</p></div>
      </div>
      <div className="stack">
        <FindClient />
        <ContactSuggestions />
        <ImportClient fields={FIELDS} />
      </div>
    </div>
  );
}
