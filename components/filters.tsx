import Link from "next/link";
import { AutoSelect } from "@/components/client";
import { contactFilterOptions, SOURCES, STATUSES, type ContactFilter } from "@/lib/data";
import { label, SCALES, TYPES } from "@/lib/format";

const MAIN = ["q", "status", "type", "companyId"] as const;
const MORE = ["scale", "rank", "school", "connected", "followup", "source"] as const;
export const FILTER_KEYS = [...MAIN, ...MORE];

/** URL params → listContacts filter. Shared by every page with the filter bar. */
export function contactFilter(arg: (k: string) => string): ContactFilter {
  return {
    q: arg("q"), status: arg("status"), type: arg("type"), source: arg("source"), companyId: Number(arg("companyId")) || undefined,
    scale: arg("scale"), rank: arg("rank"), school: arg("school"), connected: arg("connected"), followup: arg("followup"),
  };
}

/** Search and filter bar for contact lists (Contacts, Batch AI). Dropdowns apply as soon as they change.
 * Less-used filters sit under "More filters", which opens itself when one is set. */
export async function ContactFilters({ arg, clearHref }: { arg: (k: string) => string; clearHref: string }) {
  const o = await contactFilterOptions();
  const pick = (name: string, any: string, values: readonly string[], extra?: React.ReactNode) => (
    <AutoSelect name={name} defaultValue={arg(name)} aria-label={any.replace(/^Any /, "")}>
      <option value="">{any}</option>{extra}
      {values.map((v) => <option key={v} value={v}>{v}</option>)}
    </AutoSelect>
  );
  const more = MORE.filter((k) => arg(k)).length;
  return (
    <form className="toolbar" role="search">
      <input type="search" name="q" defaultValue={arg("q")} placeholder="Search name, title, or company" aria-label="Search contacts" />
      <AutoSelect name="status" defaultValue={arg("status")} aria-label="Status">
        <option value="">Any status</option>
        {STATUSES.map((s) => <option key={s} value={s}>{label(s)}</option>)}
      </AutoSelect>
      {pick("type", "Any type", TYPES, <option value="none">No type yet</option>)}
      <AutoSelect name="companyId" defaultValue={arg("companyId")} aria-label="Company">
        <option value="">Any company</option>
        {o.companies.map((co) => <option key={co.id} value={co.id}>{co.name}</option>)}
      </AutoSelect>
      <details className="more-filters" open={more > 0}>
        <summary className="btn btn-ghost">More filters{more ? ` · ${more}` : ""}</summary>
        <div className="toolbar">
          <AutoSelect name="scale" defaultValue={arg("scale")} aria-label="Firm tier">
            <option value="">Any firm tier</option><option value="none">No tier yet</option>
            {Object.entries(SCALES).map(([g, vs]) => <optgroup key={g} label={g}>{vs.map((v) => <option key={v} value={v}>{v}</option>)}</optgroup>)}
          </AutoSelect>
          {pick("rank", "Any rank", o.ranks)}
          {pick("school", "Any school", o.schools)}
          {pick("connected", "Any connection", o.connected)}
          <AutoSelect name="followup" defaultValue={arg("followup")} aria-label="Follow-up">
            <option value="">Any follow-up</option>
            <option value="due">Follow-up due</option>
            <option value="never">Never contacted</option>
          </AutoSelect>
          <AutoSelect name="source" defaultValue={arg("source")} aria-label="Source">
            <option value="">Any source</option>
            {SOURCES.map((s) => <option key={s} value={s}>{label(s)}</option>)}
          </AutoSelect>
        </div>
      </details>
      {FILTER_KEYS.some((k) => arg(k)) && <Link className="btn btn-ghost" href={clearHref}>Clear</Link>}
    </form>
  );
}
