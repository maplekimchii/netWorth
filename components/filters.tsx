import Link from "next/link";
import { AutoSelect } from "@/components/client";
import { contactFilterOptions, contactSuggestions, SOURCES, STATUSES, type ContactFilter } from "@/lib/data";
import { label, SCALES, TYPES } from "@/lib/format";

export const FILTER_KEYS = ["q", "status", "type", "companyId", "scale", "priority", "rank", "school", "connected", "followup", "source"] as const;

/** URL params → listContacts filter. Shared by every page with the filter bar. */
export function contactFilter(arg: (k: string) => string): ContactFilter {
  return {
    q: arg("q"), status: arg("status"), type: arg("type"), source: arg("source"), companyId: Number(arg("companyId")) || undefined,
    scale: arg("scale"), priority: Number(arg("priority")) || undefined, rank: arg("rank"), school: arg("school"), connected: arg("connected"), followup: arg("followup"),
  };
}

/** Search and filter bar for contact lists (Contacts, Batch AI): a search box, then one row of filter chips.
 * Dropdowns apply as soon as they change; a set filter's chip is highlighted. */
export async function ContactFilters({ arg, clearHref, children }: { arg: (k: string) => string; clearHref: string; children?: React.ReactNode }) {
  const o = await contactFilterOptions();
  const chip = (name: string, any: string, children: React.ReactNode) => (
    <AutoSelect name={name} defaultValue={arg(name)} aria-label={any.replace(/^Any /, "")} className={`chip${arg(name) ? " on" : ""}`}>
      <option value="">{any}</option>{children}
    </AutoSelect>
  );
  const opts = (vs: readonly string[]) => vs.map((v) => <option key={v} value={v}>{v}</option>);
  return (
    <form className="filters" role="search">
      {children /* hidden inputs the page needs kept, e.g. the Drafts view */}
      <input type="search" name="q" defaultValue={arg("q")} placeholder="Search name, title, or company" aria-label="Search contacts" />
      <div className="chips">
        {chip("status", "Status", STATUSES.map((s) => <option key={s} value={s}>{label(s)}</option>))}
        {chip("type", "Type", <><option value="none">No type yet</option>{opts(TYPES)}</>)}
        {chip("companyId", "Company", o.companies.map((co) => <option key={co.id} value={co.id}>{co.name}</option>))}
        {chip("scale", "Firm tier", <><option value="none">No tier yet</option>
          {Object.entries(SCALES).map(([g, vs]) => <optgroup key={g} label={g}>{opts(vs)}</optgroup>)}</>)}
        {chip("priority", "Priority", <><option value="1">P1 · top target</option><option value="2">P2</option><option value="3">P3 · maybe</option></>)}
        {chip("rank", "Rank", opts(o.ranks))}
        {chip("school", "School", opts(o.schools))}
        {chip("connected", "Connection", opts(o.connected))}
        {chip("followup", "Follow-up", <><option value="due">Follow-up due</option><option value="never">Never contacted</option></>)}
        {chip("source", "Source", SOURCES.map((s) => <option key={s} value={s}>{label(s)}</option>))}
        {FILTER_KEYS.some((k) => arg(k)) && <Link className="btn btn-sm btn-ghost" href={clearHref}>Clear</Link>}
      </div>
    </form>
  );
}

/** Datalists behind the contact form's text fields (ContactFormFields points each input at one). Render once per page. */
export async function ContactSuggestions() {
  const s = await contactSuggestions();
  return Object.entries(s).map(([k, vs]) => (
    <datalist key={k} id={`suggest-${k}`}>{vs.map((v) => <option key={v} value={v} />)}</datalist>
  ));
}
