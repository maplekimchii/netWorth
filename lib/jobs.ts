// Batch AI jobs: one job, one item per contact. The browser asks for items one at a time (a few in parallel),
// so each server call drafts or enriches a single contact and stays far under the function time limit.
import { and, asc, count, desc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { companies, contacts, emailTemplates, jobItems, jobs, messages } from "@/db/schema";
import * as ai from "./ai";
import { companyEmailFormat, defaultChannel, getContact, getDraftProfile, recordDraft, TEMPLATE_ORDER, updateDraft, type Channel } from "./data";
import { applyEmailFormat, validEmailFormat } from "./format";
import { pickTemplate } from "./templating";

export type JobKind = "draft" | "enrich" | "email";
export const JOB_TITLES: Record<JobKind, string> = { draft: "Draft messages", email: "Fill in emails", enrich: "Fill in fields" };

export async function createJob(kind: JobKind, instruction: string, templateId: number | null, contactIds: number[]) {
  if (!contactIds.length) throw new Error("Pick at least one contact.");
  const [job] = await db.insert(jobs).values({ kind, instruction, templateId }).returning({ id: jobs.id });
  await db.insert(jobItems).values(contactIds.map((contactId) => ({ jobId: job.id, contactId })));
  return job.id;
}

export async function getJob(id: number) {
  const [job] = await db.select({ j: jobs, template: emailTemplates.name }).from(jobs)
    .leftJoin(emailTemplates, eq(emailTemplates.id, jobs.templateId)).where(eq(jobs.id, id));
  if (!job) return null;
  const items = await db.select({ i: jobItems, name: contacts.name }).from(jobItems)
    .innerJoin(contacts, eq(contacts.id, jobItems.contactId)).where(eq(jobItems.jobId, id)).orderBy(asc(jobItems.id));
  return { ...job.j, template: job.template, items: items.map((r) => ({ ...r.i, name: r.name })) };
}

export async function listJobs() {
  const rows = await db.select({
    j: jobs,
    total: count(jobItems.id),
    done: sql<number>`count(*) filter (where ${jobItems.status} = 'done')`.mapWith(Number),
    failed: sql<number>`count(*) filter (where ${jobItems.status} = 'failed')`.mapWith(Number),
  }).from(jobs).leftJoin(jobItems, eq(jobItems.jobId, jobs.id)).groupBy(jobs.id).orderBy(desc(jobs.id)).limit(20);
  return rows.map((r) => ({ ...r.j, total: r.total, done: r.done, failed: r.failed }));
}

export async function cancelJob(id: number) {
  await db.update(jobs).set({ status: "cancelled" }).where(and(eq(jobs.id, id), eq(jobs.status, "running")));
}

/** Put failed items back in the queue and reopen the job. */
export async function retryFailed(id: number) {
  await db.update(jobItems).set({ status: "pending", error: null }).where(and(eq(jobItems.jobId, id), eq(jobItems.status, "failed")));
  await db.update(jobs).set({ status: "running" }).where(eq(jobs.id, id));
}

async function finishIfDone(jobId: number) {
  const [left] = await db.select({ n: count() }).from(jobItems)
    .where(and(eq(jobItems.jobId, jobId), eq(jobItems.status, "pending")));
  if (!left.n) await db.update(jobs).set({ status: "done" }).where(and(eq(jobs.id, jobId), eq(jobs.status, "running")));
}

/** Draft a message for one contact with the app's template logic; template_id null = auto-pick.
 * `excludeMessageId` leaves a draft being replaced out of the history the AI and the picker see. */
export async function draftFor(
  contactId: number, templateId: number | null, instruction: string, opts: { channel?: Channel; excludeMessageId?: number } = {},
) {
  const c = await getContact(contactId);
  if (!c) throw new Error(`No contact with id ${contactId}.`);
  const prior = (await db.select().from(messages).where(eq(messages.contactId, contactId)).orderBy(asc(messages.id)))
    .filter((m) => m.id !== opts.excludeMessageId);
  const all = await db.select().from(emailTemplates).orderBy(...TEMPLATE_ORDER);
  const tpl = templateId ? all.find((t) => t.id === templateId) : pickTemplate(c, prior, all);
  if (!tpl) throw new Error(templateId ? `No template with id ${templateId}.` : "No templates saved.");
  const channel = opts.channel ?? defaultChannel(c);
  const [co] = c.companyId ? await db.select().from(companies).where(eq(companies.id, c.companyId)) : [];
  const draft = await ai.draft(tpl, await getDraftProfile(), c, co ?? null, prior, instruction, channel);
  return { ...draft, kind: tpl.kind, channel, template: { id: tpl.id, name: tpl.name } };
}

/** A LinkedIn draft becomes a full email once the contact has an address: redrafted in place with the auto-picked template. */
export async function redraftAsEmail(messageId: number) {
  const [m] = await db.select().from(messages).where(eq(messages.id, messageId));
  if (!m || m.sentAt) throw new Error("Draft not found or already sent.");
  if (!(await getContact(m.contactId))?.email) throw new Error("Add their email first.");
  const d = await draftFor(m.contactId, null, "", { channel: "email", excludeMessageId: m.id });
  await updateDraft(m.id, d.subject, d.body, "email");
  return d;
}

/** Process one pending item. Any failure is stored on the item so the rest of the batch keeps going. */
export async function runItem(itemId: number): Promise<{ status: "done" | "failed" | "skipped"; error?: string }> {
  const [row] = await db.select({ i: jobItems, j: jobs }).from(jobItems)
    .innerJoin(jobs, eq(jobs.id, jobItems.jobId)).where(eq(jobItems.id, itemId));
  if (!row || row.i.status !== "pending" || row.j.status !== "running") return { status: "skipped" };
  let result: { status: "done" | "failed"; error?: string; messageId?: number | null };
  try {
    result = row.j.kind === "draft" ? await draftItem(row.j, row.i.contactId)
      : row.j.kind === "email" ? await emailItem(row.i.contactId) : await enrichItem(row.i.contactId);
  } catch (e) {
    result = { status: "failed", error: (e as Error).message };
  }
  await db.update(jobItems).set({ status: result.status, error: result.error ?? null, messageId: result.messageId ?? null })
    .where(eq(jobItems.id, itemId));
  await finishIfDone(row.j.id);
  return { status: result.status, error: result.error };
}

async function draftItem(job: typeof jobs.$inferSelect, contactId: number) {
  const c = await getContact(contactId);
  if (!c) return { status: "failed" as const, error: "Contact was deleted." };
  const prior = await db.select().from(messages).where(eq(messages.contactId, contactId)).orderBy(asc(messages.id));
  const [co] = c.companyId ? await db.select().from(companies).where(eq(companies.id, c.companyId)) : [];
  const profile = await getDraftProfile();
  // No template on the job means Auto: pick one per contact.
  const tpl = job.templateId
    ? (await db.select().from(emailTemplates).where(eq(emailTemplates.id, job.templateId)))[0]
    : pickTemplate(c, prior, await db.select().from(emailTemplates).orderBy(...TEMPLATE_ORDER));
  if (!tpl) return { status: "failed" as const, error: "No template found." };
  // One open draft per kind, so a first email for a new thread can sit beside a follow-up on the old one.
  // ponytail: also stops a second open tab from drafting the same person twice in most cases; a claim column if it ever matters.
  if (prior.some((m) => !m.sentAt && m.kind === tpl.kind)) {
    return { status: "failed" as const, error: `Already has an unsent ${tpl.kind === "initial" ? "first email" : "follow-up"}.` };
  }
  const channel = defaultChannel(c);
  const { subject, body } = await ai.draft(tpl, profile, c, co ?? null, prior, job.instruction, channel);
  return { status: "done" as const, messageId: await recordDraft(contactId, tpl.kind, subject, body, channel) };
}

async function enrichItem(contactId: number) {
  const c = await getContact(contactId);
  if (!c) return { status: "failed" as const, error: "Contact was deleted." };
  const [co] = c.companyId ? await db.select().from(companies).where(eq(companies.id, c.companyId)) : [];
  const e = await ai.enrich(c);
  const year = Number.parseInt(e.grad_year, 10);
  // Only fill blanks; never overwrite what the user typed.
  await db.update(contacts).set({
    type: c.type || e.type, team: c.team || e.team, school: c.school || e.school, program: c.program || e.program,
    gradYear: c.gradYear ?? (Number.isFinite(year) ? year : null),
  }).where(eq(contacts.id, contactId));
  if (co && !co.scale && e.scale) {
    await db.update(companies).set({ scale: e.scale }).where(and(eq(companies.id, co.id), eq(companies.scale, "")));
  }
  return { status: "done" as const };
}

/** Fill a blank email from the company's format: saved, else detected from coworkers, else found by AI and saved.
 * The item's note says which format it used, since the address is a guess. */
async function emailItem(contactId: number) {
  const c = await getContact(contactId);
  if (!c) return { status: "failed" as const, error: "Contact was deleted." };
  if (c.email) return { status: "done" as const, error: "Already had an email." };
  if (!c.companyId) return { status: "failed" as const, error: "No company, so no email format." };
  let format = (await companyEmailFormat(c.companyId))?.format ?? "";
  if (!format) {
    // ponytail: parallel workers may each ask the AI for the same new company; a per-company lock if cost matters.
    const [co] = await db.select().from(companies).where(eq(companies.id, c.companyId));
    format = await ai.emailFormat(co.name, co.domain);
    if (!validEmailFormat(format)) return { status: "failed" as const, error: `Couldn't find ${co.name}'s email format. Add it on the company page.` };
    await db.update(companies).set({ emailFormat: format }).where(and(eq(companies.id, co.id), eq(companies.emailFormat, "")));
  }
  const email = applyEmailFormat(format, c.name);
  if (!email) return { status: "failed" as const, error: "Needs a first and last name." };
  await db.update(contacts).set({ email }).where(and(eq(contacts.id, contactId), eq(contacts.email, "")));
  return { status: "done" as const, error: `${email} · guessed from ${format}` };
}

/** Pending item ids, for the browser's runner. */
export async function pendingItems(jobId: number) {
  const rows = await db.select({ id: jobItems.id }).from(jobItems)
    .where(and(eq(jobItems.jobId, jobId), eq(jobItems.status, "pending"))).orderBy(asc(jobItems.id));
  return rows.map((r) => r.id);
}
