"use server";
// Every form in the app posts to one of these. Each checks the session first.
import { eq, inArray, sql } from "drizzle-orm";
import OpenAI from "openai";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { companies, contacts, emailTemplates, graphViews, messages, profile } from "@/db/schema";
import * as ai from "@/lib/ai";
import * as data from "@/lib/data";
import * as importers from "@/lib/importers";
import * as jobs from "@/lib/jobs";
import { plural, sentOn, validEmailFormat } from "@/lib/format";
import { go, requireUser } from "@/lib/session";
import { AIError, unfilled } from "@/lib/templating";

const s = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const optInt = (v: string) => (/^\d+$/.test(v) ? Number(v) : null);
const refresh = () => revalidatePath("/", "layout");

/** AI failures become a message for the page instead of a crash. */
function aiError(e: unknown): { error: string } {
  if (e instanceof AIError || e instanceof OpenAI.APIError) return { error: `Error: ${e.message}` };
  throw e;
}

function contactFields(fd: FormData): data.ContactFields {
  const f: data.ContactFields = Object.fromEntries([...data.CONTACT_TEXT_FIELDS, "gradYear"].map((k) => [k, s(fd, k)]));
  if (fd.has("attributes")) f.attributes = data.parseAttributes(String(fd.get("attributes")));
  return f;
}

// --- contacts ---

export async function addContact(fd: FormData) {
  await requireUser();
  const source = s(fd, "source") || "paste";
  if (!(data.SOURCES as readonly string[]).includes(source)) throw new Error("Bad source");
  let id: number | null;
  try {
    id = await data.addContact(s(fd, "name"), source as data.Source, s(fd, "company"), contactFields(fd));
  } catch (e) {
    go("/contacts", (e as Error).message);
  }
  if (id === null) go("/contacts", `${s(fd, "name")} at ${s(fd, "company") || "no company"}, or someone with the same LinkedIn or email, is already saved.`);
  if (s(fd, "next") === "open") go(`/contacts/${id}`);
  // Default: back to the add form, company kept, since contacts usually come in batches.
  go(`/contacts?add=1&company=${encodeURIComponent(s(fd, "company"))}`, `Added ${s(fd, "name")}.`);
}

export async function updateContact(id: number, fd: FormData) {
  await requireUser();
  let error = "";
  try {
    await data.updateContact(id, s(fd, "name"), s(fd, "company"), contactFields(fd));
  } catch (e) {
    error = (e as Error).message;
  }
  go(`/contacts/${id}`, error || "Saved.");
}

/** Deletes the checked contacts, or every contact when the "all" button sent the form. Drafts and messages go with them. */
export async function deleteContacts(fd: FormData) {
  await requireUser();
  const ids = fd.getAll("id").map(Number).filter(Number.isInteger);
  if (!fd.has("all") && !ids.length) go("/contacts", "Tick the contacts to delete first.");
  const gone = await (fd.has("all") ? db.delete(contacts) : db.delete(contacts).where(inArray(contacts.id, ids)))
    .returning({ id: contacts.id, companyId: contacts.companyId });
  // Their companies go too once nobody is left there (companies with applications stay).
  await data.deleteUnusedCompanies(gone.map((c) => c.companyId));
  refresh();
  go("/contacts", `Deleted ${plural(gone.length, "contact")}.`);
}

export async function setStatus(id: number, fd: FormData) {
  await requireUser();
  await data.setStatus(id, s(fd, "status"));
  refresh();
}

/** Form posts `days` (e.g. 3), or `dismiss` to stop reminding. */
export async function snoozeFollowup(id: number, fd: FormData) {
  await requireUser();
  const days = fd.has("dismiss") ? null : optInt(s(fd, "days"));
  if (!fd.has("dismiss") && days === null) throw new Error("Bad days");
  await data.snoozeFollowup(id, days);
  refresh();
}

export type Draft = { subject: string; body: string; kind: "initial" | "followup"; channel: data.Channel; unfilled: string[] };
export type DraftState = { draft?: Draft; error?: string } | null;

export async function draftWithAI(contactId: number, _prev: DraftState, fd: FormData): Promise<DraftState> {
  await requireUser();
  const c = await data.getContact(contactId);
  const [tpl] = await db.select().from(emailTemplates).where(eq(emailTemplates.id, Number(fd.get("templateId"))));
  if (!c || !tpl) return { error: "Contact or template not found." };
  const [co] = c.companyId ? await db.select().from(companies).where(eq(companies.id, c.companyId)) : [];
  const prior = await db.select().from(messages).where(eq(messages.contactId, contactId)).orderBy(messages.id);
  try {
    const channel = data.defaultChannel(c);
    const { subject, body } = await ai.draft(tpl, await data.getDraftProfile(), c, co ?? null, prior, s(fd, "instruction"), channel);
    return { draft: { subject, body, kind: tpl.kind, channel, unfilled: unfilled(`${subject}\n${body}`) } };
  } catch (e) {
    return aiError(e);
  }
}

export async function saveDraft(contactId: number, fd: FormData) {
  await requireUser();
  const kind = s(fd, "kind") === "followup" ? "followup" : "initial";
  await data.recordDraft(contactId, kind, s(fd, "subject"), String(fd.get("body") ?? ""), s(fd, "channel") === "linkedin" ? "linkedin" : "email");
  go(`/contacts/${contactId}`, "Draft saved.");
}

export async function updateDraft(messageId: number, subject: string, body: string) {
  await requireUser();
  await data.updateDraft(messageId, String(subject).trim(), String(body));
  refresh();
}

/** Rewrite an unsent email draft as a LinkedIn message. Returns the new body for the open editor. */
export async function convertToLinkedin(messageId: number, subject: string, body: string): Promise<{ body?: string; error?: string }> {
  await requireUser();
  const [m] = await db.select().from(messages).where(eq(messages.id, messageId));
  const c = m && !m.sentAt ? await data.getContact(m.contactId) : null;
  if (!c) return { error: "Draft not found or already sent." };
  try {
    const msg = await ai.toLinkedin({ subject: String(subject), body: String(body) }, await data.getProfile(), c);
    await data.updateDraft(messageId, "", msg, "linkedin");
    refresh();
    return { body: msg };
  } catch (e) {
    return aiError(e);
  }
}

/** Redraft a LinkedIn draft as an email now that the contact has an address. Returns the new text for the open editor. */
export async function switchToEmail(messageId: number): Promise<{ subject?: string; body?: string; error?: string }> {
  await requireUser();
  try {
    const d = await jobs.redraftAsEmail(messageId);
    refresh();
    return { subject: d.subject, body: d.body };
  } catch (e) {
    if (e instanceof Error && /Draft not found|Add their email/.test(e.message)) return { error: e.message };
    return aiError(e);
  }
}

export async function deleteDraft(messageId: number) {
  await requireUser();
  await data.deleteDraft(messageId);
  refresh();
}

export async function deleteMessage(messageId: number) {
  await requireUser();
  await data.deleteMessage(messageId);
  refresh();
}

export async function setLater(messageId: number, later: boolean) {
  await requireUser();
  await data.setLater(messageId, later);
  refresh();
}

const BULK = {
  delete: { run: data.deleteDraft, done: "Deleted" },
  later: { run: (id: number) => data.setLater(id, true), done: "Saved for later:" },
  unlater: { run: (id: number) => data.setLater(id, false), done: "Moved back to Unsent:" },
  sent: { run: (id: number) => data.markSent(id), done: "Marked sent:" },
  replied: { run: (id: number) => data.markReplied(id), done: "Marked replied:" },
  unsend: { run: data.markUnsent, done: "Moved back to drafts:" },
  deleteSent: { run: data.deleteMessage, done: "Deleted" },
} as const;

/** Drafts page bulk bar: one action on every ticked message. */
export async function bulkDrafts(fd: FormData) {
  await requireUser();
  const view = s(fd, "view");
  const back = view === "later" || view === "sent" ? `/drafts?view=${view}` : "/drafts";
  const op = BULK[s(fd, "op") as keyof typeof BULK];
  const ids = fd.getAll("id").map(Number).filter(Number.isInteger);
  if (!op || !ids.length) go(back, "Tick some messages first.");
  // ponytail: one call per message so each contact's status and follow-up update; batch it if counts get large.
  for (const id of ids) await op.run(id);
  refresh();
  go(back, `${op.done} ${plural(ids.length, view === "sent" ? "message" : "draft")}.`);
}

export async function markSent(messageId: number, channel?: unknown, day?: unknown) { // unknown: a bound form action passes FormData here
  await requireUser();
  await data.markSent(messageId, typeof day === "string" && day ? sentOn(day) : new Date(), channel === "linkedin" || channel === "email" ? channel : undefined);
  refresh();
}

export async function markUnsent(messageId: number) {
  await requireUser();
  await data.markUnsent(messageId);
  refresh();
}

export async function markReplied(messageId: number) {
  await requireUser();
  await data.markReplied(messageId);
  refresh();
}

// --- companies ---

/** The editable company fields; sends `back` with an error when the email format is malformed. */
function companyFields(fd: FormData, back: string) {
  const emailFormat = s(fd, "emailFormat").toLowerCase();
  if (emailFormat && !validEmailFormat(emailFormat)) go(back, "Email format needs {first} or {last} and a domain, e.g. {first}.{last}@rbc.com.");
  return { domain: s(fd, "domain"), scale: s(fd, "scale"), emailFormat, priority: optInt(s(fd, "priority")) ?? 2, notes: s(fd, "notes") };
}

export async function addCompany(fd: FormData) {
  await requireUser();
  const fields = companyFields(fd, "/companies?add=1");
  const [dup] = await db.select({ name: companies.name }).from(companies).where(sql`lower(${companies.name}) = lower(${s(fd, "name")})`);
  if (dup) go("/companies?add=1", `${dup.name} is already saved.`);
  const id = await data.getOrCreateCompany(s(fd, "name"));
  if (!id) go("/companies?add=1", "Enter a company name.");
  await db.update(companies).set(fields).where(eq(companies.id, id));
  if (s(fd, "next") === "open") go(`/companies/${id}`);
  go("/companies?add=1", `Added ${s(fd, "name")}.`);
}

export async function deleteCompanies(fd: FormData) {
  await requireUser();
  if (fd.has("unused")) {
    const n = await data.deleteUnusedCompanies();
    refresh();
    go("/companies", `Removed ${plural(n, "company")} with no contacts or applications.`);
  }
  const ids = fd.getAll("id").map(Number).filter(Number.isInteger);
  if (!fd.has("all") && !ids.length) go("/companies", "Tick the companies to delete first.");
  const n = await data.deleteCompanies(fd.has("all") ? null : ids);
  refresh();
  go("/companies", `Deleted ${plural(n, "company")}.`);
}

export async function updateCompany(id: number, fd: FormData) {
  await requireUser();
  await db.update(companies).set(companyFields(fd, `/companies/${id}`)).where(eq(companies.id, id));
  go(`/companies/${id}`, "Saved.");
}

export async function refreshNews(id: number) {
  await requireUser();
  const [co] = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, id));
  if (!co) go("/companies");
  let msg: string | undefined;
  try {
    const news = await ai.researchCompany(co.name);
    await db.update(companies).set({ news, newsUpdatedAt: new Date() }).where(eq(companies.id, id));
  } catch (e) {
    msg = aiError(e).error;
  }
  go(`/companies/${id}`, msg);
}

// --- find ---

export type Found = ai.FoundPerson & { company: string; saved: boolean };
export type FindState = { people?: Found[]; error?: string } | null;

export async function findPeople(_prev: FindState, fd: FormData): Promise<FindState> {
  await requireUser();
  const company = s(fd, "company");
  try {
    const people = await ai.findPeople(company, s(fd, "focus"), await data.getProfile());
    if (!people.length) return { error: "No people found. Try a broader focus." };
    return {
      people: await Promise.all(people.map(async (p) => ({ ...p, company, saved: await data.contactExists(p.name, company, p.linkedin_url ?? "") }))),
    };
  } catch (e) {
    return aiError(e);
  }
}

export async function addFound(fd: FormData) {
  await requireUser();
  let added = 0, skipped = 0;
  for (const raw of fd.getAll("pick")) {
    const p = JSON.parse(String(raw)) as Found;
    const notes = `${p.why_relevant ?? ""}\nSource: ${p.source_url ?? ""}`.trim();
    const id = await data.addContact(p.name, "ai_search", p.company, {
      title: p.title ?? "", linkedinUrl: p.linkedin_url ?? "", notes,
    });
    if (id) added++;
    else skipped++;
  }
  go("/contacts", `Added ${added} to contacts${skipped ? `, ${skipped} already saved.` : "."}`);
}

export type ParseState = { parsed?: ai.Parsed; error?: string } | null;

export async function parseProfile(_prev: ParseState, fd: FormData): Promise<ParseState> {
  await requireUser();
  try {
    return { parsed: await ai.parseProfile(s(fd, "text")) };
  } catch (e) {
    return aiError(e);
  }
}

// --- applications ---

export async function addApplication(fd: FormData) {
  await requireUser();
  try {
    await data.addApplication(s(fd, "company"), s(fd, "role"), s(fd, "url"), optInt(s(fd, "referrerContactId")));
  } catch (e) {
    go("/applications", (e as Error).message);
  }
  refresh();
}

export async function updateApplication(id: number, fd: FormData) {
  await requireUser();
  await data.updateApplication(id, s(fd, "status"), optInt(s(fd, "referrerContactId")));
  refresh();
}

// --- templates and profile ---

export async function saveTemplate(fd: FormData) {
  await requireUser();
  const values = {
    name: s(fd, "name"), kind: s(fd, "kind") === "followup" ? "followup" as const : "initial" as const,
    subject: s(fd, "subject"), body: String(fd.get("body") ?? ""),
  };
  const id = optInt(s(fd, "id"));
  if (id) await db.update(emailTemplates).set(values).where(eq(emailTemplates.id, id));
  else await db.insert(emailTemplates).values(values);
  go("/templates", "Template saved.");
}

/** Drafts already written keep their text; a batch job using it drafts freely for the people it hasn't reached. */
export async function deleteTemplate(id: number) {
  await requireUser();
  await db.delete(emailTemplates).where(eq(emailTemplates.id, id));
  go("/templates", "Template deleted.");
}

export async function saveProfile(fd: FormData) {
  await requireUser();
  await db.update(profile).set({
    name: s(fd, "name"), program: s(fd, "program"), resumeText: String(fd.get("resumeText") ?? ""),
    story: String(fd.get("story") ?? ""), targetRoles: s(fd, "targetRoles"),
    voiceSamples: String(fd.get("voiceSamples") ?? ""), followupDays: optInt(s(fd, "followupDays")) || 5,
    pitchGeneric: String(fd.get("pitchGeneric") ?? ""), pitchInfra: String(fd.get("pitchInfra") ?? ""), pitchTech: String(fd.get("pitchTech") ?? ""),
    pitchBanking: String(fd.get("pitchBanking") ?? ""), pitchInvesting: String(fd.get("pitchInvesting") ?? ""), pitchMarkets: String(fd.get("pitchMarkets") ?? ""),
  }).where(eq(profile.id, 1));
  go("/profile", "Profile saved.");
}

// --- import ---
// The browser keeps the uploaded file and sends it again on each step, so nothing is stored between steps.

export type ImportState = {
  report?: importers.Report; error?: string;
  table?: Omit<importers.Table, "rows"> & { preview: Record<string, string>; mapping: Record<string, string> };
} | null;

async function file(fd: FormData) {
  const f = fd.get("file");
  if (!(f instanceof File) || !f.size) throw new Error("Choose a file first.");
  return { name: f.name, data: Buffer.from(await f.arrayBuffer()) };
}

export async function importLinkedin(_prev: ImportState, fd: FormData): Promise<ImportState> {
  await requireUser();
  try {
    const report = await importers.importLinkedin((await file(fd)).data);
    refresh();
    return { report };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

export async function importSheet(_prev: ImportState, fd: FormData): Promise<ImportState> {
  await requireUser();
  try {
    const f = await file(fd);
    const { rows, ...table } = await importers.readTable(f.name, f.data, s(fd, "sheet") || undefined);
    if (fd.get("step") !== "import") {
      return { table: { ...table, preview: rows[0] ?? {}, mapping: await importers.savedMapping(table.headers) } };
    }
    const mapping = Object.fromEntries(table.headers.map((h, i) => [h, s(fd, `map_${i}`)]));
    await importers.saveMapping(table.headers, mapping);
    const report = await importers.importRows(rows, mapping, "import");
    refresh();
    return { report };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

// --- batch jobs ---

export async function startJob(fd: FormData) {
  await requireUser();
  const k = s(fd, "kind");
  const kind = k === "enrich" || k === "email" ? k : "draft";
  const ids = fd.getAll("contactId").map(Number).filter(Number.isInteger);
  let id: number;
  try {
    id = await jobs.createJob(kind, s(fd, "instruction"), kind === "draft" ? optInt(s(fd, "templateId")) : null, ids);
  } catch (e) {
    go("/batch", (e as Error).message);
  }
  go(`/batch/${id}`);
}

export async function runJobItem(itemId: number) {
  await requireUser();
  return jobs.runItem(itemId);
}

export async function pendingJobItems(jobId: number) {
  await requireUser();
  return jobs.pendingItems(jobId);
}

export async function cancelJob(jobId: number) {
  await requireUser();
  await jobs.cancelJob(jobId);
  refresh();
}

export async function retryJob(jobId: number) {
  await requireUser();
  await jobs.retryFailed(jobId);
  refresh();
}

// --- network graph ---

export async function saveGraphView(levels: string[], fd: FormData) {
  await requireUser();
  const name = s(fd, "name") || levels.join(" → ");
  const [v] = await db.insert(graphViews).values({ name, levels }).returning({ id: graphViews.id });
  go(`/graph?view=${v.id}`, `Saved view “${name}”.`);
}

export async function deleteGraphView(id: number) {
  await requireUser();
  await db.delete(graphViews).where(eq(graphViews.id, id));
  go("/graph");
}
