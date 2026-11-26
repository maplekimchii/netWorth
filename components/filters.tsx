import Link from "next/link";
import { AutoSelect } from "@/components/client";
import { SOURCES, STATUSES } from "@/lib/data";
import { label, TYPES } from "@/lib/format";

export const FILTER_KEYS = ["q", "status", "type", "companyId", "source"] as const;

/** Search and filter bar for contact lists (Contacts, Batch AI). Dropdowns apply as soon as they change. */
export function ContactFilters({ arg, companies, clearHref }: {
  arg: (k: string) => string; companies: { id: number; name: string }[]; clearHref: string;
}) {
  return (
    <form className="toolbar" role="search">
      <input type="search" name="q" defaultValue={arg("q")} placeholder="Search name, title, or company" aria-label="Search contacts" />
      <AutoSelect name="status" defaultValue={arg("status")} aria-label="Status">
        <option value="">Any status</option>
        {STATUSES.map((s) => <option key={s} value={s}>{label(s)}</option>)}
      </AutoSelect>
      <AutoSelect name="type" defaultValue={arg("type")} aria-label="Type">
        <option value="">Any type</option>
        <option value="none">No type yet</option>
        {TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
      </AutoSelect>
      <AutoSelect name="companyId" defaultValue={arg("companyId")} aria-label="Company">
        <option value="">Any company</option>
        {companies.map((co) => <option key={co.id} value={co.id}>{co.name}</option>)}
      </AutoSelect>
      <AutoSelect name="source" defaultValue={arg("source")} aria-label="Source">
        <option value="">Any source</option>
        {SOURCES.map((s) => <option key={s} value={s}>{label(s)}</option>)}
      </AutoSelect>
      {FILTER_KEYS.some((k) => arg(k)) && <Link className="btn btn-ghost" href={clearHref}>Clear</Link>}
    </form>
  );
}
