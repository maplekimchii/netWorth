// MCP server for netWorth: every tool calls the same rules the pages use (lib/data, lib/jobs, lib/ai),
// so an AI assistant can do anything the user does in the app. JSON-RPC over HTTP; app/api/mcp/route.ts adds auth.
import { and, asc, countDistinct, desc, eq, ilike, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { applications, companies, contacts, emailTemplates, messages, profile } from "@/db/schema";
import * as ai from "./ai";
import * as data from "./data";
import { ROLES, SCALES, TEMPLATE_USES, TRACKS, TYPES, sentOn, validEmailFormat } from "./format";
import * as jobs from "./jobs";
import { dataValues, parseEdit, pickTemplate, unfilled } from "./templating";

type Args = Record<string, unknown>;
type Tool = { name: string; description: string; inputSchema: object; run: (a: Args) => Promise<unknown>; writes?: boolean };

// --- argument helpers: the client is trusted (token-gated) but its JSON is not ---
const has = (a: Args, k: string) => a[k] !== undefined && a[k] !== null;
const str = (a: Args, k: string) => (has(a, k) ? String(a[k]).trim() : "");
function int(a: Args, k: string): number {
  const n = Number(a[k]);
  if (!Number.isInteger(n)) throw new Error(`${k} must be an integer.`);
  return n;
}
const optInt = (a: Args, k: string) => (has(a, k) ? int(a, k) : null);
function ints(a: Args, k: string): number[] {
  if (!Array.isArray(a[k]) || !(a[k] as unknown[]).length) throw new Error(`${k} must be a non-empty array of ids.`);
  return (a[k] as unknown[]).map((v) => int({ v }, "v"));
}

// --- JSON Schema helpers ---
const S = (description: string, extra: object = {}) => ({ type: "string", description, ...extra });
const I = (description: string) => ({ type: "integer", description });
const B = (description: string) => ({ type: "boolean", description });
const IDS = (description: string) => ({ type: "array", items: { type: "integer" }, description });
const obj = (properties: Record<string, object>, required: string[] = []) => ({ type: "object", properties, required });

const CONTACT_FIELDS: Record<string, object> = {
  title: S("Job title, e.g. \"Associate, Infrastructure\""),
  email: S("Email address"),
  linkedin_url: S("LinkedIn profile URL"),
  how_connected: S("Comma-separated connections to me, e.g. \"Waterloo alum, Korean\". Drives template choice."),
  notes: S("Free notes used for personalizing drafts (past firms, what we talked about, who referred me)"),
  type: S("Line of work", { enum: ["", ...TYPES] }),
  team: S("Team or group, e.g. \"PU&I\", \"TMT\""),
  track: S("Which pitch they get; empty = guess from team and title", { enum: ["", ...TRACKS] }),
  school: S("Their school, short form, e.g. \"Waterloo\", \"UofT\""),
  program: S("Their program or degree"),
  location: S("City"),
  gender: S("Used only for Mr./Ms. greetings of VPs and above", { enum: ["", "woman", "man", "nonbinary"] }),
  grad_year: I("Graduation year"),
  attributes: { type: "object", additionalProperties: { type: "string" }, description: "Custom graph fields, e.g. {\"city\": \"Toronto\"}" },
};
// tool arg name -> data.ContactFields key
const FIELD_KEYS: Record<string, keyof data.ContactFields> = {
  title: "title", email: "email", linkedin_url: "linkedinUrl", how_connected: "howConnected", notes: "notes", type: "type",
  team: "team", track: "track", school: "school", program: "program", location: "location", gender: "gender", grad_year: "gradYear",
};

function contactFieldsFrom(a: Args, base: data.ContactFields = {}): data.ContactFields {
  const f: data.ContactFields = { ...base };
  for (const [arg, key] of Object.entries(FIELD_KEYS)) if (has(a, arg)) (f as Record<string, unknown>)[key] = str(a, arg);
  if (has(a, "attributes")) {
    if (typeof a.attributes !== "object" || Array.isArray(a.attributes)) throw new Error("attributes must be an object.");
    f.attributes = Object.fromEntries(Object.entries(a.attributes as Record<string, unknown>).map(([k, v]) => [k.trim().toLowerCase().replace(/\s+/g, "_"), String(v)]));
  }
  return f;
}

const COMPANY_FIELDS: Record<string, object> = {
  domain: S("Website domain, e.g. \"rbc.com\""),
  scale: S("Firm tier", { enum: ["", ...Object.values(SCALES).flat()] }),
  email_format: S("e.g. \"{first}.{last}@rbc.com\". Tokens: {first} {last} {f} {l}"),
  priority: I("1 (top) to 3"),
  notes: S("Why I'm interested; what they do. Used in drafts."),
};

function companyFieldsFrom(a: Args) {
  const set: Partial<typeof companies.$inferInsert> = {};
  if (has(a, "domain")) set.domain = str(a, "domain");
  if (has(a, "scale")) set.scale = str(a, "scale");
  if (has(a, "notes")) set.notes = str(a, "notes");
  if (has(a, "priority")) {
    const p = int(a, "priority");
    if (p < 1 || p > 3) throw new Error("priority must be 1, 2 or 3.");
    set.priority = p;
  }
  if (has(a, "email_format")) {
    const f = str(a, "email_format").toLowerCase();
    if (f && !validEmailFormat(f)) throw new Error("email_format needs {first} or {last} and a domain, e.g. {first}.{last}@rbc.com.");
    set.emailFormat = f;
  }
  return set;
}

async function contactOrThrow(id: number) {
  const c = await data.getContact(id);
  if (!c) throw new Error(`No contact with id ${id}.`);
  return c;
}

async function messageOrThrow(id: number) {
  const [m] = await db.select().from(messages).where(eq(messages.id, id));
  if (!m) throw new Error(`No message with id ${id}.`);
  return m;
}

async function companyRow(id: number | null) {
  return id ? (await db.select().from(companies).where(eq(companies.id, id)))[0] ?? null : null;
}

/** One row per contact in lists: enough to pick someone, without notes and history. */
const brief = (c: Awaited<ReturnType<typeof data.listContacts>>[number]) => ({
  id: c.id, name: c.name, company: c.company, title: c.title, status: c.status, type: c.type, team: c.team, school: c.school,
  how_connected: c.howConnected, email: c.email, has_linkedin: !!c.linkedinUrl, next_followup_date: c.nextFollowupDate,
});

export const INSTRUCTIONS = `netWorth is the user's personal CRM for finance recruiting networking (Toronto/Canada: banks, pensions, buy side).
Workflow, as the user does it in the app:
1. Find people (find_people, or the user pastes profiles: parse_profile) and save them with add_contacts. Save companies under their short "known as" name (RBC, Blair Franklin), full name in notes.
2. Draft with draft_message. Leave template_id out to auto-pick the template like the app does (cold, Waterloo alum, shared background, nudges, keep in touch). Templates fill {pitch} with the user's own words; AI writes only the [[slots]].
3. The user reviews and sends drafts themselves from Outlook or LinkedIn. This server cannot send anything. Call mark_sent only when the user says a message went out; it sets the follow-up date.
4. get_today lists follow-ups due, stale drafts and stale applications. Follow up with draft_message (it picks the nudge template), mark_replied when they answer, then set_contact_status to "call", "done" or "dead".
Batch work: start_batch, then call run_batch until nothing is pending. Deleting is permanent: confirm with the user before delete_* tools.
get_reference lists every allowed value (statuses, types, scales, tracks).`;

export const TOOLS: Tool[] = [
  // --- overview ---
  {
    name: "get_today", description: "The Today page: contacts whose follow-up is due, drafts unsent for 2+ days, applications untouched for 14+ days, and stats (due, sent this week, 30-day reply rate, calls).",
    inputSchema: obj({}),
    run: async () => {
      const [t, s] = await Promise.all([data.todayView(), data.stats()]);
      return { stats: s, followups_due: t.due.map((c) => ({ ...brief({ ...c }), days_late: c.daysLate, followups_sent: c.followupCount })), stale_drafts: t.unsent, stale_applications: t.staleApps };
    },
  },
  {
    name: "get_reference", description: "Allowed values for every field (statuses, contact types, company scales, tracks, roles, application statuses), the values already used in groupable contact fields, and template placeholders.",
    inputSchema: obj({}),
    run: async () => ({
      contact_statuses: data.STATUSES, application_statuses: data.APP_STATUSES, contact_types: TYPES, company_scales: SCALES,
      tracks: TRACKS, roles: ROLES, genders: data.GENDERS, channels: data.CHANNELS,
      template_uses: TEMPLATE_USES,
      pitch_rules: "{pitch} = first non-empty of: sector pitch (infra/tech, from track or team/title keywords), role pitch (banking/investing/markets, from type or company scale), generic.",
      template_placeholders: ["first_name", "last_name", "greeting_name", "company", "title", "my_name", "my_program", "target_role", "pitch"],
      used_values: await data.contactSuggestions(),
    }),
  },

  // --- contacts ---
  {
    name: "search_contacts", description: "Find contacts. All filters are optional and combine with AND. Returns brief rows; use get_contact for notes and history.",
    inputSchema: obj({
      q: S("Text in name, title or company"), status: S("Contact status", { enum: data.STATUSES }), company_id: I("Company id"),
      type: S("A contact type, or \"none\" for contacts without one"), scale: S("A company scale, or \"none\""), priority: I("Company priority: 1 (top) to 3"),
      school: S("Exact school, case-insensitive"), connected: S("One how_connected value, e.g. \"Korean\""),
      rank: S("Title before the first comma, e.g. \"Associate\""), followup: S("due = follow-up due now; never = never messaged", { enum: ["due", "never"] }),
      limit: I("Max rows, default 100"),
    }),
    run: async (a) => {
      const rows = await data.listContacts({
        q: str(a, "q"), status: str(a, "status"), companyId: optInt(a, "company_id") ?? undefined, type: str(a, "type"), scale: str(a, "scale"), priority: optInt(a, "priority") ?? undefined,
        school: str(a, "school"), connected: str(a, "connected"), rank: str(a, "rank"), followup: str(a, "followup"),
      });
      const limit = optInt(a, "limit") ?? 100;
      return { total: rows.length, contacts: rows.slice(0, limit).map(brief) };
    },
  },
  {
    name: "get_contact", description: "Everything about one contact: fields, company, every message (drafts and sent, with ids), applications they referred, and the template the app would pick next.",
    inputSchema: obj({ id: I("Contact id") }, ["id"]),
    run: async (a) => {
      const c = await contactOrThrow(int(a, "id"));
      const [msgs, tpls, apps, co] = await Promise.all([
        db.select().from(messages).where(eq(messages.contactId, c.id)).orderBy(asc(messages.id)),
        db.select().from(emailTemplates).orderBy(...data.TEMPLATE_ORDER),
        db.select({ id: applications.id, role: applications.role, status: applications.status }).from(applications).where(eq(applications.referrerContactId, c.id)),
        companyRow(c.companyId),
      ]);
      const next = pickTemplate(c, msgs, tpls);
      return {
        contact: c, company: co && { id: co.id, name: co.name, scale: co.scale, priority: co.priority, email_format: co.emailFormat },
        messages: msgs, referred_applications: apps, default_template: next && { id: next.id, name: next.name },
        pitch_used: dataValues(await data.getProfile(), { ...c, scale: co?.scale }).pitch,
      };
    },
  },
  {
    name: "add_contacts", description: "Save one or more contacts. A duplicate (same name at the same company, or the same LinkedIn profile or email as a saved contact) is skipped. The company is created if new. Without a type, the most common type at that company is used.",
    inputSchema: obj({
      contacts: { type: "array", items: obj({ name: S("Full name"), company: S("Company, short known-as name"), ...CONTACT_FIELDS }, ["name"]) },
    }, ["contacts"]),
    writes: true,
    run: async (a) => {
      if (!Array.isArray(a.contacts) || !a.contacts.length) throw new Error("contacts must be a non-empty array.");
      const out = [];
      for (const raw of a.contacts as Args[]) {
        try {
          const id = await data.addContact(str(raw, "name"), "paste", str(raw, "company"), contactFieldsFrom(raw));
          out.push(id ? { name: str(raw, "name"), id } : { name: str(raw, "name"), skipped: "already saved (same name at this company, or same LinkedIn or email)" });
        } catch (e) {
          out.push({ name: str(raw, "name"), error: (e as Error).message });
        }
      }
      return out;
    },
  },
  {
    name: "update_contact", description: "Change a contact's fields. Only the fields you pass change. Pass company \"\" to remove the company.",
    inputSchema: obj({ id: I("Contact id"), name: S("Full name"), company: S("Company name; created if new"), ...CONTACT_FIELDS }, ["id"]),
    writes: true,
    run: async (a) => {
      const c = await contactOrThrow(int(a, "id"));
      const base: data.ContactFields = {
        ...Object.fromEntries(data.CONTACT_TEXT_FIELDS.map((k) => [k, c[k]])), gradYear: c.gradYear ? String(c.gradYear) : "", attributes: c.attributes,
      };
      await data.updateContact(c.id, has(a, "name") ? str(a, "name") : c.name, has(a, "company") ? str(a, "company") : c.company ?? "", contactFieldsFrom(a, base));
      return data.getContact(c.id);
    },
  },
  {
    name: "delete_contacts", description: "Permanently delete contacts with all their drafts and messages. Their companies are removed too when nobody else is left there. Confirm with the user first.",
    inputSchema: obj({ ids: IDS("Contact ids") }, ["ids"]),
    writes: true,
    run: async (a) => {
      const gone = await db.delete(contacts).where(inArray(contacts.id, ints(a, "ids"))).returning({ id: contacts.id, companyId: contacts.companyId });
      return { deleted: gone.length, companies_removed: await data.deleteUnusedCompanies(gone.map((c) => c.companyId)) };
    },
  },
  {
    name: "set_contact_status", description: "Set a contact's status by hand. \"sent\" restarts the follow-up clock; any other status clears the follow-up date.",
    inputSchema: obj({ id: I("Contact id"), status: S("New status", { enum: data.STATUSES }) }, ["id", "status"]),
    writes: true,
    run: async (a) => { await data.setStatus(int(a, "id"), str(a, "status")); return contactOrThrow(int(a, "id")); },
  },
  {
    name: "snooze_followup", description: "Move a sent contact's follow-up reminder to N days from today, or dismiss it.",
    inputSchema: obj({ id: I("Contact id"), days: I("Days from today"), dismiss: B("Stop reminding") }, ["id"]),
    writes: true,
    run: async (a) => {
      const days = a.dismiss === true ? null : int(a, "days");
      await data.snoozeFollowup(int(a, "id"), days);
      return { next_followup_date: (await contactOrThrow(int(a, "id"))).nextFollowupDate };
    },
  },
  {
    name: "find_people", description: "AI web search for real people at a company worth contacting. Returns candidates with a saved flag; save the ones the user wants with add_contacts.",
    inputSchema: obj({ company: S("Company name"), focus: S("Optional focus, e.g. \"infrastructure team analysts\"") }, ["company"]),
    run: async (a) => {
      const company = str(a, "company");
      const people = await ai.findPeople(company, str(a, "focus"), await data.getProfile());
      return Promise.all(people.map(async (p) => ({ ...p, company, saved: await data.contactExists(p.name, company, p.linkedin_url ?? "") })));
    },
  },
  {
    name: "parse_profile", description: "Extract contact fields from pasted profile text (e.g. a LinkedIn page). Does not save; pass the result to add_contacts.",
    inputSchema: obj({ text: S("Pasted profile text") }, ["text"]),
    run: async (a) => ai.parseProfile(str(a, "text")),
  },

  // --- companies ---
  {
    name: "list_companies", description: "Companies with contact and application counts, highest priority first.",
    inputSchema: obj({ q: S("Text in the name"), scale: S("A company scale"), priority: I("1, 2 or 3") }),
    run: async (a) => {
      const rows = await db.select({
        co: companies, people: countDistinct(contacts.id), apps: countDistinct(applications.id),
      }).from(companies).leftJoin(contacts, eq(contacts.companyId, companies.id)).leftJoin(applications, eq(applications.companyId, companies.id))
        .where(and(
          has(a, "q") ? ilike(companies.name, `%${str(a, "q")}%`) : undefined,
          has(a, "scale") ? eq(companies.scale, str(a, "scale")) : undefined,
          has(a, "priority") ? eq(companies.priority, int(a, "priority")) : undefined,
        )).groupBy(companies.id).orderBy(asc(companies.priority), asc(companies.name));
      return rows.map((r) => ({
        id: r.co.id, name: r.co.name, scale: r.co.scale, priority: r.co.priority, domain: r.co.domain, email_format: r.co.emailFormat,
        contacts: r.people, applications: r.apps,
      }));
    },
  },
  {
    name: "get_company", description: "One company with its notes, news, email format (saved or detected from contacts), contacts and applications. Look up by id or by name.",
    inputSchema: obj({ id: I("Company id"), name: S("Company name, case-insensitive") }),
    run: async (a) => {
      const [co] = await db.select().from(companies).where(has(a, "id") ? eq(companies.id, int(a, "id")) : sql`lower(${companies.name}) = lower(${str(a, "name")})`);
      if (!co) throw new Error("Company not found.");
      const [people, apps, fmt] = await Promise.all([
        data.listContacts({ companyId: co.id }),
        db.select().from(applications).where(eq(applications.companyId, co.id)),
        data.companyEmailFormat(co.id),
      ]);
      return { company: co, email_format: fmt, contacts: people.map(brief), applications: apps };
    },
  },
  {
    name: "add_company", description: "Save a new company. Use the short known-as name (\"RBC\", \"Blair Franklin\") and put the full name in notes.",
    inputSchema: obj({ name: S("Short known-as name"), ...COMPANY_FIELDS }, ["name"]),
    writes: true,
    run: async (a) => {
      const fields = companyFieldsFrom(a);
      const [dup] = await db.select({ id: companies.id, name: companies.name }).from(companies).where(sql`lower(${companies.name}) = lower(${str(a, "name")})`);
      if (dup) throw new Error(`${dup.name} is already saved (id ${dup.id}).`);
      const id = await data.getOrCreateCompany(str(a, "name"));
      if (!id) throw new Error("Enter a company name.");
      if (Object.keys(fields).length) await db.update(companies).set(fields).where(eq(companies.id, id));
      return companyRow(id);
    },
  },
  {
    name: "update_company", description: "Change a company's fields. Only the fields you pass change.",
    inputSchema: obj({ id: I("Company id"), name: S("New name"), ...COMPANY_FIELDS }, ["id"]),
    writes: true,
    run: async (a) => {
      const set = companyFieldsFrom(a);
      if (has(a, "name")) set.name = data.cleanName(str(a, "name"));
      if (!Object.keys(set).length) throw new Error("Pass at least one field to change.");
      const [co] = await db.update(companies).set(set).where(eq(companies.id, int(a, "id"))).returning();
      if (!co) throw new Error("Company not found.");
      return co;
    },
  },
  {
    name: "delete_companies", description: "Permanently delete companies and their applications. Their contacts stay, without a company. Confirm with the user first.",
    inputSchema: obj({ ids: IDS("Company ids") }, ["ids"]),
    writes: true,
    run: async (a) => ({ deleted: await data.deleteCompanies(ints(a, "ids")) }),
  },
  {
    name: "refresh_company_news", description: "AI web search for a company's recent news; saves it on the company (drafts use it).",
    inputSchema: obj({ id: I("Company id") }, ["id"]),
    writes: true,
    run: async (a) => {
      const co = await companyRow(int(a, "id"));
      if (!co) throw new Error("Company not found.");
      const news = await ai.researchCompany(co.name);
      await db.update(companies).set({ news, newsUpdatedAt: new Date() }).where(eq(companies.id, co.id));
      return { news };
    },
  },
  {
    name: "find_email_format", description: "AI web search for a company's email format. Saves it when the company has none. To fill contacts' emails from it, use start_batch with kind \"email\".",
    inputSchema: obj({ id: I("Company id") }, ["id"]),
    writes: true,
    run: async (a) => {
      const co = await companyRow(int(a, "id"));
      if (!co) throw new Error("Company not found.");
      const format = await ai.emailFormat(co.name, co.domain);
      if (!validEmailFormat(format)) return { found: false };
      const saved = !co.emailFormat;
      if (saved) await db.update(companies).set({ emailFormat: format }).where(eq(companies.id, co.id));
      return { found: true, format, saved, existing: co.emailFormat || undefined };
    },
  },

  // --- drafts and messages ---
  {
    name: "list_drafts", description: "Messages by view: unsent (drafts to review), later (parked drafts), or sent. Optional filters on the contact combine with AND.",
    inputSchema: obj({
      view: S("Default unsent", { enum: ["unsent", "later", "sent"] }), company_id: I("Company id"),
      type: S("A contact type, or \"none\" for contacts without one"), scale: S("A company scale, or \"none\""), priority: I("Company priority: 1 (top) to 3"),
      connected: S("One how_connected value, e.g. \"Korean\""), school: S("Exact school, case-insensitive"),
      limit: I("Max rows, default 100"),
    }),
    run: async (a) => {
      const view = (["later", "sent"].includes(str(a, "view")) ? str(a, "view") : "unsent") as data.DraftView;
      const rows = await data.listDrafts(view, {
        companyId: optInt(a, "company_id") ?? undefined, type: str(a, "type"), scale: str(a, "scale"), priority: optInt(a, "priority") ?? undefined,
        connected: str(a, "connected"), school: str(a, "school"),
      });
      return rows.slice(0, optInt(a, "limit") ?? 100).map((r) => ({ ...r.m, contact: r.name, company: r.company, to: r.email, linkedin_url: r.linkedinUrl }));
    },
  },
  {
    name: "draft_message", description: "AI-draft a message for a contact from a template and save it as an unsent draft (the user reviews and sends it). Leave template_id out to auto-pick like the app. Email when the contact has an email, else a short LinkedIn message. Fails if they already have an unsent draft of the same kind (a new first email can sit beside an unsent follow-up: it starts a new thread).",
    inputSchema: obj({
      contact_id: I("Contact id"), template_id: I("Template id; omit to auto-pick"),
      instruction: S("Optional one-off instruction, e.g. \"mention we met at the CFA event\""),
      save: B("Save as a draft (default true). false only returns the text."),
    }, ["contact_id"]),
    writes: true,
    run: async (a) => {
      const id = int(a, "contact_id");
      const save = a.save !== false;
      const d = await jobs.draftFor(id, optInt(a, "template_id"), str(a, "instruction"));
      if (save) {
        // ponytail: checked after drafting because auto-pick decides the kind; costs one wasted AI call when it trips
        const [open] = await db.select({ id: messages.id }).from(messages)
          .where(and(eq(messages.contactId, id), sql`${messages.sentAt} is null`, eq(messages.kind, d.kind)));
        if (open) throw new Error(`Contact already has an unsent ${d.kind === "initial" ? "first email" : "follow-up"} draft (message ${open.id}). Revise or delete it instead.`);
      }
      const message_id = save ? await data.recordDraft(id, d.kind, d.subject, d.body, d.channel) : undefined;
      return { message_id, ...d, unfilled: unfilled(`${d.subject}\n${d.body}`) };
    },
  },
  {
    name: "save_draft", description: "Save a message I wrote as an unsent draft for a contact.",
    inputSchema: obj({
      contact_id: I("Contact id"), kind: S("initial = first message, followup = anything after", { enum: ["initial", "followup"] }),
      subject: S("Subject; empty for LinkedIn"), body: S("Body"), channel: S("Default: email if they have one", { enum: ["email", "linkedin"] }),
    }, ["contact_id", "body"]),
    writes: true,
    run: async (a) => {
      const c = await contactOrThrow(int(a, "contact_id"));
      const channel = str(a, "channel") === "linkedin" || str(a, "channel") === "email" ? str(a, "channel") as data.Channel : data.defaultChannel(c);
      return { message_id: await data.recordDraft(c.id, str(a, "kind") === "followup" ? "followup" : "initial", str(a, "subject"), String(a.body ?? ""), channel) };
    },
  },
  {
    name: "update_draft", description: "Replace an unsent draft's subject and/or body. Sent messages can't be edited.",
    inputSchema: obj({ message_id: I("Message id"), subject: S("New subject"), body: S("New body") }, ["message_id"]),
    writes: true,
    run: async (a) => {
      const m = await messageOrThrow(int(a, "message_id"));
      if (m.sentAt) throw new Error("That message was already sent.");
      await data.updateDraft(m.id, has(a, "subject") ? str(a, "subject") : m.subject, has(a, "body") ? String(a.body) : m.body);
      return messageOrThrow(m.id);
    },
  },
  {
    name: "revise_draft", description: "Ask the AI to revise an unsent draft (\"shorter\", \"mention his move from Goldman\"), with the contact's notes and history as context. Saves the new text and returns the AI's note.",
    inputSchema: obj({ message_id: I("Message id"), request: S("What to change") }, ["message_id", "request"]),
    writes: true,
    run: async (a) => {
      const m = await messageOrThrow(int(a, "message_id"));
      if (m.sentAt) throw new Error("That message was already sent.");
      const c = await contactOrThrow(m.contactId);
      const prior = (await db.select().from(messages).where(eq(messages.contactId, c.id)).orderBy(asc(messages.id))).filter((p) => p.id !== m.id);
      const prompt = ai.editPrompt({ kind: m.kind, subject: m.subject, body: m.body, channel: m.channel }, [], str(a, "request"),
        await data.getProfile(), c, await companyRow(c.companyId), prior);
      let text = "";
      for await (const e of ai.streamEdit(prompt)) if (e.type === "text") text += e.text;
      const r = parseEdit(text);
      if (r.subject !== undefined && r.body !== undefined) await data.updateDraft(m.id, r.subject.trim(), r.body.trim());
      return { note: r.reply, changed: r.body !== undefined, message: await messageOrThrow(m.id) };
    },
  },
  {
    name: "convert_draft_to_linkedin", description: "Rewrite an unsent email draft as a short LinkedIn message (fits a connection note) and switch its channel.",
    inputSchema: obj({ message_id: I("Message id") }, ["message_id"]),
    writes: true,
    run: async (a) => {
      const m = await messageOrThrow(int(a, "message_id"));
      if (m.sentAt) throw new Error("That message was already sent.");
      const body = await ai.toLinkedin(m, await data.getProfile(), await contactOrThrow(m.contactId));
      await data.updateDraft(m.id, "", body, "linkedin");
      return { body };
    },
  },
  {
    name: "switch_draft_to_email", description: "Redraft an unsent LinkedIn draft as a full email, once the contact has an email address (auto-picked template).",
    inputSchema: obj({ message_id: I("Message id") }, ["message_id"]),
    writes: true,
    run: async (a) => {
      const d = await jobs.redraftAsEmail(int(a, "message_id"));
      return { ...d, unfilled: unfilled(`${d.subject}\n${d.body}`) };
    },
  },
  {
    name: "delete_draft", description: "Delete an unsent draft. The contact's status steps back if it was their only draft.",
    inputSchema: obj({ message_id: I("Message id") }, ["message_id"]),
    writes: true,
    run: async (a) => { await data.deleteDraft(int(a, "message_id")); return { ok: true }; },
  },
  {
    name: "delete_message", description: "Permanently delete a sent message from history (or an unsent draft). The contact's status, follow-up date and follow-up count are rebuilt from the messages left. Confirm with the user first.",
    inputSchema: obj({ message_id: I("Message id") }, ["message_id"]),
    writes: true,
    run: async (a) => { await data.deleteMessage(int(a, "message_id")); return { ok: true }; },
  },
  {
    name: "set_draft_later", description: "Park an unsent draft in Drafts › Later (off the Today page), or bring it back.",
    inputSchema: obj({ message_id: I("Message id"), later: B("true = park, false = back to unsent") }, ["message_id", "later"]),
    writes: true,
    run: async (a) => { await data.setLater(int(a, "message_id"), a.later === true); return { ok: true }; },
  },
  {
    name: "mark_sent", description: "Record that the user sent this draft (this server never sends). Sets the contact to sent and schedules the follow-up from the day it went out. Only call when the user says it went out. For a message sent before it was recorded here: save_draft with its text, then mark_sent with sent_on.",
    inputSchema: obj({
      message_id: I("Message id"), channel: S("Where it was sent, if different from the draft", { enum: ["email", "linkedin"] }),
      sent_on: S("Day it went out, YYYY-MM-DD, when not today"),
    }, ["message_id"]),
    writes: true,
    run: async (a) => {
      const ch = str(a, "channel");
      await data.markSent(int(a, "message_id"), has(a, "sent_on") ? sentOn(str(a, "sent_on")) : new Date(), ch === "email" || ch === "linkedin" ? ch : undefined);
      return messageOrThrow(int(a, "message_id"));
    },
  },
  {
    name: "mark_unsent", description: "Undo mark_sent (the message never actually went out). Replied messages stay sent.",
    inputSchema: obj({ message_id: I("Message id") }, ["message_id"]),
    writes: true,
    run: async (a) => { await data.markUnsent(int(a, "message_id")); return messageOrThrow(int(a, "message_id")); },
  },
  {
    name: "mark_replied", description: "Record that the contact replied to this message. Sets them to replied and stops follow-up reminders.",
    inputSchema: obj({ message_id: I("Message id") }, ["message_id"]),
    writes: true,
    run: async (a) => { await data.markReplied(int(a, "message_id")); return messageOrThrow(int(a, "message_id")); },
  },

  // --- templates ---
  {
    name: "list_templates", description: "All templates in list order (position 1 first) with full text and what auto-pick uses each for. {placeholders} are filled from data; [[name: instruction]] slots are written by the AI.",
    inputSchema: obj({}),
    run: async () => db.select().from(emailTemplates).orderBy(...data.TEMPLATE_ORDER),
  },
  {
    name: "save_template", description: "Create a template (added at the end of the list), or replace one when id is given. \"use\" is what auto-pick uses it for; the first template in list order with a use wins. Pass position to move it in the list.",
    inputSchema: obj({
      id: I("Template id to replace; omit to create"), name: S("Name, e.g. \"Internship ask: direct\" (no number: the list numbers itself)"),
      kind: S("initial or followup", { enum: ["initial", "followup"] }), subject: S("Subject"), body: S("Body"),
      use: S("Auto-pick use; \"\" = hand-picked only. On replace, omit to keep", { enum: ["", ...Object.keys(TEMPLATE_USES)] }),
      position: I("Place in the list, 1 = first; the others shift"),
    }, ["name", "kind", "subject", "body"]),
    writes: true,
    run: async (a) => {
      const t = await data.saveTemplate(optInt(a, "id"), {
        name: str(a, "name"), kind: str(a, "kind") === "followup" ? "followup" : "initial", subject: str(a, "subject"), body: String(a.body ?? ""),
        ...(has(a, "use") ? { use: str(a, "use") } : {}),
      });
      if (!t) throw new Error("Template not found.");
      if (has(a, "position")) await data.placeTemplate(t.id, int(a, "position"));
      return (await db.select().from(emailTemplates).where(eq(emailTemplates.id, t.id)))[0];
    },
  },
  {
    name: "delete_template", description: "Permanently delete a template. Drafts already written keep their text. Confirm with the user first.",
    inputSchema: obj({ id: I("Template id") }, ["id"]),
    writes: true,
    run: async (a) => ({ deleted: (await db.delete(emailTemplates).where(eq(emailTemplates.id, int(a, "id"))).returning({ id: emailTemplates.id })).length }),
  },

  // --- profile ---
  {
    name: "get_profile", description: "The user's profile: name, program, resume, story, target roles, voice samples, follow-up days, and pitches.",
    inputSchema: obj({}),
    run: () => data.getProfile(),
  },
  {
    name: "update_profile", description: "Change profile fields. Only the fields you pass change. Pitches are pasted into templates word for word, so write them in the user's voice only when they ask.",
    inputSchema: obj({
      name: S("My name"), program: S("My program"), resume_text: S("Resume as text"), story: S("My story"), target_roles: S("Comma separated"),
      voice_samples: S("Emails I wrote, for tone"), followup_days: I("Days after sending before a follow-up is due"),
      pitch_generic: S("Pitch for anyone else"), pitch_infra: S("Infra sector pitch"), pitch_tech: S("Tech sector pitch"),
      pitch_banking: S("Banking role pitch"), pitch_investing: S("Investing role pitch"), pitch_markets: S("Markets role pitch"),
    }),
    writes: true,
    run: async (a) => {
      const keys = {
        name: "name", program: "program", resume_text: "resumeText", story: "story", target_roles: "targetRoles", voice_samples: "voiceSamples",
        pitch_generic: "pitchGeneric", pitch_infra: "pitchInfra", pitch_tech: "pitchTech", pitch_banking: "pitchBanking",
        pitch_investing: "pitchInvesting", pitch_markets: "pitchMarkets",
      } as const;
      const set: Partial<typeof profile.$inferInsert> = {};
      for (const [arg, key] of Object.entries(keys)) if (has(a, arg)) set[key] = String(a[arg]);
      if (has(a, "followup_days")) set.followupDays = Math.max(1, int(a, "followup_days"));
      if (!Object.keys(set).length) throw new Error("Pass at least one field to change.");
      await db.update(profile).set(set).where(eq(profile.id, 1));
      return data.getProfile();
    },
  },

  // --- applications ---
  {
    name: "list_applications", description: "Job applications with company, status and referrer.",
    inputSchema: obj({ status: S("Filter by status", { enum: data.APP_STATUSES }) }),
    run: async (a) => {
      const rows = await db.select({ a: applications, company: companies.name, referrer: contacts.name }).from(applications)
        .innerJoin(companies, eq(companies.id, applications.companyId)).leftJoin(contacts, eq(contacts.id, applications.referrerContactId))
        .where(has(a, "status") ? eq(applications.status, str(a, "status") as data.AppStatus) : undefined).orderBy(desc(applications.updatedAt));
      return rows.map((r) => ({ ...r.a, company: r.company, referrer: r.referrer }));
    },
  },
  {
    name: "add_application", description: "Track a job application. The company is created if new.",
    inputSchema: obj({ company: S("Company"), role: S("Role, e.g. \"Summer 2027 Analyst\""), url: S("Posting URL"), referrer_contact_id: I("Contact who referred me") }, ["company", "role"]),
    writes: true,
    run: async (a) => { await data.addApplication(str(a, "company"), str(a, "role"), str(a, "url"), optInt(a, "referrer_contact_id")); return { ok: true }; },
  },
  {
    name: "update_application", description: "Change an application's status (and referrer). Moving to \"applied\" sets the applied date.",
    inputSchema: obj({ id: I("Application id"), status: S("New status", { enum: data.APP_STATUSES }), referrer_contact_id: I("Contact who referred me; omit to keep") }, ["id", "status"]),
    writes: true,
    run: async (a) => {
      const [app] = await db.select().from(applications).where(eq(applications.id, int(a, "id")));
      if (!app) throw new Error("Application not found.");
      await data.updateApplication(app.id, str(a, "status"), has(a, "referrer_contact_id") ? optInt(a, "referrer_contact_id") : app.referrerContactId);
      return (await db.select().from(applications).where(eq(applications.id, app.id)))[0];
    },
  },

  // --- batch jobs ---
  {
    name: "start_batch", description: "Queue an AI task for many contacts: draft (a message each; template_id omitted = auto-pick per person), email (guess missing emails from company formats), or enrich (fill blank type, scale, team, school). Then call run_batch until pending is 0.",
    inputSchema: obj({
      kind: S("Task", { enum: ["draft", "email", "enrich"] }), contact_ids: IDS("Contacts to process"),
      template_id: I("draft only: template id; omit to auto-pick"), instruction: S("draft only: one-off instruction for every draft"),
    }, ["kind", "contact_ids"]),
    writes: true,
    run: async (a) => {
      const kind = str(a, "kind");
      if (kind !== "draft" && kind !== "email" && kind !== "enrich") throw new Error("kind must be draft, email or enrich.");
      return { job_id: await jobs.createJob(kind, str(a, "instruction"), kind === "draft" ? optInt(a, "template_id") : null, ints(a, "contact_ids")) };
    },
  },
  {
    name: "run_batch", description: "Process pending items of a batch job, a few at a time, for up to ~40 seconds. Call again until pending is 0.",
    inputSchema: obj({ job_id: I("Job id") }, ["job_id"]),
    writes: true,
    run: async (a) => {
      const id = int(a, "job_id"), until = Date.now() + 40_000;
      // ponytail: 3 at a time, like the browser runner; a draft takes ~10-20s so this stays under the function limit.
      let queue = await jobs.pendingItems(id);
      while (queue.length && Date.now() < until) {
        await Promise.all(queue.slice(0, 3).map((item) => jobs.runItem(item)));
        queue = await jobs.pendingItems(id);
      }
      const job = await jobs.getJob(id);
      if (!job) throw new Error("Job not found.");
      return { status: job.status, pending: queue.length, items: job.items.map((i) => ({ contact_id: i.contactId, name: i.name, status: i.status, error: i.error, message_id: i.messageId })) };
    },
  },
  {
    name: "list_batches", description: "Recent batch jobs with progress.",
    inputSchema: obj({}),
    run: () => jobs.listJobs(),
  },
  {
    name: "cancel_batch", description: "Stop a running batch job; finished items stay.",
    inputSchema: obj({ job_id: I("Job id") }, ["job_id"]),
    writes: true,
    run: async (a) => { await jobs.cancelJob(int(a, "job_id")); return { ok: true }; },
  },
  {
    name: "retry_batch", description: "Re-queue a batch job's failed items. Then call run_batch.",
    inputSchema: obj({ job_id: I("Job id") }, ["job_id"]),
    writes: true,
    run: async (a) => { await jobs.retryFailed(int(a, "job_id")); return { ok: true }; },
  },
];

const PROTOCOL = "2025-06-18";
type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Args };

/** Handle one JSON-RPC message. Returns null for notifications. `onWrite` runs after a tool that changes data. */
export async function handleRpc(msg: Rpc, onWrite: () => void = () => {}): Promise<object | null> {
  const id = msg.id ?? null;
  const ok = (result: object) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
  if (msg.id === undefined) return null; // notification, e.g. notifications/initialized
  switch (msg.method) {
    case "initialize":
      return ok({
        protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : PROTOCOL,
        capabilities: { tools: {} }, serverInfo: { name: "networth", version: "1.0.0" }, instructions: INSTRUCTIONS,
      });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) return fail(-32602, `Unknown tool: ${String(msg.params?.name)}`);
      try {
        const result = await tool.run((msg.params?.arguments ?? {}) as Args);
        if (tool.writes) onWrite();
        return ok({ content: [{ type: "text", text: JSON.stringify(result ?? { ok: true }, null, 1) }] });
      } catch (e) {
        return ok({ content: [{ type: "text", text: (e as Error).message }], isError: true });
      }
    }
    default:
      return fail(-32601, `Method not found: ${String(msg.method)}`);
  }
}
