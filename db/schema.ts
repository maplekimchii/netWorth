// Postgres port of the Flask app's SQLite schema (db.py), plus the v2 tables.
import { sql } from "drizzle-orm";
import {
  boolean, check, date, integer, jsonb, pgEnum, pgTable, serial, text, timestamp, uniqueIndex,
} from "drizzle-orm/pg-core";

export const contactStatus = pgEnum("contact_status",
  ["to_contact", "drafted", "sent", "replied", "call", "done", "dead"]);
export const contactSource = pgEnum("contact_source", ["linkedin_csv", "ai_search", "paste", "import"]);
export const appStatus = pgEnum("app_status", ["planned", "applied", "interview", "offer", "rejected"]);
export const messageKind = pgEnum("message_kind", ["initial", "followup"]);
export const messageChannel = pgEnum("message_channel", ["email", "linkedin"]);
export const jobKind = pgEnum("job_kind", ["draft", "enrich", "email"]);
export const jobStatus = pgEnum("job_status", ["running", "done", "cancelled"]);
export const jobItemStatus = pgEnum("job_item_status", ["pending", "done", "failed"]);

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const profile = pgTable("profile", {
  id: integer("id").primaryKey().default(1),
  name: text("name").notNull().default(""),
  program: text("program").notNull().default(""),
  resumeText: text("resume_text").notNull().default(""),
  story: text("story").notNull().default(""),
  targetRoles: text("target_roles").notNull().default(""),
  voiceSamples: text("voice_samples").notNull().default(""),
  followupDays: integer("followup_days").notNull().default(5),
  // {pitch} in templates: the user's own "why this field" paragraph for the contact's track (lib/format.ts trackOf).
  pitchGeneric: text("pitch_generic").notNull().default(""),
  pitchInfra: text("pitch_infra").notNull().default(""),
  pitchTech: text("pitch_tech").notNull().default(""),
  // Used when the contact's sector has no pitch: by role family from their type or company scale (lib/format.ts roleOf).
  pitchBanking: text("pitch_banking").notNull().default(""),
  pitchInvesting: text("pitch_investing").notNull().default(""),
  pitchMarkets: text("pitch_markets").notNull().default(""),
}, (t) => [check("profile_single_row", sql`${t.id} = 1`)]);

export const companies = pgTable("companies", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  domain: text("domain").notNull().default(""),
  scale: text("scale").notNull().default(""), // firm tier, e.g. "Bulge Bracket"; options in lib/format.ts SCALES
  priority: integer("priority").notNull().default(2),
  // "{first}.{last}@rbc.com"; blank means detect it from contacts' emails (lib/format.ts detectEmailFormat).
  emailFormat: text("email_format").notNull().default(""),
  notes: text("notes").notNull().default(""),
  news: text("news").notNull().default(""),
  newsUpdatedAt: timestamp("news_updated_at", { withTimezone: true }),
}, (t) => [uniqueIndex("companies_name_ci").on(sql`lower(${t.name})`)]);

export const contacts = pgTable("contacts", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  companyId: integer("company_id").references(() => companies.id),
  title: text("title").notNull().default(""),
  email: text("email").notNull().default(""),
  linkedinUrl: text("linkedin_url").notNull().default(""),
  source: contactSource("source").notNull(),
  howConnected: text("how_connected").notNull().default(""),
  status: contactStatus("status").notNull().default("to_contact"),
  notes: text("notes").notNull().default(""),
  nextFollowupDate: date("next_followup_date"),
  followupCount: integer("followup_count").notNull().default(0),
  // Network graph fields; `attributes` holds user-defined ones like {"city": "Toronto"}.
  type: text("type").notNull().default(""), // the person's line of work, e.g. "Investment Banking"; options in lib/format.ts TYPES
  team: text("team").notNull().default(""),
  track: text("track").notNull().default(""), // which pitch they get: TRACKS in lib/format.ts, "" = guess from team/title
  school: text("school").notNull().default(""),
  program: text("program").notNull().default(""),
  gradYear: integer("grad_year"),
  gender: text("gender").notNull().default(""), // "", "woman", "man", or "nonbinary"; picks Mr./Ms. in greetings
  location: text("location").notNull().default(""),
  attributes: jsonb("attributes").$type<Record<string, string>>().notNull().default({}),
  createdAt: createdAt(),
}, (t) => [
  // One person per company (no company counts as one), the same rule as lib/data.ts isDup.
  uniqueIndex("contacts_name_company_ci").on(sql`lower(${t.name})`, sql`coalesce(${t.companyId}, 0)`),
  // A LinkedIn profile or email belongs to one contact, whatever company they're saved under.
  uniqueIndex("contacts_linkedin_ci").on(sql`lower(substring(${t.linkedinUrl} from '/in/([^/?#]+)'))`),
  uniqueIndex("contacts_email_ci").on(sql`lower(${t.email})`).where(sql`${t.email} <> ''`),
]);

export const emailTemplates = pgTable("email_templates", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  kind: messageKind("kind").notNull(),
  subject: text("subject").notNull(),
  body: text("body").notNull(),
  /** Place in the list, 1 first; shown as the template's number. */
  position: integer("position").notNull().default(0),
  /** What auto-pick uses it for: a key of TEMPLATE_USES (lib/format.ts), or "" for hand-picked only. */
  use: text("use").notNull().default(""),
});

export const messages = pgTable("messages", {
  id: serial("id").primaryKey(),
  contactId: integer("contact_id").notNull().references(() => contacts.id, { onDelete: "cascade" }),
  kind: messageKind("kind").notNull(),
  subject: text("subject").notNull().default(""),
  body: text("body").notNull().default(""),
  createdAt: createdAt(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  channel: messageChannel("channel").notNull().default("email"), // where it was sent; set by markSent
  repliedAt: timestamp("replied_at", { withTimezone: true }),
  later: boolean("later").notNull().default(false), // unsent draft parked in Drafts › Later, off the Today page
});

export const applications = pgTable("applications", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companies.id),
  role: text("role").notNull(),
  url: text("url").notNull().default(""),
  status: appStatus("status").notNull().default("planned"),
  appliedDate: date("applied_date"),
  referrerContactId: integer("referrer_contact_id").references(() => contacts.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const columnMappings = pgTable("column_mappings", {
  signature: text("signature").primaryKey(),
  mapping: jsonb("mapping").$type<Record<string, string>>().notNull(),
});

export const jobs = pgTable("jobs", {
  id: serial("id").primaryKey(),
  kind: jobKind("kind").notNull().default("draft"),
  instruction: text("instruction").notNull().default(""),
  templateId: integer("template_id").references(() => emailTemplates.id, { onDelete: "set null" }),
  status: jobStatus("status").notNull().default("running"),
  createdAt: createdAt(),
});

export const jobItems = pgTable("job_items", {
  id: serial("id").primaryKey(),
  jobId: integer("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
  contactId: integer("contact_id").notNull().references(() => contacts.id, { onDelete: "cascade" }),
  status: jobItemStatus("status").notNull().default("pending"),
  error: text("error"),
  messageId: integer("message_id").references(() => messages.id, { onDelete: "set null" }),
});

export const graphViews = pgTable("graph_views", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  levels: jsonb("levels").$type<string[]>().notNull(),
});

// --- connections: OAuth 2.1 for MCP clients (Claude, Claude Code, ...), plus API keys for the Outlook add-in and scripts ---

export const tokenKind = pgEnum("token_kind", ["code", "access", "refresh", "key"]);

/** An app that can ask to connect: registered on the fly (RFC 7591), or an https URL to its metadata document. */
export const oauthClients = pgTable("oauth_clients", {
  id: text("id").primaryKey(),
  name: text("name").notNull().default(""),
  uri: text("uri").notNull().default(""),
  redirectUris: jsonb("redirect_uris").$type<string[]>().notNull(),
  secretHash: text("secret_hash"),
  createdAt: createdAt(),
});

/** One app the user approved. Disconnecting it deletes its tokens. */
export const connections = pgTable("connections", {
  id: serial("id").primaryKey(),
  clientId: text("client_id").notNull().references(() => oauthClients.id, { onDelete: "cascade" }),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("connections_client_uq").on(t.clientId)]);

/** Every secret, stored as its SHA-256: auth codes, access and refresh tokens (of a connection), and API keys (no connection). */
export const tokens = pgTable("tokens", {
  id: serial("id").primaryKey(),
  hash: text("hash").notNull().unique(),
  kind: tokenKind("kind").notNull(),
  connectionId: integer("connection_id").references(() => connections.id, { onDelete: "cascade" }),
  name: text("name").notNull().default(""),
  hint: text("hint").notNull().default(""),
  data: jsonb("data").$type<{ redirectUri?: string; challenge?: string; resource?: string }>(),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  createdAt: createdAt(),
});
