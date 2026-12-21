// Port of the v1 pytest suite. Postgres runs in memory (PGlite) with the real migrations; OpenAI is faked.
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/db";
import * as schema from "@/db/schema";
import * as data from "@/lib/data";
import * as ai from "@/lib/ai";
import * as importers from "@/lib/importers";
import * as jobs from "@/lib/jobs";
import { buildTree, parseLevels, type GraphContact } from "@/lib/graph";
import { runAgent, type AgentEvent, type AgentRequest } from "@/lib/agent";
import { handleRpc } from "@/lib/mcp";
import * as addin from "@/app/api/addin/route";
import * as mcpRoute from "@/app/api/mcp/route";
import * as tokenRoute from "@/app/api/oauth/token/route";
import * as oauth from "@/lib/oauth";
import { createHash } from "node:crypto";
import { applyEmailFormat, composeUrl, outlookHtml, detectEmailFormat, niceDate, safeUrl, today, validEmailFormat } from "@/lib/format";
import { AIError, applySlots, dataValues, extractSlots, fillData, parseEdit, parseJson, pickTemplate, threads, unfilled, type Profile } from "@/lib/templating";

vi.mock("@/db", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const { migrate } = await import("drizzle-orm/pglite/migrator");
  const schema = await import("@/db/schema");
  const db = drizzle(new PGlite(), { schema });
  await migrate(db, { migrationsFolder: "db/migrations" });
  return { db };
});

const openaiCalls: Record<string, unknown>[] = [];
let openaiReply = '{"ok": true}';
let openaiStream: Record<string, unknown>[] = [];
const openaiStreams: Record<string, unknown>[][] = [];
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("openai", () => {
  class APIError extends Error {}
  class OpenAI {
    static APIError = APIError;
    responses = { create: async (args: Record<string, unknown>) => {
      openaiCalls.push(args);
      const events = openaiStreams.shift() ?? openaiStream; // the agent makes several streamed calls per turn
      return args.stream ? (async function* () { yield* events; })() : { output_text: openaiReply };
    } };
  }
  return { default: OpenAI };
});

const run = (q: ReturnType<typeof sql>) => db.execute(q);

beforeEach(async () => {
  await run(sql`truncate contacts, companies, messages, applications, column_mappings, jobs, job_items restart identity cascade`);
  await run(sql`update profile set followup_days = 5, name = '', program = '', target_roles = '', voice_samples = ''`);
  openaiCalls.length = 0;
  openaiStreams.length = 0;
});

async function sentContact(sent = "2026-10-01T09:00:00Z") {
  const cid = (await data.addContact("Jane Doe", "paste", "Stripe"))!;
  const mid = await data.recordDraft(cid, "initial", "Hi", "Body");
  await data.markSent(mid, new Date(sent));
  return { cid, mid };
}

describe("data rules", () => {
  it("defaults drafts to LinkedIn without an email, and keeps the draft's channel when marked sent", async () => {
    expect([data.defaultChannel({ email: "" }), data.defaultChannel({ email: "a@b.co" })]).toEqual(["linkedin", "email"]);
    const cid = (await data.addContact("Jane Doe", "paste", "Stripe"))!;
    const mid = await data.recordDraft(cid, "initial", "", "Hi Jane", "linkedin");
    await data.markSent(mid);
    const { rows } = await run(sql`select channel from messages where id = ${mid}`) as unknown as { rows: { channel: string }[] };
    expect(rows[0].channel).toBe("linkedin");
  });

  it("records a LinkedIn send and still schedules the follow-up", async () => {
    const cid = (await data.addContact("Jane Doe", "paste", "Stripe"))!;
    const mid = await data.recordDraft(cid, "initial", "", "Hi Jane");
    await data.markSent(mid, new Date("2026-10-01T09:00:00Z"), "linkedin");
    const { rows } = await run(sql`select channel from messages where id = ${mid}`) as unknown as { rows: { channel: string }[] };
    expect(rows[0].channel).toBe("linkedin");
    expect((await data.getContact(cid))!.status).toBe("sent");
    expect((await data.getContact(cid))!.nextFollowupDate).toBe("2026-10-06");
  });

  it("skips a duplicate: same name and company, ignoring case and spacing", async () => {
    expect(await data.addContact("Jane Doe", "paste", "Stripe")).toBeTruthy();
    expect(await data.addContact("  jane   doe ", "paste", "stripe")).toBeNull();
    expect(await data.addContact("Jane Doe", "paste", "Figma")).toBeTruthy();
    expect(await data.addContact("Jane Doe", "paste")).toBeTruthy();
    expect(await data.addContact("jane doe", "paste")).toBeNull();
  });

  it("skips the same LinkedIn profile or email at another company, and the database enforces every rule", async () => {
    const jane = (await data.addContact("Jane Doe", "paste", "RBC", { linkedinUrl: "https://www.linkedin.com/in/jane-doe/", email: "jane@rbc.com" }))!;
    expect(await data.addContact("Jane Doe", "paste", "TD", { linkedinUrl: "https://ca.linkedin.com/in/Jane-Doe?trk=x" })).toBeNull();
    expect(await data.addContact("J. Doe", "paste", "TD", { email: "JANE@rbc.com" })).toBeNull();
    expect(await data.contactExists("Someone", "", "linkedin.com/in/jane-doe")).toBe(true);
    // Editing into a duplicate is refused with a readable error.
    const bo = (await data.addContact("Bo Wu", "paste", "RBC"))!;
    await expect(data.updateContact(bo, "jane doe", "rbc", {})).rejects.toThrow("Another contact already has");
    // Writes that skip the app check (a race) still can't create a duplicate.
    const [{ id: rbc }] = await db.select({ id: schema.companies.id }).from(schema.companies).where(sql`name = 'RBC'`);
    await expect(db.insert(schema.contacts).values({ name: "JANE DOE", source: "paste", companyId: rbc })).rejects.toThrow();
    await expect(db.insert(schema.contacts).values({ name: "X", source: "paste", email: "jane@RBC.com" })).rejects.toThrow();
    expect(jane).toBeTruthy();
  });

  it("requires a name", async () => {
    await expect(data.addContact("   ", "paste")).rejects.toThrow("needs a name");
  });

  it("draft then sent sets the follow-up date", async () => {
    const cid = (await data.addContact("Jane Doe", "paste", "Stripe"))!;
    const mid = await data.recordDraft(cid, "initial", "Hi", "Body");
    expect((await data.getContact(cid))!.status).toBe("drafted");
    await data.markSent(mid, new Date("2026-10-01T09:00:00Z"));
    const c = (await data.getContact(cid))!;
    expect([c.status, c.nextFollowupDate, c.followupCount]).toEqual(["sent", "2026-10-06", 0]);
    expect((await data.listDrafts("sent")).map((d) => d.m.id)).toEqual([mid]);
    await data.markUnsent(mid);
    const u = (await data.getContact(cid))!;
    expect([u.status, u.nextFollowupDate]).toEqual(["drafted", null]);
    expect((await data.listDrafts()).map((d) => d.m.id)).toEqual([mid]);
  });

  it("deleting a sent message rebuilds the contact's status and follow-up from what's left", async () => {
    const cid = (await data.addContact("Jane Doe", "paste", "Stripe"))!;
    const first = await data.recordDraft(cid, "initial", "Hi", "Body");
    await data.markSent(first, new Date("2026-10-01T09:00:00Z"));
    const nudge = await data.recordDraft(cid, "followup", "Re: Hi", "Nudge");
    await data.markSent(nudge, new Date("2026-10-08T09:00:00Z"));
    const state = async () => { const c = (await data.getContact(cid))!; return [c.status, c.nextFollowupDate, c.followupCount]; };
    expect(await state()).toEqual(["sent", "2026-10-13", 1]);
    await data.deleteMessage(nudge);
    expect(await state()).toEqual(["sent", "2026-10-06", 0]);
    await data.deleteMessage(first);
    expect(await state()).toEqual(["to_contact", null, 0]);
    expect(await data.listDrafts("sent")).toHaveLength(0);
  });

  it("a new first email starts a new thread: the follow-up count starts over, and undoing it restores the old count", async () => {
    const cid = (await data.addContact("Jane Doe", "paste", "Stripe"))!;
    const count = async () => (await data.getContact(cid))!.followupCount;
    await data.markSent(await data.recordDraft(cid, "initial", "Hi", "Body"), new Date("2026-10-01T09:00:00Z"));
    await data.markSent(await data.recordDraft(cid, "followup", "Re: Hi", "Nudge"), new Date("2026-10-08T09:00:00Z"));
    const fresh = await data.recordDraft(cid, "initial", "New role", "Body");
    await data.recordDraft(cid, "followup", "Re: Hi", "Nudge 2"); // two open drafts, one per thread
    expect(await data.listDrafts()).toHaveLength(2);
    expect(await count()).toBe(1);
    await data.markSent(fresh, new Date("2026-10-15T09:00:00Z"));
    expect(await count()).toBe(0);
    await data.markUnsent(fresh);
    expect(await count()).toBe(1);
  });

  it("a new first email reopens a closed contact; a follow-up does not", async () => {
    const cid = (await data.addContact("Jane Doe", "paste", "Stripe"))!;
    const state = async () => { const c = (await data.getContact(cid))!; return [c.status, c.nextFollowupDate, c.followupCount]; };
    await data.markSent(await data.recordDraft(cid, "initial", "Hi", "Body"), new Date("2026-10-01T09:00:00Z"));
    await data.markSent(await data.recordDraft(cid, "followup", "Re: Hi", "Nudge"), new Date("2026-10-08T09:00:00Z"));
    await data.setStatus(cid, "dead");
    await data.markSent(await data.recordDraft(cid, "followup", "Re: Hi", "Nudge 2"), new Date("2026-10-15T09:00:00Z"));
    expect(await state()).toEqual(["dead", null, 1]);
    await data.markSent(await data.recordDraft(cid, "initial", "New role", "Body"), new Date("2026-11-02T09:00:00Z"));
    expect(await state()).toEqual(["sent", "2026-11-07", 0]);
  });

  it("filters drafts by the contact and their company", async () => {
    const jane = (await data.addContact("Jane Doe", "paste", "RBC", { howConnected: "Waterloo alum, Korean" }))!;
    const bo = (await data.addContact("Bo Wu", "paste", "Figma"))!;
    await db.update(schema.companies).set({ scale: "Big 6 (Canada)" }).where(sql`name = 'RBC'`);
    await data.recordDraft(jane, "initial", "Hi", "Body");
    await data.recordDraft(bo, "initial", "Hi", "Body");
    const names = async (f: data.ContactFilter) => (await data.listDrafts("unsent", f)).map((d) => d.name).sort();
    expect(await names({})).toEqual(["Bo Wu", "Jane Doe"]);
    expect(await names({ scale: "Big 6 (Canada)" })).toEqual(["Jane Doe"]);
    expect(await names({ connected: "korean" })).toEqual(["Jane Doe"]);
    await db.update(schema.companies).set({ priority: 1 }).where(sql`name = 'RBC'`);
    expect(await names({ priority: 1 })).toEqual(["Jane Doe"]);
    expect(await names({ companyId: (await data.getContact(bo))!.companyId! })).toEqual(["Bo Wu"]);
  });

  it("save for later moves a draft off Unsent and the Today page, and back", async () => {
    const cid = (await data.addContact("Jane Doe", "paste", "Stripe"))!;
    const mid = await data.recordDraft(cid, "initial", "Hi", "Body");
    await db.update(schema.messages).set({ createdAt: new Date("2026-10-01T12:00:00Z") });
    expect((await data.todayView("2026-10-10")).unsent).toHaveLength(1);
    await data.setLater(mid, true);
    expect([(await data.listDrafts()).length, (await data.listDrafts("later")).length]).toEqual([0, 1]);
    expect((await data.todayView("2026-10-10")).unsent).toHaveLength(0);
    expect((await data.getContact(cid))!.status).toBe("drafted");
    await data.setLater(mid, false);
    expect((await data.listDrafts()).map((d) => d.m.id)).toEqual([mid]);
  });

  it("uses the follow-up days setting", async () => {
    await run(sql`update profile set followup_days = 7`);
    const { cid } = await sentContact();
    expect((await data.getContact(cid))!.nextFollowupDate).toBe("2026-10-08");
  });

  it("counts sent follow-ups and keeps the contact due", async () => {
    const { cid } = await sentContact();
    for (const sent of ["2026-10-06T09:00:00Z", "2026-10-11T09:00:00Z"]) {
      await data.markSent(await data.recordDraft(cid, "followup", "Re: Hi", "Nudge"), new Date(sent));
    }
    const c = (await data.getContact(cid))!;
    expect([c.followupCount, c.nextFollowupDate]).toEqual([2, "2026-10-16"]);
    const due = (await data.todayView("2026-10-16")).due;
    expect(due.map((r) => r.id)).toEqual([cid]);
    expect(due[0].daysLate).toBe(0);
    expect(due[0].lastSent?.toISOString()).toBe("2026-10-11T09:00:00.000Z");
  });

  it("deletes companies, keeping their contacts, and clears out unused ones", async () => {
    const jane = (await data.addContact("Jane Doe", "paste", "Stripe"))!;
    await data.addContact("Ann Lee", "paste", "Figma");
    const figma = (await data.getOrCreateCompany("Figma"))!;
    const empty = (await data.getOrCreateCompany("Empty Co"))!;
    const applied = (await data.getOrCreateCompany("Applied Co"))!;
    await data.addApplication("Applied Co", "PM");
    const stripe = (await data.getContact(jane))!.companyId!;
    expect(await data.deleteCompanies([stripe])).toBe(1);
    expect((await data.getContact(jane))!.companyId).toBeNull();
    expect(await data.deleteUnusedCompanies([figma, empty])).toBe(1); // only Empty Co: Figma still has Ann
    expect(await data.deleteUnusedCompanies()).toBe(0); // Applied Co has an application
    const { rows } = await run(sql`select id from companies order by id`) as unknown as { rows: { id: number }[] };
    expect(rows.map((r) => r.id)).toEqual([figma, applied]);
  });

  it("gives a new contact the most common type at their company when none is given", async () => {
    await data.addContact("Ann Lee", "paste", "RBC", { type: "Investment Banking" });
    await data.addContact("Bo Chan", "paste", "RBC", { type: "Investment Banking" });
    await data.addContact("Cy Park", "paste", "RBC", { type: "Sales & Trading" });
    const d = (await data.addContact("Di Wu", "paste", "RBC"))!;
    const e = (await data.addContact("Ed Ko", "paste", "RBC", { type: "Equity Research" }))!;
    expect([(await data.getContact(d))!.type, (await data.getContact(e))!.type]).toEqual(["Investment Banking", "Equity Research"]);
  });

  it("snoozes and dismisses a follow-up", async () => {
    const { cid } = await sentContact();
    await data.snoozeFollowup(cid, 3, "2026-10-06");
    expect((await data.getContact(cid))!.nextFollowupDate).toBe("2026-10-09");
    expect((await data.todayView("2026-10-08")).due).toEqual([]);
    await data.snoozeFollowup(cid, null);
    const c = (await data.getContact(cid))!;
    expect([c.status, c.nextFollowupDate]).toEqual(["sent", null]);
    expect((await data.todayView("2026-10-30")).due).toEqual([]);
  });

  it("marking sent twice is a no-op", async () => {
    const { cid, mid } = await sentContact();
    await data.markSent(mid, new Date("2026-10-09T09:00:00Z"));
    expect((await data.getContact(cid))!.nextFollowupDate).toBe("2026-10-06");
  });

  it("a reply clears the follow-up", async () => {
    const { cid, mid } = await sentContact();
    await data.markReplied(mid, new Date("2026-10-02T10:00:00Z"));
    const c = (await data.getContact(cid))!;
    expect([c.status, c.nextFollowupDate]).toEqual(["replied", null]);
    expect((await data.todayView("2026-10-30")).due).toEqual([]);
  });

  it("a manual status overrides automation", async () => {
    const { cid, mid } = await sentContact();
    await data.setStatus(cid, "call");
    expect((await data.getContact(cid))!.nextFollowupDate).toBeNull();
    await data.markReplied(mid, new Date("2026-10-02T10:00:00Z"));
    expect((await data.getContact(cid))!.status).toBe("call");
  });

  it("Today lists old unsent drafts and stale applications", async () => {
    const cid = (await data.addContact("Jane Doe", "paste", "Stripe"))!;
    await data.recordDraft(cid, "initial", "Hi", "Body");
    await run(sql`update messages set created_at = '2026-10-01 12:00:00+00'`);
    await data.addApplication("Stripe", "PM Intern");
    await run(sql`update applications set updated_at = '2026-09-01 12:00:00+00'`);
    expect((await data.todayView("2026-10-02")).unsent).toEqual([]);
    const view = await data.todayView("2026-10-03");
    expect(view.unsent).toHaveLength(1);
    expect(view.staleApps.map((a) => a.role)).toEqual(["PM Intern"]);
  });

  it("an application status change sets the applied date and bumps updated_at", async () => {
    await data.addApplication("Stripe", "PM Intern");
    await run(sql`update applications set updated_at = '2026-09-01 12:00:00+00'`);
    await data.updateApplication(1, "applied", null);
    const { rows: [a] } = await run(sql`select applied_date, updated_at from applications where id = 1`) as unknown as { rows: { applied_date: string; updated_at: Date }[] };
    expect(a.applied_date).toBeTruthy();
    expect(new Date(a.updated_at) > new Date("2026-09-01T12:00:00Z")).toBe(true);
  });

  it("stats for the Today tiles", async () => {
    await sentContact("2026-10-08T09:00:00Z"); // sent this week, due 10-13
    const b = (await data.addContact("Ann Lee", "paste", "Figma"))!;
    const mb = await data.recordDraft(b, "initial", "Hi", "Body");
    await data.markSent(mb, new Date("2026-09-20T09:00:00Z"));
    await data.markReplied(mb, new Date("2026-09-21T09:00:00Z"));
    const c = (await data.addContact("Sam Wu", "paste"))!;
    await data.markSent(await data.recordDraft(c, "initial", "Hi", "Body"), new Date("2026-10-01T09:00:00Z")); // overdue
    await data.setStatus(b, "call");
    expect(await data.stats("2026-10-10")).toEqual({ due: 1, sentWeek: 1, replyRate: 33, calls: 1 });
  });

  it("has no reply rate without sends", async () => {
    expect((await data.stats("2026-10-10")).replyRate).toBeNull();
  });

  it("contactExists uses the duplicate rule without creating the company", async () => {
    await data.addContact("Jane Doe", "paste", "Stripe");
    expect(await data.contactExists(" jane  doe", "STRIPE")).toBe(true);
    expect(await data.contactExists("Jane Doe", "Figma")).toBe(false);
    expect(await data.contactExists("Jane Doe", "New Co")).toBe(false);
    const { rows } = await run(sql`select count(*)::int as n from companies`) as unknown as { rows: { n: number }[] };
    expect(rows[0].n).toBe(1);
  });

  it("searches contacts by name, title, or company", async () => {
    await data.addContact("Jane Doe", "paste", "Stripe", { title: "Product Manager" });
    await data.addContact("Ann Lee", "paste", "Figma", { title: "Recruiter" });
    const names = async (q: string) => (await data.listContacts({ q })).map((r) => r.name);
    expect(await names("jane")).toEqual(["Jane Doe"]);
    expect(await names("figma")).toEqual(["Ann Lee"]);
    expect(await names("product")).toEqual(["Jane Doe"]);
    expect(await names("")).toEqual(["Ann Lee", "Jane Doe"]);
  });

  it("filters by firm tier, title rank, school, how connected, and follow-up, ignoring case", async () => {
    const jane = (await data.addContact("Jane Doe", "paste", "RBC", { title: "Managing Director, Head of Tech", school: "Waterloo", howConnected: "Waterloo alum; Korean" }))!;
    await data.addContact("Ann Lee", "paste", "Figma", { title: "managing director", school: "waterloo ", howConnected: "KFIN" });
    await data.addContact("Bo Wu", "paste", "Figma", { title: "Analyst" });
    await db.update(schema.companies).set({ scale: "Big 6 (Canada)" }).where(sql`name = 'RBC'`);
    const names = async (f: data.ContactFilter) => (await data.listContacts(f)).map((r) => r.name).sort();
    expect(await names({ scale: "Big 6 (Canada)" })).toEqual(["Jane Doe"]);
    expect(await names({ scale: "none" })).toEqual(["Ann Lee", "Bo Wu"]);
    expect(await names({ rank: "Managing Director" })).toEqual(["Ann Lee", "Jane Doe"]);
    expect(await names({ school: "Waterloo" })).toEqual(["Ann Lee", "Jane Doe"]);
    expect(await names({ connected: "korean" })).toEqual(["Jane Doe"]);
    expect(await names({ connected: "Waterloo" })).toEqual([]);
    await data.markSent(await data.recordDraft(jane, "initial", "Hi", "Body"), new Date("2020-01-01T12:00:00Z"));
    expect(await names({ followup: "due" })).toEqual(["Jane Doe"]);
    expect(await names({ followup: "never" })).toEqual(["Ann Lee", "Bo Wu"]);
    const o = await data.contactFilterOptions();
    expect([o.ranks, o.schools, o.connected]).toEqual([["Analyst", "Managing Director"], ["Waterloo"], ["KFIN", "Korean", "Waterloo alum"]]);
  });

  it("stores graph fields, with a blank grad year as null", async () => {
    const id = (await data.addContact("Jane Doe", "paste", "Stripe", { school: "Waterloo", gradYear: "2024", team: "Payments" }))!;
    expect((await data.getContact(id))!).toMatchObject({ school: "Waterloo", gradYear: 2024, team: "Payments" });
    await data.updateContact(id, "Jane Doe", "Stripe", { gradYear: "" });
    expect((await data.getContact(id))!.gradYear).toBeNull();
  });
});

describe("templating", () => {
  it("picks the default template from connection and email history", () => {
    const uses = { 1: "cold", 2: "waterloo", 3: "shared", 9: "nudge", 10: "nudge_later", 11: "keep_in_touch" };
    const tpls = Object.entries(uses).map(([n, use]) => ({ id: +n, use, kind: +n >= 9 ? "followup" : "initial" }));
    const c = { school: "", howConnected: "" }, d = new Date();
    const pick = (cc: typeof c, msgs: { kind: string; sentAt: Date | null; repliedAt: Date | null }[] = []) => pickTemplate(cc, msgs, tpls)?.id;
    expect(pick(c)).toBe(1);
    expect(pick({ school: "Waterloo", howConnected: "" })).toBe(2);
    expect(pick({ school: "", howConnected: "Waterloo alum, Korean" })).toBe(2);
    expect(pick({ school: "UofT", howConnected: "Korean" })).toBe(3);
    expect(pick(c, [{ kind: "initial", sentAt: null, repliedAt: null }])).toBe(1); // unsent draft does not count
    expect(pick(c, [{ kind: "initial", sentAt: d, repliedAt: null }])).toBe(9);
    expect(pick(c, [{ kind: "initial", sentAt: d, repliedAt: null }, { kind: "followup", sentAt: d, repliedAt: null }])).toBe(10);
    expect(pick(c, [{ kind: "initial", sentAt: d, repliedAt: d }])).toBe(11);
    // A new first email starts a new thread: nudges and replies before it don't count.
    const later = new Date(+d + 1000);
    expect(pick(c, [{ kind: "initial", sentAt: d, repliedAt: d }, { kind: "followup", sentAt: d, repliedAt: null },
      { kind: "initial", sentAt: later, repliedAt: null }])).toBe(9);
  });
  it("groups messages into threads by send time", () => {
    const t = (s: number | null) => (s === null ? null : new Date(Date.UTC(2026, 9, s)));
    const m = (id: number, kind: string, s: number | null) => ({ id, kind, sentAt: t(s) });
    // ids are creation order; the second first email was drafted before the old thread's nudge went out
    const g = threads([m(1, "initial", 1), m(2, "initial", 9), m(3, "followup", 5), m(4, "followup", 12), m(5, "followup", null), m(6, "initial", null)]);
    expect(g.map((x) => x.map((y) => y.id))).toEqual([[1, 3], [2, 4, 5], [6]]);
    expect(threads([m(1, "followup", null)]).map((x) => x.map((y) => y.id))).toEqual([[1]]);
  });
  it("fills {pitch} from the contact's track, guessing it from team and title, with Generic as fallback", () => {
    const p = { targetRoles: "", pitchGeneric: "G", pitchInfra: "I", pitchTech: "", pitchBanking: "B", pitchInvesting: "V", pitchMarkets: "" } as Profile;
    const c = { name: "Jane Doe", company: "X", title: "Associate", gender: "" };
    expect(dataValues(p, { ...c, team: "Infrastructure" }).pitch).toBe("I");
    expect(dataValues(p, { ...c, team: "PU&I" }).pitch).toBe("I");
    expect(dataValues(p, { ...c, team: "TMT" }).pitch).toBe("G"); // tech pitch empty
    expect(dataValues(p, { ...c, team: "Infrastructure", track: "generic" }).pitch).toBe("G");
    expect(dataValues(p, c).pitch).toBe("G");
    // No sector pitch: the role pitch from type, else company scale, else generic.
    expect(dataValues(p, { ...c, type: "Private Equity" }).pitch).toBe("V");
    expect(dataValues(p, { ...c, scale: "Maple 8" }).pitch).toBe("V");
    expect(dataValues(p, { ...c, type: "Investment Banking", scale: "Maple 8" }).pitch).toBe("B");
    expect(dataValues(p, { ...c, type: "Sales & Trading" }).pitch).toBe("G"); // markets pitch empty
    expect(dataValues(p, { ...c, team: "Infrastructure", type: "Private Equity" }).pitch).toBe("I");
  });
  it("splits a streamed draft-chat reply into note, subject, and body", () => {
    expect(parseEdit("Made it shorter.\n===DR")).toEqual({ reply: "Made it shorter." });
    expect(parseEdit("Done.\n===DRAFT===\nSubject: Coff")).toEqual({ reply: "Done.", subject: "Coff", body: undefined });
    expect(parseEdit("Done.\n===DRAFT===\nSubject: Coffee?\n\nHi Jane,\nQuick one")).toEqual({ reply: "Done.", subject: "Coffee?", body: "Hi Jane,\nQuick one" });
    expect(parseEdit("It reads well as is.")).toEqual({ reply: "It reads well as is." });
  });

  it("leaves unknown and empty placeholders visible", () => {
    const out = fillData("Hi {first_name} at {company}, {mystery}", { first_name: "Jane", company: "" });
    expect(out).toBe("Hi Jane at {company}, {mystery}");
    expect(unfilled(`${out} [[hook: x]]`)).toEqual(["{company}", "{mystery}", "[[hook: x]]"]);
  });

  it("extracts slots and keeps a missing slot's marker", () => {
    const text = "A [[hook: why them]] B [[why_company: why\nStripe]]";
    expect(extractSlots(text)).toEqual({ hook: "why them", why_company: "why\nStripe" });
    expect(applySlots(text, { hook: " We both did CS. " })).toBe("A We both did CS. B [[why_company: why\nStripe]]");
  });

  it("parses JSON inside fences and prose", () => {
    expect(parseJson('Sure!\n```json\n{"a": [1]}\n```')).toEqual({ a: [1] });
    expect(() => parseJson("no json here")).toThrow(AIError);
    expect(() => parseJson("{not: valid}")).toThrow(AIError);
  });
});

describe("ai", () => {
  const profile = { name: "Alex Lee", program: "CS", targetRoles: "Product, eng", voiceSamples: "hey!", story: "", resumeText: "", followupDays: 5, pitchGeneric: "", pitchInfra: "", pitchTech: "", pitchBanking: "", pitchInvesting: "", pitchMarkets: "" };
  const contact = { name: "Cher", title: "", company: "Stripe", howConnected: "", notes: "", gender: "", location: "" };

  it("fills data first, then sends only the slots to the AI", async () => {
    process.env.OPENAI_API_KEY = "test";
    openaiReply = '{"hook": "Loved your talk."}';
    const tpl = { name: "Intro", kind: "initial" as const, subject: "{target_role} at {company}", body: "Hi {first_name},\n[[hook: about {company}]]\n{my_name}" };
    expect(await ai.draft(tpl, profile, contact, null, [])).toEqual({ subject: "Product at Stripe", body: "Hi Cher,\nLoved your talk.\nAlex Lee" });
    const input = String(openaiCalls[0].input);
    expect(input).toContain('- "hook": about Stripe');
    expect(input).toContain("hey!");
    expect(input).toContain("<template>\nSubject: Product at Stripe\n\nHi Cher,\n[[hook: about Stripe]]");
    expect(input).toContain('Occasion: first email to Cher (template "Intro")');
    expect(openaiCalls[0].tools).toBeUndefined();
  });

  it("tells the AI a follow-up is a follow-up and when I last wrote", () => {
    const prior = [{ kind: "initial", subject: "Hi", body: "", sentAt: new Date("2026-10-01T14:00:00Z") }];
    expect(ai.occasion({ name: "Nudge", kind: "followup" }, contact, prior))
      .toBe('follow-up; I emailed Cher on Oct 1 and have had no reply (template "Nudge")');
  });

  it("greets VPs and above by honorific from their gender, others by first name", async () => {
    const tpl = { name: "T", kind: "initial" as const, subject: "Hi", body: "Hi {greeting_name}," };
    const greet = async (title: string, gender: string) =>
      (await ai.draft(tpl, profile, { ...contact, name: "Jane Doe", title, gender }, null, [])).body;
    expect(await greet("Senior PM", "woman")).toBe("Hi Jane,");
    expect(await greet("VP, Product", "woman")).toBe("Hi Ms. Doe,");
    expect(await greet("Chief of Staff", "man")).toBe("Hi Mr. Doe,");
    expect(await greet("SVP Sales", "")).toBe("Hi Jane Doe,");
    expect(openaiCalls).toHaveLength(0);
    expect([data.normGender("F"), data.normGender("Mr."), data.normGender("they/them"), data.normGender("?")])
      .toEqual(["woman", "man", "nonbinary", ""]);
  });

  it("rewrites the filled email as a short LinkedIn message when drafting for LinkedIn", async () => {
    process.env.OPENAI_API_KEY = "test";
    openaiReply = '{"message": "Hi Cher, quick question about Stripe."}';
    const tpl = { name: "T", kind: "initial" as const, subject: "Hi", body: "Hi {first_name}, long email" };
    expect(await ai.draft(tpl, profile, contact, null, [], "", "linkedin")).toEqual({ subject: "", body: "Hi Cher, quick question about Stripe." });
    expect(openaiCalls).toHaveLength(1);
    expect(String(openaiCalls[0].input)).toContain("Subject: Hi\n\nHi Cher, long email");
    expect(String(openaiCalls[0].input)).toContain("at most 300 characters");
  });

  it("says a follow-up comes after a LinkedIn message when that is how I last wrote", () => {
    const prior = [{ kind: "initial", subject: "", body: "", sentAt: new Date("2026-10-01T14:00:00Z"), channel: "linkedin" }];
    expect(ai.occasion({ name: "Nudge", kind: "followup" }, contact, prior))
      .toBe('follow-up; I messaged Cher on LinkedIn on Oct 1 and have had no reply (template "Nudge")');
  });

  it("makes no AI call for a template without slots", async () => {
    expect(await ai.draft({ name: "T", kind: "initial", subject: "Hi", body: "Hi {first_name}" }, profile, { ...contact, name: "Jane Doe" }, null, []))
      .toEqual({ subject: "Hi", body: "Hi Jane" });
    expect(openaiCalls).toHaveLength(0);
  });

  it("builds the draft-chat prompt with the draft and conversation, no voice samples", () => {
    const history = [{ role: "me" as const, text: "warmer" }, { role: "ai" as const, text: "Warmed it up." }];
    const input = ai.editPrompt({ kind: "initial", subject: "Hi", body: "Long body" }, history, "shorter", profile, contact, null, []);
    expect(input).toContain("<current_draft>\nSubject: Hi\n\nLong body\n</current_draft>");
    expect(input).toContain("Me: warmer\nYou: Warmed it up.");
    expect(input).toContain("My request: shorter");
    expect(input).not.toContain("voice");
  });

  it("streams thinking and text deltas from the AI", async () => {
    process.env.OPENAI_API_KEY = "test";
    openaiStream = [
      { type: "response.reasoning_summary_text.delta", delta: "Trim it." },
      { type: "response.output_text.delta", delta: "Shorter now." },
    ];
    const got = [];
    for await (const e of ai.streamEdit("p")) got.push(e);
    expect(got).toEqual([{ type: "thinking", text: "Trim it." }, { type: "text", text: "Shorter now." }]);
    expect(openaiCalls[0]).toMatchObject({ stream: true, reasoning: { summary: "auto" } });
  });

  it("uses web search only for research calls", async () => {
    process.env.OPENAI_API_KEY = "test";
    openaiReply = '{"bullets": ["Raised a Series B (Oct 2026)"]}';
    expect(await ai.researchCompany("Stripe")).toBe("- Raised a Series B (Oct 2026)");
    expect(openaiCalls[0].tools).toEqual([{ type: "web_search" }]);
  });

  it("turns a missing API key into a readable error", async () => {
    delete process.env.OPENAI_API_KEY;
    await expect(ai.researchCompany("Stripe")).rejects.toThrow("OPENAI_API_KEY");
  });
});

describe("importers", () => {
  const LINKEDIN_CSV = Buffer.from("﻿Notes:\n"
    + '"When exporting your connection data, you may notice that some of the email addresses are missing."\n'
    + "\n"
    + "First Name,Last Name,URL,Email Address,Company,Position,Connected On\n"
    + "Jane,Doe,https://www.linkedin.com/in/janedoe,,Stripe,PM,01 Oct 2026\n"
    + "Bob,,https://www.linkedin.com/in/bob,,,,02 Oct 2026\n"
    + ",,,,,,\n"
    + "Jane,Doe,https://www.linkedin.com/in/janedoe,,Stripe,PM,01 Oct 2026\n");

  it("handles the BOM, preamble, blank rows, and duplicates in LinkedIn CSV", async () => {
    // Blank rows are skipped, not reported as failures (v1 reported ",,,,,," as "row 3: missing name").
    expect(await importers.importLinkedin(LINKEDIN_CSV)).toEqual({ added: 2, skipped: 1, failed: [] });
    const [jane] = (await data.listContacts({ source: "linkedin_csv" })).filter((c) => c.name === "Jane Doe");
    expect([jane.company, jane.title, jane.howConnected]).toEqual(["Stripe", "PM", "1st-degree LinkedIn connection"]);
  });

  it("rejects a CSV that is not LinkedIn's", async () => {
    await expect(importers.importLinkedin(Buffer.from("a,b\n1,2\n"))).rejects.toThrow("First Name");
  });

  it("skips title rows in Excel and remembers the mapping", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Sheet1");
    ws.addRow(["PitchBook search results"]);
    ws.addRow([]);
    ws.addRow(["Full Name", "Employer", "Job Title"]);
    ws.addRow(["Ann Lee", "Figma", "Recruiter"]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const t = await importers.readTable("people.xlsx", buf);
    expect(t.headers).toEqual(["Full Name", "Employer", "Job Title"]);
    expect(t.rows).toEqual([{ "Full Name": "Ann Lee", Employer: "Figma", "Job Title": "Recruiter" }]);
    const mapping = { "Full Name": "name", Employer: "company", "Job Title": "title" };
    await importers.saveMapping(t.headers, mapping);
    expect(await importers.savedMapping(t.headers)).toEqual(mapping);
    expect((await importers.importRows(t.rows, mapping, "import")).added).toBe(1);
  });

  it("reads Excel tables linked by absolute path, as openpyxl writes them", async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet("Contacts").addTable({
      name: "Contacts", ref: "A1", columns: [{ name: "Name" }, { name: "Company" }], rows: [["Ann Lee", "Figma"]],
    });
    const zip = await JSZip.loadAsync(await wb.xlsx.writeBuffer());
    const rels = "xl/worksheets/_rels/sheet1.xml.rels";
    zip.file(rels, (await zip.file(rels)!.async("string")).replace('Target="../tables/', 'Target="/xl/tables/'));
    const t = await importers.readTable("people.xlsx", await zip.generateAsync({ type: "nodebuffer" }));
    expect(t.rows).toEqual([{ Name: "Ann Lee", Company: "Figma" }]);
  });

  it("offers the URL behind a linked cell as its own column", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Sheet1");
    ws.addRow(["Name", "LinkedIn", "Notes"]);
    ws.addRow(["Ann Lee", { text: "Profile", hyperlink: "https://www.linkedin.com/in/ann" }, "met at a fair"]);
    ws.addRow(["Bo Chan"]);
    ws.addRow(["Cy Diaz", "https://ca.linkedin.com/in/cy", "typed, not linked"]);
    const t = await importers.readTable("people.xlsx", Buffer.from(await wb.xlsx.writeBuffer()));
    expect(t.headers).toEqual(["Name", "LinkedIn", "Notes", "LinkedIn (link)"]);
    expect(t.rows).toEqual([
      { Name: "Ann Lee", LinkedIn: "Profile", Notes: "met at a fair", "LinkedIn (link)": "https://www.linkedin.com/in/ann" },
      { Name: "Bo Chan", LinkedIn: "", Notes: "", "LinkedIn (link)": "" },
      { Name: "Cy Diaz", LinkedIn: "https://ca.linkedin.com/in/cy", Notes: "typed, not linked", "LinkedIn (link)": "https://ca.linkedin.com/in/cy" },
    ]);
  });

  it("keeps columns mapped to custom field under their header under their header", async () => {
    const rows = [{ Name: "Ann Lee", Function: "Private Equity", Level: "", Source: "LinkedIn" }];
    await importers.importRows(rows, { Name: "name", Function: "custom_field", Level: "custom_field", Source: "source" }, "import");
    const [c] = await data.listContacts({ q: "Ann Lee" });
    expect(c.attributes).toEqual({ Function: "Private Equity", source: "LinkedIn" });
  });

  it("fills an empty company scale from the sheet, never overwriting one", async () => {
    const map = { Name: "name", Company: "company", Industry: "scale" };
    await importers.importRows([{ Name: "Ann Lee", Company: "Evercore", Industry: "Elite Boutique" }], map, "import");
    await importers.importRows([{ Name: "Bo Chan", Company: "evercore", Industry: "Bulge Bracket" }], map, "import");
    const [co] = await db.select().from(schema.companies);
    expect([co.name, co.scale]).toEqual(["Evercore", "Elite Boutique"]);
  });

  it("keeps a sheet's own Source column as a custom field, out of notes", async () => {
    const rows = [{ Name: "Ann Lee", Source: "PitchBook" }];
    expect((await importers.importRows(rows, { Name: "name", Source: "source" }, "import")).added).toBe(1);
    const [c] = await data.listContacts({ q: "Ann Lee" });
    expect([c.attributes, c.notes, c.source]).toEqual([{ source: "PitchBook" }, "", "import"]);
  });

  it("rejects garbage instead of an .xlsx", async () => {
    await expect(importers.readTable("people.xlsx", Buffer.from("not an excel file"))).rejects.toThrow("Could not read");
  });

  it("exports one sheet per table", async () => {
    await data.addContact("Jane Doe", "paste");
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await importers.exportXlsx()) as unknown as ArrayBuffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(expect.arrayContaining(["contacts", "companies", "messages", "applications"]));
    expect(wb.getWorksheet("contacts")!.getCell("B2").value).toBe("Jane Doe");
  });
});

describe("format", () => {
  it("blocks script links", () => {
    expect(safeUrl("javascript:alert(1)")).toBe("#");
    expect(safeUrl(" JaVaScRiPt:alert(1)")).toBe("#");
    expect(safeUrl("https://www.linkedin.com/in/x")).toBe("https://www.linkedin.com/in/x");
    expect(safeUrl("")).toBe("#");
    expect(safeUrl("linkedin.com/in/x")).toBe("https://linkedin.com/in/x");
    expect(safeUrl("www.linkedin.com/in/x")).toBe("https://www.linkedin.com/in/x");
    expect(safeUrl("not a url")).toBe("#");
  });

  it("formats dates", () => {
    expect(niceDate(`${today().slice(0, 4)}-10-03`)).toBe("Oct 3");
    expect(niceDate("2019-01-09 10:00:00")).toBe("Jan 9, 2019");
    expect(niceDate(null)).toBe("");
    expect(today(new Date("2026-10-21T03:00:00Z"))).toBe("2026-10-20"); // still the 20th in Toronto
  });

  it("builds an Outlook compose link with spaces as %20", () => {
    const u = new URL(composeUrl("jane@stripe.com", "Hi there", "Line 1\nA & B"));
    expect(u.origin + u.pathname).toBe("https://outlook.office.com/mail/deeplink/compose");
    expect(u.searchParams.get("body")).toBe("Line 1\nA & B");
    expect(u.search).not.toContain("+");
  });

  it("turns **bold**, *italic* and - / 1. lines into Outlook HTML", () => {
    const h = outlookHtml("Hi **Jane** & *team*,\r\n- one\r\n- _two_\r\n1. first\r\nmail first_last@x.com, 2 * 3 * 4");
    expect(h).toContain("Hi <b>Jane</b> &amp; <i>team</i>,");
    expect(h).toMatch(/<ul [^>]*><li>one<\/li><li><i>two<\/i><\/li><\/ul><ol [^>]*><li>first<\/li><\/ol>/);
    expect(h).toContain("first_last@x.com, 2 * 3 * 4</div>");
  });
});

describe("drafts", () => {
  it("deleting the only draft puts the contact back where it was", async () => {
    const cid = (await data.addContact("Ann Lee", "paste", "Figma"))!;
    const first = await data.recordDraft(cid, "initial", "Hi", "Body");
    await data.deleteDraft(first);
    expect((await data.getContact(cid))!.status).toBe("to_contact");

    const { cid: sentId } = await sentContact();
    const nudge = await data.recordDraft(sentId, "followup", "Re: Hi", "Nudge");
    expect((await data.getContact(sentId))!.status).toBe("drafted");
    await data.deleteDraft(nudge);
    const c = (await data.getContact(sentId))!;
    expect([c.status, c.nextFollowupDate]).toEqual(["sent", "2026-10-06"]);
  });

  it("never edits or deletes a sent message", async () => {
    const { mid } = await sentContact();
    await data.updateDraft(mid, "Changed", "Changed");
    await data.deleteDraft(mid);
    expect((await data.listDrafts())).toHaveLength(0);
    const { rows } = await run(sql`select subject from messages where id = ${mid}`) as unknown as { rows: { subject: string }[] };
    expect(rows[0].subject).toBe("Hi");
  });

  it("parses custom fields into graph-friendly keys", () => {
    expect(data.parseAttributes("City: Toronto\nfav lang : Rust\nbroken line\nempty:")).toEqual({ city: "Toronto", fav_lang: "Rust" });
  });
});

describe("batch jobs", () => {
  beforeEach(() => { process.env.OPENAI_API_KEY = "test"; });

  async function runAll(jobId: number) {
    for (const id of await jobs.pendingItems(jobId)) await jobs.runItem(id);
    return (await jobs.getJob(jobId))!;
  }

  it("drafts one email per contact, skips people who already have a draft, and finishes", async () => {
    const a = (await data.addContact("Ann Lee", "paste", "Figma", { email: "ann@figma.com" }))!;
    const b = (await data.addContact("Bob Roe", "paste", "Figma", { email: "bob@figma.com" }))!;
    await data.recordDraft(b, "initial", "Existing", "Body");
    openaiReply = '{"hook": "Hi Ann", "why_company": "Figma."}';
    const job = await runAll(await jobs.createJob("draft", "be personable", 1, [a, b]));
    expect(job.status).toBe("done");
    expect(job.items.map((i) => [i.name, i.status, i.error])).toEqual([
      ["Ann Lee", "done", null], ["Bob Roe", "failed", "Already has an unsent first email."],
    ]);
    expect(String(openaiCalls[0].input)).toContain("be personable");
    expect((await data.listDrafts()).map((d) => d.m.subject).sort()).toEqual(["Existing", "Waterloo student interested in Figma"]);
    expect((await data.getContact(a))!.status).toBe("drafted");
  });

  it("passes the instruction to template slots and keeps fixed text", async () => {
    const a = (await data.addContact("Ann Lee", "paste", "Figma", { email: "ann@figma.com" }))!;
    openaiReply = '{"hook": "Loved the Config talk.", "why_company": "Figma is where I want to build."}';
    await runAll(await jobs.createJob("draft", "mention Config", 1, [a]));
    const [d] = await data.listDrafts();
    expect(d.m.subject).toBe("Waterloo student interested in Figma");
    expect(d.m.body).toContain("Loved the Config talk.");
    expect(String(openaiCalls[0].input)).toContain("mention Config");
  });

  it("records AI failures per item and can retry them", async () => {
    const a = (await data.addContact("Ann Lee", "paste", "Figma", { email: "ann@figma.com" }))!;
    openaiReply = "not json";
    let job = await runAll(await jobs.createJob("draft", "", 1, [a]));
    expect(job.items[0].status).toBe("failed");
    expect(job.status).toBe("done");
    await jobs.retryFailed(job.id);
    openaiReply = '{"hook": "Hi", "why_company": "Hello"}';
    job = await runAll(job.id);
    expect([job.status, job.items[0].status]).toEqual(["done", "done"]);
  });

  it("does nothing after cancel", async () => {
    const a = (await data.addContact("Ann Lee", "paste", "Figma"))!;
    const id = await jobs.createJob("draft", "", 1, [a]);
    await jobs.cancelJob(id);
    expect(await jobs.runItem((await jobs.pendingItems(id))[0])).toEqual({ status: "skipped" });
    expect(openaiCalls).toHaveLength(0);
  });

  it("fills emails from the company's detected format, else an AI-found one it saves, and skips people who have one", async () => {
    await data.addContact("Ann Lee", "paste", "RBC", { email: "ann.lee@rbc.com" });
    await data.addContact("Cy Wu", "paste", "RBC", { email: "cy.wu@rbc.com" });
    const b = (await data.addContact("Bob Roe-Smith", "paste", "RBC"))!;
    const has = (await data.addContact("Dee Ko", "paste", "RBC", { email: "dee@gmail.com" }))!;
    const t = (await data.addContact("Tim Ng", "paste", "TD"))!;
    const solo = (await data.addContact("Cher", "paste", "TD"))!;
    openaiReply = '{"format": "{F}{last}@td.com"}';
    const job = await runAll(await jobs.createJob("email", "", null, [b, has, t, solo]));
    expect(job.items.map((i) => [i.status, i.error])).toEqual([
      ["done", "bob.roesmith@rbc.com · guessed from {first}.{last}@rbc.com"],
      ["done", "Already had an email."],
      ["done", "tng@td.com · guessed from {f}{last}@td.com"],
      ["failed", "Needs a first and last name."],
    ]);
    expect(openaiCalls).toHaveLength(1); // RBC came from coworkers; TD's AI answer was saved and reused
    expect((await data.getContact(has))!.email).toBe("dee@gmail.com");
    const [td] = await db.select().from(schema.companies).where(sql`name = 'TD'`);
    expect(td.emailFormat).toBe("{f}{last}@td.com");
  });

  it("fails an email item when the AI finds no format", async () => {
    const a = (await data.addContact("Ann Lee", "paste", "Nowhere Inc"))!;
    openaiReply = '{"format": ""}';
    const job = await runAll(await jobs.createJob("email", "", null, [a]));
    expect(job.items[0].error).toContain("Couldn't find Nowhere Inc's email format");
  });

  it("enrich fills only blank fields, including the company's scale, and only with listed options", async () => {
    const a = (await data.addContact("Ann Lee", "paste", "Figma", { school: "UofT" }))!;
    openaiReply = '{"type": "Investment Banking", "scale": "Design software", "team": "Growth", "school": "Waterloo", "program": "CS", "grad_year": "2021"}';
    await runAll(await jobs.createJob("enrich", "", null, [a]));
    const c = (await data.getContact(a))!;
    expect([c.school, c.team, c.program, c.gradYear]).toEqual(["UofT", "Growth", "CS", 2021]);
    expect(c.type).toBe("Investment Banking");
    const { rows } = await run(sql`select scale from companies where name = 'Figma'`) as unknown as { rows: { scale: string }[] };
    expect(rows[0].scale).toBe(""); // "Design software" is not a listed scale
    openaiReply = '{"scale": "Bulge Bracket"}';
    await runAll(await jobs.createJob("enrich", "", null, [a]));
    const { rows: r2 } = await run(sql`select scale from companies where name = 'Figma'`) as unknown as { rows: { scale: string }[] };
    expect(r2[0].scale).toBe("Bulge Bracket");
  });

  it("refuses an empty selection", async () => {
    await expect(jobs.createJob("draft", "", null, [])).rejects.toThrow("Pick at least one");
  });
});

describe("network graph", () => {
  const person = (id: number, name: string, extra: Partial<GraphContact> = {}): GraphContact => ({
    id, name, title: "", team: "", school: "", program: "", gradYear: null, location: "", status: "to_contact", source: "paste",
    howConnected: "", attributes: {}, type: "", company: null, scale: null, ...extra,
  });
  const people = [
    person(1, "Ann", { type: "Fintech", company: "Stripe", attributes: { city: "Toronto" } }),
    person(2, "Bob", { type: "Fintech", company: "Stripe" }),
    person(3, "Cy", { type: "Fintech", company: "Wise" }),
    person(4, "Di", { company: "Figma" }),
  ];

  it("groups by levels in order, biggest first, Unknown last, with counts", () => {
    const t = buildTree(people, ["type", "company"], "Sean");
    expect(t.name).toBe("Sean");
    expect(t.children!.map((c) => [c.name, c.count])).toEqual([["Fintech", 3], ["Unknown", 1]]);
    expect(t.children![0].children!.map((c) => [c.name, c.count])).toEqual([["Stripe", 2], ["Wise", 1]]);
    expect(t.children![0].children![0].children).toEqual([{ name: "Ann", count: 1, contactId: 1 }, { name: "Bob", count: 1, contactId: 2 }]);
  });

  it("reorders levels and groups by custom attributes", () => {
    const t = buildTree(people, ["attr:city", "type"]);
    expect(t.children!.map((c) => [c.name, c.count])).toEqual([["Toronto", 1], ["Unknown", 3]]); // Unknown last even when bigger
    expect(t.children![0].children![0].name).toBe("Fintech");
  });

  it("groups case-insensitively and splits how-connected into separate values", () => {
    const t = buildTree([
      person(1, "Ann", { howConnected: "Waterloo Alum" }),
      person(2, "Bob", { howConnected: "waterloo alum,  Korean" }),
      person(3, "Cy", { howConnected: "Korean; korean" }),
    ], ["how_connected"]);
    expect(t.count).toBe(3);
    expect(t.children!.map((c) => [c.name, c.count])).toEqual([["Korean", 2], ["Waterloo Alum", 2]]);
  });

  it("groups titles by the rank before the first comma", () => {
    const t = buildTree([
      person(1, "Ann", { title: "Managing Director, Canadian Head of Tech" }),
      person(2, "Bob", { title: "managing director" }),
      person(3, "Cy", { title: "Analyst" }),
    ], ["title"]);
    expect(t.children!.map((c) => [c.name, c.count])).toEqual([["Managing Director", 2], ["Analyst", 1]]);
  });

  it("keeps only known levels from the URL, defaulting when none are left", () => {
    expect(parseLevels("school,attr:city,bogus,school", ["city"])).toEqual(["school", "attr:city"]);
    expect(parseLevels("bogus", [])).toEqual(["type", "scale", "company"]);
    expect(parseLevels(undefined, [])).toEqual(["type", "scale", "company"]);
  });
});

describe("email formats", () => {
  it("applies formats to names, dropping accents, suffixes, and middle names", () => {
    expect(applyEmailFormat("{first}.{last}@rbc.com", "José María Kim-Lee, CFA")).toBe("jose.kimlee@rbc.com");
    expect(applyEmailFormat("{f}{l}{last}@x.ca", "Ann Lee")).toBe("allee@x.ca");
    expect(applyEmailFormat("{first}.{last}@rbc.com", "Cher")).toBe("");
    expect(applyEmailFormat("{first}.{last}", "Ann Lee")).toBe("");
  });

  it("detects the most common format and validates typed ones", () => {
    expect(detectEmailFormat([
      { name: "Ann Lee", email: "Ann.Lee@rbc.com" }, { name: "Bo Wu", email: "bo.wu@rbc.com" },
      { name: "Cy Ko", email: "cko@rbc.com" }, { name: "Dee", email: "dee@rbc.com" }, { name: "Ed Fox", email: "x@y.com" },
    ])).toEqual({ format: "{first}.{last}@rbc.com", count: 2 });
    expect(detectEmailFormat([{ name: "Ed Fox", email: "zz@y.com" }])).toBeNull();
    expect([validEmailFormat("{f}{last}@td.com"), validEmailFormat("jobs@td.com"), validEmailFormat("{first}")]).toEqual([true, false, false]);
  });
});

describe("outlook add-in api", () => {
  const TOKEN = "t".repeat(40);
  const call = (path: string, init: RequestInit = {}, token = TOKEN) =>
    (path.startsWith("?") ? addin.GET : addin.POST)(new Request(`https://app.test/api/addin${path}`, { ...init, headers: { Authorization: `Bearer ${token}` } }));

  it("finds the contact by any address on the email, gives their unsent draft as Outlook HTML, and marks it sent or back", async () => {
    process.env.MCP_TOKEN = TOKEN;
    expect((await call("?email=jane@stripe.com", {}, "wrong")).status).toBe(401);
    const cid = (await data.addContact("Jane Doe", "paste", "Stripe", { email: "Jane@Stripe.com" }))!;
    expect(await (await call("?email=nobody@x.com")).json()).toMatchObject({ contact: null });
    const mid = await data.recordDraft(cid, "followup", "Re: Hi", "Hi Jane,\n<bump>");
    const r = await (await call("?email=me@uwaterloo.ca&email=jane@stripe.com")).json();
    expect(r.contact).toMatchObject({ id: cid, name: "Jane Doe", company: "Stripe" });
    expect(r.draft).toMatchObject({ id: mid, body: "Hi Jane,\n<bump>" });
    expect(r.draft.html).toContain("&lt;bump&gt;</div>");
    expect((await call("", { method: "POST", body: JSON.stringify({ messageId: mid }) })).status).toBe(200);
    expect((await data.getContact(cid))!.status).toBe("sent");
    await call("", { method: "POST", body: JSON.stringify({ messageId: mid, undo: true }) });
    expect((await data.getContact(cid))!.status).toBe("drafted");
  });
});

describe("mcp", () => {
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as
      { result: { content: { text: string }[]; isError?: boolean } };
    const text = r.result.content[0].text;
    if (r.result.isError) throw new Error(text);
    return JSON.parse(text);
  };

  it("speaks the protocol: initialize, tools/list, notifications, unknown methods", async () => {
    const init = await handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) as { result: { protocolVersion: string } };
    expect(init.result.protocolVersion).toBe("2025-06-18");
    expect(await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    const list = await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }) as { result: { tools: { name: string }[] } };
    const names = list.result.tools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain("draft_message");
    expect(await handleRpc({ jsonrpc: "2.0", id: 3, method: "nope" })).toMatchObject({ error: { code: -32601 } });
    await expect(call("get_contact", { id: 999 })).rejects.toThrow("No contact with id 999");
  });

  it("adds contacts with duplicate check, updates only the fields passed, and flags writes", async () => {
    const added = await call("add_contacts", { contacts: [
      { name: "Jane Doe", company: "RBC", title: "Associate", how_connected: "Korean" }, { name: "jane doe", company: "rbc" },
    ] });
    expect(added[1]).toMatchObject({ skipped: expect.any(String) });
    let wrote = false;
    await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "update_contact", arguments: { id: added[0].id, team: "PU&I" } } }, () => { wrote = true; });
    expect(wrote).toBe(true);
    const c = (await call("get_contact", { id: added[0].id })).contact;
    expect(c).toMatchObject({ title: "Associate", team: "PU&I", howConnected: "Korean", company: "RBC" });
    expect((await call("search_contacts", { connected: "korean" })).total).toBe(1);
  });

  it("drafts with the auto-picked template, then records sent and replied", async () => {
    await db.insert(schema.emailTemplates).values([
      { name: "Cold", use: "cold", kind: "initial", subject: "Hi", body: "Hi {first_name}, cold" },
      { name: "Shared", use: "shared", kind: "initial", subject: "Hi", body: "Hi {first_name}, shared" },
      { name: "Nudge", use: "nudge", kind: "followup", subject: "Re", body: "Hi {first_name}, nudge" },
    ]);
    const [{ id }] = await call("add_contacts", { contacts: [{ name: "Jane Doe", company: "RBC", email: "jane@rbc.com", how_connected: "Korean" }] });
    const d = await call("draft_message", { contact_id: id });
    expect(d).toMatchObject({ body: "Hi Jane, shared", channel: "email", template: { name: "Shared" } });
    await expect(call("draft_message", { contact_id: id })).rejects.toThrow("already has an unsent first email draft");
    await call("mark_sent", { message_id: d.message_id });
    expect((await call("get_contact", { id })).default_template.name).toBe("Nudge");
    await call("mark_replied", { message_id: d.message_id });
    expect((await call("get_contact", { id })).contact.status).toBe("replied");
  });

  it("turns a LinkedIn draft into an email once the contact has an address", async () => {
    await db.delete(schema.emailTemplates);
    await db.insert(schema.emailTemplates).values({ name: "1. Cold", kind: "initial", subject: "Hi {first_name}", body: "Hi {first_name}, cold" });
    const [{ id }] = await call("add_contacts", { contacts: [{ name: "Jane Doe", company: "RBC" }] });
    openaiReply = '{"message": "Hi Jane, short"}';
    const d = await call("draft_message", { contact_id: id });
    expect(d).toMatchObject({ channel: "linkedin", body: "Hi Jane, short" });
    await expect(call("switch_draft_to_email", { message_id: d.message_id })).rejects.toThrow("Add their email first");
    await call("update_contact", { id, email: "jane@rbc.com" });
    expect(await call("switch_draft_to_email", { message_id: d.message_id })).toMatchObject({ channel: "email", subject: "Hi Jane", body: "Hi Jane, cold" });
    const m = (await call("get_contact", { id })).messages;
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ channel: "email", subject: "Hi Jane", body: "Hi Jane, cold" });
  });
});

describe("assistant", () => {
  const calls = (name: string, args: object, id = "call_1") =>
    [{ type: "response.output_item.done", item: { type: "function_call", call_id: id, name, arguments: JSON.stringify(args) } }, { type: "response.completed", response: { id: `resp_${id}` } }];
  const says = (text: string) => [{ type: "response.output_text.delta", delta: text }, { type: "response.completed", response: { id: "resp_end" } }];
  const turn = async (req: AgentRequest) => {
    process.env.OPENAI_API_KEY = "test";
    const got: AgentEvent[] = [];
    for await (const e of runAgent(req)) got.push(e);
    return got;
  };

  it("runs the tool the model asks for, feeds the result back, and streams each step", async () => {
    await data.addContact("Jane Doe", "paste", "RBC");
    openaiStreams.push(calls("search_contacts", { q: "jane" }), says("Found [Jane Doe](/contacts/1)."));
    const got = await turn({ input: "find jane", previousResponseId: "resp_0", page: "/contacts" });
    expect(got.map((e) => (e.type === "tool" ? `tool:${e.status}` : e.type))).toEqual(["tool:running", "tool:done", "text", "done"]);
    expect(got[1]).toMatchObject({ name: "search_contacts", result: { total: 1 } });
    expect(got.at(-1)).toEqual({ type: "done", responseId: "resp_end", wrote: false });
    expect(openaiCalls[0]).toMatchObject({ previous_response_id: "resp_0", input: [{ role: "user", content: "find jane" }], parallel_tool_calls: false });
    expect(String(openaiCalls[0].instructions)).toContain("The user is viewing /contacts;");
    expect(openaiCalls[1]).toMatchObject({ previous_response_id: "resp_call_1", input: [{ type: "function_call_output", call_id: "call_1" }] });
  });

  it("stops for approval before a permanent delete, then deletes only when approved", async () => {
    const id = (await data.addContact("Jane Doe", "paste", "RBC"))!;
    openaiStreams.push(calls("delete_contacts", { ids: [id] }));
    const got = await turn({ input: "delete jane" });
    expect(got).toEqual([{ type: "confirm", id: "call_1", name: "delete_contacts", args: { ids: [id] } }, { type: "done", responseId: "resp_call_1", wrote: false }]);
    expect(await data.getContact(id)).toBeTruthy();

    const decision = { id: "call_1", name: "delete_contacts", args: { ids: [id] } };
    openaiStreams.push(says("Kept."));
    await turn({ previousResponseId: "resp_call_1", decision: { ...decision, approved: false }, input: "never mind" });
    expect(openaiCalls.at(-1)!.input).toEqual([{ type: "function_call_output", call_id: "call_1", output: "The user declined this." }, { role: "user", content: "never mind" }]);
    expect(await data.getContact(id)).toBeTruthy();

    openaiStreams.push(says("Deleted."));
    const done = await turn({ previousResponseId: "resp_call_1", decision: { ...decision, approved: true } });
    expect(done.at(-1)).toMatchObject({ type: "done", wrote: true });
    expect(await data.getContact(id)).toBeFalsy();
  });

  it("hands a tool's error back to the model and keeps going", async () => {
    openaiStreams.push(calls("get_contact", { id: 999 }), says("No such contact."));
    const got = await turn({ input: "open 999" });
    expect(got[1]).toMatchObject({ type: "tool", status: "error", result: "No contact with id 999." });
    expect(openaiCalls[1].input).toEqual([{ type: "function_call_output", call_id: "call_1", output: "No contact with id 999." }]);
    expect(got.at(-1)).toMatchObject({ type: "done", responseId: "resp_end" });
  });
});

describe("messages sent before they were recorded", () => {
  it("marks sent on the day I give, counts the follow-up from that day, and refuses a future day", async () => {
    const cid = (await data.addContact("Jane Doe", "paste", "RBC"))!;
    const mid = await data.recordDraft(cid, "initial", "Hi", "Body");
    const mark = (sent_on: string) => handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mark_sent", arguments: { message_id: mid, sent_on } } }) as
      Promise<{ result: { isError?: boolean; content: { text: string }[] } }>;
    expect((await mark("2999-01-01")).result).toMatchObject({ isError: true, content: [{ text: "The sent date is in the future." }] });
    expect((await mark("Dec 1")).result.isError).toBe(true);
    expect((await mark("2026-10-01")).result.isError).toBeUndefined();
    expect(await data.getContact(cid)).toMatchObject({ status: "sent", nextFollowupDate: "2026-10-06" });
    expect(today((await db.select().from(schema.messages))[0].sentAt!)).toBe("2026-10-01");
  });
});

describe("template order", () => {
  const names = async () => (await db.select().from(schema.emailTemplates).orderBy(...data.TEMPLATE_ORDER)).map((t) => `${t.position}. ${t.name}`);

  it("adds new templates at the end, moves one to a place, and keeps the use unless told", async () => {
    await db.delete(schema.emailTemplates);
    const v = { kind: "initial" as const, subject: "Hi", body: "Hi" };
    const a = (await data.saveTemplate(null, { ...v, name: "A", use: "cold" }))!;
    await data.saveTemplate(null, { ...v, name: "B" });
    const c = (await data.saveTemplate(null, { ...v, name: "C" }))!;
    expect(await names()).toEqual(["1. A", "2. B", "3. C"]);
    await data.placeTemplate(c.id, 1);
    expect(await names()).toEqual(["1. C", "2. A", "3. B"]);
    await data.placeTemplate(c.id, 99); // past the end = last
    expect(await names()).toEqual(["1. A", "2. B", "3. C"]);
    expect(await data.saveTemplate(a.id, { ...v, name: "A2" })).toMatchObject({ name: "A2", use: "cold", position: 1 });
    await expect(data.saveTemplate(a.id, { ...v, name: "A", use: "nope" })).rejects.toThrow("Unknown use");
    await expect(data.placeTemplate(999, 1)).rejects.toThrow("No template with id 999");
  });

  it("migrates numbered names: the number becomes the use and the place, type of email first", async () => {
    await db.delete(schema.emailTemplates);
    await db.insert(schema.emailTemplates).values([
      { name: "10. Later nudge", kind: "followup", subject: "s", body: "b" }, { name: "9. Nudge", kind: "followup", subject: "s", body: "b" },
      { name: "3. Shared", kind: "initial", subject: "s", body: "b" }, { name: "Custom", kind: "initial", subject: "s", body: "b" },
      { name: "1. Cold", kind: "initial", subject: "s", body: "b" },
    ]);
    const { readFileSync } = await import("node:fs");
    for (const stmt of readFileSync("db/migrations/0014_template_order.sql", "utf8").split("--> statement-breakpoint").slice(2)) await run(sql.raw(stmt));
    const rows = await db.select().from(schema.emailTemplates).orderBy(...data.TEMPLATE_ORDER);
    expect(rows.map((t) => `${t.position}. ${t.name} [${t.use}]`)).toEqual(
      ["1. Cold [cold]", "2. Shared [shared]", "3. Custom []", "4. Nudge [nudge]", "5. Later nudge [nudge_later]"]);
  });
});

describe("oauth for mcp clients", () => {
  const ORIGIN = "https://nw.test";
  const H = new Headers({ host: "nw.test", "x-forwarded-proto": "https" });
  const verifier = "v".repeat(50);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const rpc = (token?: string) => mcpRoute.POST(new Request(`${ORIGIN}/api/mcp`, {
    method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
  }));
  const tokenCall = (form: Record<string, string>) => tokenRoute.POST(new Request(`${ORIGIN}/api/oauth/token`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString(),
  }));
  const authorize = async (clientId: string, redirect = "http://127.0.0.1:53111/callback") => {
    const r = await oauth.checkAuthorize({ response_type: "code", client_id: clientId, redirect_uri: redirect, state: "s1",
      code_challenge: challenge, code_challenge_method: "S256", resource: `${ORIGIN}/api/mcp` }, ORIGIN);
    if (!("ok" in r)) throw new Error(JSON.stringify(r));
    return new URL(await oauth.approve(r.ok, ORIGIN));
  };

  beforeEach(async () => {
    await run(sql`truncate tokens, connections, oauth_clients restart identity cascade`);
    delete process.env.MCP_TOKEN;
    vi.unstubAllGlobals();
  });

  it("points an unauthenticated client at the discovery documents", async () => {
    const r = await rpc();
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/mcp"`);
    expect(oauth.protectedResourceMetadata(oauth.originOf(H))).toMatchObject({ resource: `${ORIGIN}/api/mcp`, authorization_servers: [ORIGIN] });
    expect(oauth.authorizationServerMetadata(ORIGIN)).toMatchObject({
      authorization_endpoint: `${ORIGIN}/oauth/authorize`, registration_endpoint: `${ORIGIN}/api/oauth/register`, code_challenge_methods_supported: ["S256"],
    });
  });

  it("registers, approves, exchanges the code with PKCE once, then rotates refresh tokens", async () => {
    await expect(oauth.registerClient({ redirect_uris: ["http://evil.com/cb"] })).rejects.toThrow("Not an allowed redirect URI");
    const reg = await oauth.registerClient({ client_name: "Claude Code", redirect_uris: ["http://localhost:4000/callback", "http://127.0.0.1:4000/callback"] });
    expect(reg).toMatchObject({ client_id: expect.stringMatching(/^nwc_/), token_endpoint_auth_method: "none" });

    // a loopback redirect may change port; anything else not registered stays on the page
    expect(await oauth.checkAuthorize({ client_id: reg.client_id, redirect_uri: "https://evil.com/cb" }, ORIGIN)).toHaveProperty("pageError");
    expect(await oauth.checkAuthorize({ client_id: reg.client_id, redirect_uri: "http://127.0.0.1:9/callback", response_type: "code" }, ORIGIN))
      .toMatchObject({ redirect: expect.stringContaining("error=invalid_request") });

    const back = await authorize(reg.client_id);
    expect(back.origin + back.pathname).toBe("http://127.0.0.1:53111/callback");
    expect([back.searchParams.get("state"), back.searchParams.get("iss")]).toEqual(["s1", ORIGIN]);
    const code = back.searchParams.get("code")!;
    const base = { grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: "http://127.0.0.1:53111/callback" };

    expect((await tokenCall({ ...base, code_verifier: "w".repeat(50) })).status).toBe(400); // wrong verifier burns the code
    const code2 = (await authorize(reg.client_id)).searchParams.get("code")!;
    const ok = await tokenCall({ ...base, code: code2, code_verifier: verifier });
    expect(ok.status).toBe(200);
    const t = await ok.json();
    expect(t).toMatchObject({ token_type: "Bearer", expires_in: 3600, access_token: expect.stringMatching(/^nwat_/), refresh_token: expect.stringMatching(/^nwrt_/) });
    expect(await (await tokenCall({ ...base, code: code2, code_verifier: verifier })).json()).toMatchObject({ error: "invalid_grant" });

    expect((await rpc(t.access_token)).status).toBe(200);
    expect((await rpc("nwat_nope")).status).toBe(401);

    const r2 = await (await tokenCall({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: reg.client_id })).json();
    expect(r2.access_token).toMatch(/^nwat_/);
    expect(await (await tokenCall({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: reg.client_id })).json())
      .toMatchObject({ error: "invalid_grant" });
    const other = await oauth.registerClient({ redirect_uris: ["https://x.example/cb"] });
    expect(await (await tokenCall({ grant_type: "refresh_token", refresh_token: r2.refresh_token, client_id: other.client_id })).json())
      .toMatchObject({ error: "invalid_grant" });

    const [conn] = await oauth.listConnections();
    expect(conn).toMatchObject({ name: "Claude Code", live: false }); // the stolen-refresh attempt above consumed it
    expect(conn.lastUsedAt).not.toBeNull();
    await oauth.disconnect(conn.id);
    expect((await rpc(r2.access_token)).status).toBe(401);
  });

  it("checks a confidential client's secret", async () => {
    const reg = await oauth.registerClient({ redirect_uris: ["https://app.example/cb"], token_endpoint_auth_method: "client_secret_post" });
    const code = (await authorize(reg.client_id, "https://app.example/cb")).searchParams.get("code")!;
    const form = { grant_type: "authorization_code", code, client_id: reg.client_id, code_verifier: verifier };
    expect((await tokenCall({ ...form, client_secret: "wrong" })).status).toBe(401);
    expect((await tokenCall({ ...form, client_secret: reg.client_secret! })).status).toBe(200);
  });

  it("loads a client from its metadata document URL", async () => {
    const id = "https://claude.example/oauth/client.json";
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ client_id: id, client_name: "Claude", redirect_uris: ["https://claude.example/api/mcp/auth_callback"] })));
    const back = await authorize(id, "https://claude.example/api/mcp/auth_callback");
    expect(back.searchParams.get("code")).toMatch(/^nwcode_/);
    expect((await oauth.listConnections())[0]).toMatchObject({ name: "Claude", clientId: id });
  });

  it("accepts API keys until they're deleted, and the legacy env token", async () => {
    const key = await oauth.createKey("Outlook add-in");
    expect((await rpc(key)).status).toBe(200);
    const [k] = await oauth.listKeys();
    expect(k).toMatchObject({ name: "Outlook add-in", hint: key.slice(-4) });
    await oauth.deleteKey(k.id);
    expect((await rpc(key)).status).toBe(401);
    process.env.MCP_TOKEN = "e".repeat(40);
    expect((await rpc("e".repeat(40))).status).toBe(200);
  });
});
