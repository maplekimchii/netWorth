// Storage rules for netWorth: duplicates, status transitions, follow-up dates. Port of v1 db.py.
import { and, asc, desc, eq, ilike, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import {
  applications, companies, contactSource, contactStatus, appStatus, contacts, emailTemplates, messageChannel, messages, profile,
} from "@/db/schema";
import { addDays, detectEmailFormat, TEMPLATE_USES, today, TRACKS, TYPES, TZ } from "./format";
import { latestThread, type Profile } from "./templating";

/** Template lists follow the order set on the Templates page; a template's number is its place in this list. */
export const TEMPLATE_ORDER = [asc(emailTemplates.position), asc(emailTemplates.id)];

export type TemplateValues = { name: string; kind: "initial" | "followup"; subject: string; body: string; use?: string };

/** Create a template at the end of the list, or replace one. `use` left out keeps the saved one. */
export async function saveTemplate(id: number | null, v: TemplateValues) {
  if (!v.name.trim() || !v.body.trim()) throw new Error("A template needs a name and a body.");
  if (v.use !== undefined && v.use !== "" && !(v.use in TEMPLATE_USES)) throw new Error(`Unknown use: ${v.use}`);
  const [t] = id ? await db.update(emailTemplates).set(v).where(eq(emailTemplates.id, id)).returning()
    : await db.insert(emailTemplates).values({ ...v, position: sql`(select coalesce(max(position), 0) + 1 from email_templates)` }).returning();
  return t as typeof t | undefined;
}

/** Move a template to `place` (1 = first). The others keep their order and close the gap. */
export async function placeTemplate(id: number, place: number) {
  const ids = (await db.select({ id: emailTemplates.id }).from(emailTemplates).orderBy(...TEMPLATE_ORDER)).map((t) => t.id);
  if (!ids.includes(id)) throw new Error(`No template with id ${id}.`);
  const rest = ids.filter((x) => x !== id);
  rest.splice(Math.max(0, Math.min(rest.length, place - 1)), 0, id);
  await Promise.all(rest.map((tid, i) => db.update(emailTemplates).set({ position: i + 1 }).where(eq(emailTemplates.id, tid))));
}

export const STATUSES = contactStatus.enumValues;
export const APP_STATUSES = appStatus.enumValues;
export const SOURCES = contactSource.enumValues;
export type Status = (typeof STATUSES)[number];
export type Source = (typeof SOURCES)[number];
export type AppStatus = (typeof APP_STATUSES)[number];
// Automation (drafting, marking sent/replied) may only move contacts that are in one of these states.
const OPEN: Status[] = ["to_contact", "drafted", "sent"];

export const cleanName = (name: string | null | undefined) => (name ?? "").split(/\s+/).filter(Boolean).join(" ");
const localDate = (col: SQL | typeof messages.createdAt) => sql`(${col} at time zone ${TZ})::date`;

export async function getOrCreateCompany(name: string | null | undefined): Promise<number | null> {
  const n = cleanName(name);
  if (!n) return null;
  const find = () => db.select({ id: companies.id }).from(companies).where(sql`lower(${companies.name}) = lower(${n})`);
  const [row] = await find();
  if (row) return row.id;
  await db.insert(companies).values({ name: n }).onConflictDoNothing();
  return (await find())[0].id;
}

async function companyIdIfExists(name: string): Promise<number | null | undefined> {
  const n = cleanName(name);
  if (!n) return null;
  const [row] = await db.select({ id: companies.id }).from(companies).where(sql`lower(${companies.name}) = lower(${n})`);
  return row?.id; // undefined: company unknown, so no contact there can be a duplicate
}

/** The profile slug the contacts_linkedin_ci index compares: ca.linkedin.com/in/Jane-Doe/ and linkedin.com/in/jane-doe match. */
const linkedinKey = (url: typeof contacts.linkedinUrl | string) => sql`lower(substring(${url} from '/in/([^/?#]+)'))`;

/** Duplicate rule, mirrored by the unique indexes on contacts: same name at the same company, or the same LinkedIn profile or email. */
async function isDup(name: string, companyId: number | null | undefined, linkedinUrl = "", email = "") {
  const match = or(
    companyId === undefined ? undefined : and(
      sql`lower(${contacts.name}) = lower(${cleanName(name)})`,
      sql`${contacts.companyId} is not distinct from ${companyId}`,
    ),
    linkedinUrl.trim() ? sql`${linkedinKey(contacts.linkedinUrl)} = ${linkedinKey(linkedinUrl.trim())}` : undefined,
    email.trim() ? sql`lower(${contacts.email}) = lower(${email.trim()})` : undefined,
  );
  if (!match) return false; // nothing to compare; where(undefined) would match every row
  const rows = await db.select({ id: contacts.id }).from(contacts).where(match).limit(1);
  return rows.length > 0;
}

/** Same duplicate rule as addContact, without creating the company. */
export async function contactExists(name: string, company = "", linkedinUrl = "") {
  return isDup(name, await companyIdIfExists(company), linkedinUrl);
}

/** Postgres unique_violation, from either driver (drizzle wraps it in `cause`). */
const isUniqueViolation = (e: unknown) => {
  const err = e as { code?: string; cause?: { code?: string } };
  return err?.code === "23505" || err?.cause?.code === "23505";
};

export const CONTACT_TEXT_FIELDS = [
  "title", "email", "linkedinUrl", "howConnected", "notes", "type", "team", "track", "school", "program", "location", "gender",
] as const;
export const GENDERS = ["woman", "man", "nonbinary"] as const;

/** Map what people type or import ("F", "Female", "Ms") to a GENDERS value, or "" when unclear. */
export function normGender(v: string): string {
  const s = v.trim().toLowerCase().replace(/\.$/, "");
  if (["woman", "female", "f", "w", "ms", "mrs", "miss", "she", "she/her"].includes(s)) return "woman";
  if (["man", "male", "m", "mr", "he", "he/him"].includes(s)) return "man";
  if (["nonbinary", "non-binary", "nb", "they", "they/them"].includes(s)) return "nonbinary";
  return "";
}
export type ContactFields = Partial<Record<(typeof CONTACT_TEXT_FIELDS)[number], string>> & {
  gradYear?: string; attributes?: Record<string, string>;
};

/** "city: Toronto" lines to {city: "Toronto"}. Keys are lowercased with spaces as underscores so graph levels match. */
export function parseAttributes(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf(":");
    const k = line.slice(0, i).trim().toLowerCase().replace(/\s+/g, "_");
    if (i > 0 && k && line.slice(i + 1).trim()) out[k] = line.slice(i + 1).trim();
  }
  return out;
}

function contactValues(f: ContactFields) {
  const year = Number.parseInt(f.gradYear ?? "", 10);
  return {
    ...Object.fromEntries(CONTACT_TEXT_FIELDS.map((k) => [k, (f[k] ?? "").trim()])),
    gender: normGender(f.gender ?? ""),
    track: (TRACKS as readonly string[]).includes(f.track ?? "") ? f.track! : "",
    gradYear: Number.isFinite(year) ? year : null,
    ...(f.attributes ? { attributes: f.attributes } : {}),
  } as Record<(typeof CONTACT_TEXT_FIELDS)[number], string> & { gradYear: number | null; attributes?: Record<string, string> };
}

/** Returns the new id, or null when they're already saved (see isDup). */
export async function addContact(name: string, source: Source, company = "", fields: ContactFields = {}) {
  const n = cleanName(name);
  if (!n) throw new Error("A contact needs a name.");
  const companyId = await getOrCreateCompany(company);
  const values = contactValues(fields);
  if (await isDup(n, companyId, values.linkedinUrl, values.email)) return null;
  // No type given: use the most common one among people already at this company.
  if (!values.type && companyId) {
    const [top] = await db.select({ type: contacts.type }).from(contacts)
      .where(and(eq(contacts.companyId, companyId), sql`${contacts.type} <> ''`))
      .groupBy(contacts.type).orderBy(sql`count(*) desc`).limit(1);
    values.type = top?.type ?? "";
  }
  try {
    const [row] = await db.insert(contacts)
      .values({ name: n, source, companyId, ...values }).returning({ id: contacts.id });
    return row.id;
  } catch (e) {
    if (isUniqueViolation(e)) return null; // saved by a concurrent request since the check
    throw e;
  }
}

export async function updateContact(id: number, name: string, company: string, fields: ContactFields) {
  try {
    await db.update(contacts)
      .set({ name: cleanName(name), companyId: await getOrCreateCompany(company), ...contactValues(fields) })
      .where(eq(contacts.id, id));
  } catch (e) {
    if (isUniqueViolation(e)) throw new Error("Another contact already has this name at this company, or the same LinkedIn or email.");
    throw e;
  }
}

/** Delete companies (all when `ids` is null). Their contacts stay, without a company; their applications go. */
export async function deleteCompanies(ids: number[] | null) {
  const which = ids ? inArray(companies.id, ids) : undefined;
  await db.update(contacts).set({ companyId: null }).where(ids ? inArray(contacts.companyId, ids) : isNotNull(contacts.companyId));
  await (ids ? db.delete(applications).where(inArray(applications.companyId, ids)) : db.delete(applications));
  return (await db.delete(companies).where(which).returning({ id: companies.id })).length;
}

/** Delete companies no contact or application points to; only among `ids` when given. Returns how many went. */
export async function deleteUnusedCompanies(ids?: (number | null)[]) {
  const only = ids?.filter((i): i is number => i !== null);
  if (only && !only.length) return 0;
  const gone = await db.delete(companies).where(and(
    only ? inArray(companies.id, only) : undefined,
    sql`not exists (select 1 from ${contacts} where ${contacts.companyId} = ${companies.id})`,
    sql`not exists (select 1 from ${applications} where ${applications.companyId} = ${companies.id})`,
  )).returning({ id: companies.id });
  return gone.length;
}

export async function getContact(id: number) {
  const [row] = await db.select({ c: contacts, company: companies.name }).from(contacts)
    .leftJoin(companies, eq(companies.id, contacts.companyId)).where(eq(contacts.id, id));
  return row ? { ...row.c, company: row.company } : null;
}

/** Type filter: a TYPES value, or "none" for contacts with no type yet. */
export type ContactFilter = {
  status?: string; companyId?: number; source?: string; q?: string; type?: string;
  scale?: string; priority?: number; rank?: string; school?: string; connected?: string; followup?: string;
};

/** "Managing Director, Head of Tech" → "Managing Director", the same rank the graph groups by. */
const rankOf = sql`lower(trim(split_part(${contacts.title}, ',', 1)))`;

/** WHERE clauses for a ContactFilter; the query must join companies. Shared by contact and draft lists. */
function contactWhere(f: ContactFilter): SQL[] {
  const where: SQL[] = [];
  const q = f.q?.trim();
  if (q) where.push(or(ilike(contacts.name, `%${q}%`), ilike(contacts.title, `%${q}%`), ilike(companies.name, `%${q}%`))!);
  if (f.status && (STATUSES as readonly string[]).includes(f.status)) where.push(eq(contacts.status, f.status as Status));
  if (f.companyId) where.push(eq(contacts.companyId, f.companyId));
  if (f.source && (SOURCES as readonly string[]).includes(f.source)) where.push(eq(contacts.source, f.source as Source));
  if (f.type === "none") where.push(eq(contacts.type, ""));
  else if (f.type && (TYPES as readonly string[]).includes(f.type)) where.push(eq(contacts.type, f.type));
  if (f.scale === "none") where.push(sql`coalesce(${companies.scale}, '') = ''`);
  else if (f.scale) where.push(eq(companies.scale, f.scale));
  if (f.priority) where.push(eq(companies.priority, f.priority));
  if (f.rank) where.push(sql`${rankOf} = lower(${f.rank})`);
  if (f.school) where.push(sql`lower(trim(${contacts.school})) = lower(${f.school})`);
  // "How connected" holds several values ("Waterloo alum, Korean"); match any one of them.
  if (f.connected) where.push(sql`exists (select 1 from unnest(regexp_split_to_array(${contacts.howConnected}, '[,;]')) p where lower(trim(p)) = lower(${f.connected}))`);
  if (f.followup === "due") where.push(and(eq(contacts.status, "sent"), sql`${contacts.nextFollowupDate} <= ${today()}::date`)!);
  if (f.followup === "never") where.push(sql`not exists (select 1 from ${messages} where ${messages.contactId} = ${contacts.id} and ${messages.sentAt} is not null)`);
  return where;
}

export async function listContacts(f: ContactFilter = {}) {
  const rows = await db.select({ c: contacts, company: companies.name }).from(contacts)
    .leftJoin(companies, eq(companies.id, contacts.companyId)).where(and(...contactWhere(f)))
    .orderBy(desc(contacts.createdAt), desc(contacts.id));
  return rows.map((r) => ({ ...r.c, company: r.company }));
}

/** A company's email format: the saved one, else the one most of its contacts' emails follow. */
export async function companyEmailFormat(companyId: number): Promise<{ format: string; detected: number } | null> {
  const [co] = await db.select({ format: companies.emailFormat }).from(companies).where(eq(companies.id, companyId));
  if (co?.format) return { format: co.format, detected: 0 };
  const people = await db.select({ name: contacts.name, email: contacts.email }).from(contacts)
    .where(and(eq(contacts.companyId, companyId), sql`${contacts.email} <> ''`));
  const d = detectEmailFormat(people);
  return d && { format: d.format, detected: d.count };
}

/** Dropdown values for the contact filter bar: what's actually in the data, deduped ignoring case. */
/** Unique non-empty values, case-insensitively; the first spelling wins, like the graph. */
function distinct(vs: string[]) {
  const seen = new Map<string, string>();
  for (const v of vs.map((x) => x.trim()).filter(Boolean)) if (!seen.has(v.toLowerCase())) seen.set(v.toLowerCase(), v);
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

export const SUGGEST_FIELDS = ["company", "title", "team", "location", "school", "program", "howConnected"] as const;

/** Values already used in each groupable field, for autocomplete on contact forms. */
export async function contactSuggestions(): Promise<Record<(typeof SUGGEST_FIELDS)[number], string[]>> {
  const [rows, cos] = await Promise.all([
    db.select({ title: contacts.title, team: contacts.team, location: contacts.location, school: contacts.school,
      program: contacts.program, howConnected: contacts.howConnected }).from(contacts).orderBy(contacts.id),
    db.select({ name: companies.name }).from(companies),
  ]);
  const col = (k: Exclude<(typeof SUGGEST_FIELDS)[number], "company">) => distinct(rows.map((r) => r[k]));
  return {
    company: distinct(cos.map((c) => c.name)), title: col("title"), team: col("team"), location: col("location"),
    school: col("school"), program: col("program"), howConnected: distinct(rows.flatMap((r) => r.howConnected.split(/[,;]/))),
  };
}

export async function contactFilterOptions() {
  const [rows, cos] = await Promise.all([
    db.select({ school: contacts.school, title: contacts.title, connected: contacts.howConnected }).from(contacts).orderBy(contacts.id),
    db.select({ id: companies.id, name: companies.name }).from(companies).orderBy(companies.name),
  ]);
  return {
    companies: cos,
    schools: distinct(rows.map((r) => r.school)),
    ranks: distinct(rows.map((r) => r.title.split(",")[0])),
    connected: distinct(rows.flatMap((r) => r.connected.split(/[,;]/))),
  };
}

export async function getProfile(): Promise<Profile> {
  const [p] = await db.select().from(profile).where(eq(profile.id, 1));
  return p;
}

/** Profile for drafting: my latest sent first emails join the voice samples, since those are the versions I fixed by hand. */
export async function getDraftProfile(): Promise<Profile> {
  const [p, sent] = await Promise.all([getProfile(), db.select({ subject: messages.subject, body: messages.body }).from(messages)
    .where(and(isNotNull(messages.sentAt), eq(messages.kind, "initial"), eq(messages.channel, "email")))
    .orderBy(desc(messages.sentAt)).limit(3)]);
  const examples = sent.map((m) => `Subject: ${m.subject}\n\n${m.body}`).join("\n\n---\n\n");
  return examples ? { ...p, voiceSamples: [p.voiceSamples, `Emails I actually sent:\n\n${examples}`].filter(Boolean).join("\n\n---\n\n") } : p;
}

async function followupDue(sentDate: string) {
  return addDays(sentDate, (await getProfile()).followupDays);
}

/** Manual status change. Only 'sent' keeps a follow-up date; every other status clears it. */
export async function setStatus(id: number, status: string) {
  if (!(STATUSES as readonly string[]).includes(status)) throw new Error(`Unknown status: ${status}`);
  const next = status === "sent" ? await followupDue(today()) : null;
  await db.update(contacts).set({ status: status as Status, nextFollowupDate: next }).where(eq(contacts.id, id));
}

/** Remind me in `days` (from today), or with null dismiss the follow-up. Status stays 'sent'. */
export async function snoozeFollowup(id: number, days: number | null, day = today()) {
  await db.update(contacts).set({ nextFollowupDate: days === null ? null : addDays(day, days) })
    .where(and(eq(contacts.id, id), eq(contacts.status, "sent")));
}

export const CHANNELS = messageChannel.enumValues;
export type Channel = (typeof CHANNELS)[number];
/** Draft for LinkedIn when there is no email to send to. */
export const defaultChannel = (c: { email: string }): Channel => (c.email ? "email" : "linkedin");

export async function recordDraft(
  contactId: number, kind: "initial" | "followup", subject: string, body: string, channel: Channel = "email",
) {
  const [m] = await db.insert(messages).values({ contactId, kind, subject, body, channel }).returning({ id: messages.id });
  await db.update(contacts).set({ status: "drafted" })
    .where(and(eq(contacts.id, contactId), inArray(contacts.status, ["to_contact", "sent"])));
  return m.id;
}

export async function updateDraft(messageId: number, subject: string, body: string, channel?: Channel) {
  await db.update(messages).set({ subject, body, channel }).where(and(eq(messages.id, messageId), isNull(messages.sentAt)));
}

/** Delete an unsent draft. A contact left 'drafted' with no drafts goes back to 'sent' (if anything was sent) or 'to_contact'. */
export async function deleteDraft(messageId: number) {
  const [m] = await db.delete(messages).where(and(eq(messages.id, messageId), isNull(messages.sentAt)))
    .returning({ contactId: messages.contactId });
  if (!m) return;
  const left = await db.select({ sentAt: messages.sentAt }).from(messages).where(eq(messages.contactId, m.contactId));
  if (left.some((x) => !x.sentAt)) return;
  await db.update(contacts).set({ status: left.length ? "sent" : "to_contact" })
    .where(and(eq(contacts.id, m.contactId), eq(contacts.status, "drafted")));
}

/** Delete any message, sent ones included. After a sent one, an open contact's status, follow-up date and
 * follow-up count are rebuilt from what's left, as if the deleted message never went out. */
export async function deleteMessage(messageId: number) {
  const [m] = await db.select({ sentAt: messages.sentAt }).from(messages).where(eq(messages.id, messageId));
  if (!m) return;
  if (!m.sentAt) return deleteDraft(messageId);
  const [{ contactId }] = await db.delete(messages).where(eq(messages.id, messageId)).returning({ contactId: messages.contactId });
  const left = await db.select({ kind: messages.kind, sentAt: messages.sentAt }).from(messages).where(eq(messages.contactId, contactId));
  const sent = left.filter((x) => x.sentAt);
  const last = sent.reduce<Date | null>((d, x) => (!d || x.sentAt! > d ? x.sentAt! : d), null);
  await db.update(contacts).set({
    status: left.some((x) => !x.sentAt) ? "drafted" : last ? "sent" : "to_contact",
    nextFollowupDate: last ? await followupDue(today(last)) : null,
    followupCount: threadFollowups(left),
  }).where(and(eq(contacts.id, contactId), inArray(contacts.status, OPEN)));
}

/** Follow-ups sent in the newest thread: a new first email starts the count over. */
const threadFollowups = (msgs: { kind: string; sentAt: Date | null }[]) => latestThread(msgs).filter((x) => x.kind === "followup").length;

/** Unsent drafts, newest first; or with `sent`, sent emails, most recently sent first. */
/** Park an unsent draft in Later, or bring it back. */
export async function setLater(messageId: number, later: boolean) {
  await db.update(messages).set({ later }).where(and(eq(messages.id, messageId), isNull(messages.sentAt)));
}

export type DraftView = "unsent" | "later" | "sent";

export async function listDrafts(view: DraftView = "unsent", f: ContactFilter = {}) {
  const sent = view === "sent";
  return db.select({ m: messages, name: contacts.name, email: contacts.email, linkedinUrl: contacts.linkedinUrl, company: companies.name })
    .from(messages).innerJoin(contacts, eq(contacts.id, messages.contactId))
    .leftJoin(companies, eq(companies.id, contacts.companyId))
    .where(and(sent ? isNotNull(messages.sentAt) : and(isNull(messages.sentAt), eq(messages.later, view === "later")), ...contactWhere(f)))
    .orderBy(sent ? desc(messages.sentAt) : desc(messages.createdAt));
}

/** Undo markSent (e.g. Outlook was opened but the email never went out). Replied emails stay sent. */
export async function markUnsent(messageId: number) {
  const [m] = await db.update(messages).set({ sentAt: null })
    .where(and(eq(messages.id, messageId), isNotNull(messages.sentAt), isNull(messages.repliedAt)))
    .returning({ contactId: messages.contactId, kind: messages.kind });
  if (!m) return;
  const left = await db.select({ kind: messages.kind, sentAt: messages.sentAt }).from(messages).where(eq(messages.contactId, m.contactId));
  await db.update(contacts).set({
    status: "drafted", nextFollowupDate: null, followupCount: threadFollowups(left),
  }).where(and(eq(contacts.id, m.contactId), eq(contacts.status, "sent")));
}

/** Record a draft as sent by email (Outlook) or as a LinkedIn message. Follow-ups work the same for both. */
export async function markSent(messageId: number, sentAt = new Date(), channel?: Channel) {
  const [m] = await db.select().from(messages).where(eq(messages.id, messageId));
  if (!m || m.sentAt) return;
  await db.update(messages).set({ sentAt, channel: channel ?? m.channel }).where(eq(messages.id, messageId));
  await db.update(contacts).set({
    status: "sent",
    nextFollowupDate: await followupDue(today(sentAt)),
    followupCount: m.kind === "followup" ? sql`${contacts.followupCount} + 1` : 0, // a first email starts a new thread
  }).where(and(eq(contacts.id, m.contactId), m.kind === "initial" ? undefined : inArray(contacts.status, OPEN))); // a new thread reopens a closed contact
}

export async function markReplied(messageId: number, repliedAt = new Date()) {
  const [m] = await db.select().from(messages).where(eq(messages.id, messageId));
  if (!m || m.repliedAt) return;
  await db.update(messages).set({ repliedAt, sentAt: m.sentAt ?? repliedAt }).where(eq(messages.id, messageId));
  await db.update(contacts).set({ status: "replied", nextFollowupDate: null })
    .where(and(eq(contacts.id, m.contactId), inArray(contacts.status, OPEN)));
}

export async function addApplication(company: string, role: string, url = "", referrerContactId: number | null = null) {
  const companyId = await getOrCreateCompany(company);
  if (companyId === null || !role.trim()) throw new Error("An application needs a company and a role.");
  await db.insert(applications).values({ companyId, role: role.trim(), url, referrerContactId });
}

export async function updateApplication(id: number, status: string, referrerContactId: number | null) {
  if (!(APP_STATUSES as readonly string[]).includes(status)) throw new Error(`Unknown application status: ${status}`);
  // Right-hand sides see the old row, so updated_at only moves when the status really changes.
  await db.update(applications).set({
    updatedAt: sql`case when ${applications.status} != ${status} then now() else ${applications.updatedAt} end`,
    appliedDate: sql`case when ${status} = 'applied' and ${applications.appliedDate} is null then ${today()}::date else ${applications.appliedDate} end`,
    status: status as AppStatus,
    referrerContactId,
  }).where(eq(applications.id, id));
}

export async function todayView(day = today()) {
  const due = await db.select({
    c: contacts, company: companies.name,
    daysLate: sql<number>`(${day}::date - ${contacts.nextFollowupDate})`.mapWith(Number),
    lastSent: sql<string | null>`(select max(${messages.sentAt}) from ${messages} where ${messages.contactId} = ${contacts.id})`,
  }).from(contacts).leftJoin(companies, eq(companies.id, contacts.companyId))
    .where(and(eq(contacts.status, "sent"), sql`${contacts.nextFollowupDate} <= ${day}::date`))
    .orderBy(contacts.nextFollowupDate);
  const unsent = await db.select({
    id: messages.id, subject: messages.subject, createdAt: messages.createdAt, contactId: contacts.id, name: contacts.name,
  }).from(messages).innerJoin(contacts, eq(contacts.id, messages.contactId))
    .where(and(isNull(messages.sentAt), eq(messages.later, false), eq(contacts.status, "drafted"),
      sql`${localDate(messages.createdAt)} <= ${addDays(day, -2)}::date`))
    .orderBy(messages.createdAt);
  const staleApps = await db.select({ a: applications, company: companies.name }).from(applications)
    .innerJoin(companies, eq(companies.id, applications.companyId))
    .where(and(inArray(applications.status, ["planned", "applied", "interview"]),
      sql`${localDate(sql`${applications.updatedAt}`)} <= ${addDays(day, -14)}::date`))
    .orderBy(applications.updatedAt);
  return {
    due: due.map((r) => ({ ...r.c, company: r.company, daysLate: r.daysLate, lastSent: r.lastSent ? new Date(r.lastSent) : null })),
    unsent,
    staleApps: staleApps.map((r) => ({ ...r.a, company: r.company })),
  };
}

export async function dueCount(day = today()) {
  const [r] = await db.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(contacts)
    .where(and(eq(contacts.status, "sent"), sql`${contacts.nextFollowupDate} <= ${day}::date`));
  return r.n;
}

/** Numbers for the Today tiles. replyRate is a whole percent over the last 30 days, or null with no sends. */
export async function stats(day = today()) {
  const sentDate = localDate(sql`${messages.sentAt}`);
  const [m] = await db.select({
    sent30: sql<number>`count(*) filter (where ${sentDate} >= ${addDays(day, -29)}::date)`.mapWith(Number),
    replied30: sql<number>`count(${messages.repliedAt}) filter (where ${sentDate} >= ${addDays(day, -29)}::date)`.mapWith(Number),
    sentWeek: sql<number>`count(*) filter (where ${sentDate} >= ${addDays(day, -6)}::date)`.mapWith(Number),
  }).from(messages);
  const [c] = await db.select({ calls: sql<number>`count(*)`.mapWith(Number) }).from(contacts).where(eq(contacts.status, "call"));
  return {
    due: await dueCount(day),
    sentWeek: m.sentWeek,
    replyRate: m.sent30 ? Math.round((100 * m.replied30) / m.sent30) : null,
    calls: c.calls,
  };
}
