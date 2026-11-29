import Link from "next/link";
import { asc } from "drizzle-orm";
import { db } from "@/db";
import { companies, emailTemplates } from "@/db/schema";
import { ContactFilters } from "@/components/filters";
import { listContacts } from "@/lib/data";
import { niceDate } from "@/lib/format";
import { JOB_TITLES, listJobs } from "@/lib/jobs";
import { requireUser } from "@/lib/session";
import { BatchForm } from "./batch-form";

export const metadata = { title: "Batch AI" };

export default async function Batch({ searchParams }: PageProps<"/batch">) {
  await requireUser();
  const a = await searchParams;
  const arg = (k: string) => (typeof a[k] === "string" ? (a[k] as string) : "");
  const [people, cos, tpls, recent] = await Promise.all([
    listContacts({ q: arg("q"), status: arg("status"), type: arg("type"), source: arg("source"), companyId: Number(arg("companyId")) || undefined }),
    db.select({ id: companies.id, name: companies.name }).from(companies).orderBy(asc(companies.name)),
    db.select().from(emailTemplates).orderBy(asc(emailTemplates.kind), asc(emailTemplates.name)),
    listJobs(),
  ]);

  return (
    <div className="page-narrow">
      <div className="page-head">
        <div><h1>Batch AI</h1><p className="sub">Run one AI task on many contacts at once. Narrow the list with the filters, pick people, start.</p></div>
      </div>

      <div className="stack">
        <ContactFilters arg={arg} companies={cos} clearHref="/batch" />

        <BatchForm templates={tpls} people={people.map((c) => ({
          id: c.id, name: c.name, company: c.company, status: c.status, title: c.title, hasEmail: !!c.email, hasType: !!c.type,
        }))} />

        {recent.length > 0 && (
          <section className="card">
            <div className="card-head"><h2>Recent batches</h2></div>
            <ul className="list">
              {recent.map((j) => (
                <li key={j.id}>
                  <div className="grow">
                    <Link className="title" href={`/batch/${j.id}`}>{JOB_TITLES[j.kind]} · {niceDate(j.createdAt)}</Link>
                    <div className="sub">{j.done}/{j.total} done{j.failed ? ` · ${j.failed} failed` : ""}{j.instruction && ` · ${j.instruction}`}</div>
                  </div>
                  <span className={`pill ${j.status === "running" ? "s-warn" : j.status === "done" ? "s-replied" : "s-dead"}`}>{j.status}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}
