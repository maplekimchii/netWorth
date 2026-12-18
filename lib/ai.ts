// OpenAI calls (Responses API). Port of v1 ai.py; prompts unchanged.
import OpenAI from "openai";
import {
  AIError, applySlots, dataValues, extractSlots, fillData, latestThread, parseJson, type Profile,
  EDIT_MARKER,
} from "./templating";
import { ALL_SCALES, LINKEDIN_LIMIT, TYPES, TZ } from "./format";

export const MODEL = process.env.OPENAI_MODEL || "gpt-6.1-terra";

let client: OpenAI | undefined;
export function openai() {
  if (!process.env.OPENAI_API_KEY) throw new AIError("No OpenAI API key found. Set OPENAI_API_KEY in Vercel.");
  return (client ??= new OpenAI());
}

async function call(instructions: string, input: string, search = false): Promise<string> {
  const r = await openai().responses.create({
    model: MODEL, instructions, input, ...(search ? { tools: [{ type: "web_search" as const }] } : {}),
  });
  return r.output_text ?? "";
}

/** Ask the model for a JSON object; retry once if the reply is not valid JSON. */
async function askJson(system: string, prompt: string, search = false) {
  try {
    return parseJson(await call(system, prompt, search));
  } catch (e) {
    if (!(e instanceof AIError)) throw e;
    return parseJson(await call(system, prompt, search));
  }
}

const str = (v: unknown) => (v == null ? "" : String(v));

function me(p: Profile) {
  return `Me: ${p.name}, ${p.program}. Target roles: ${p.targetRoles}.\nMy story: ${p.story}`;
}

const FIND_SYSTEM = "You help a student find people to contact for job-search networking. Use web search. "
  + "List only real people you found evidence for in the search results who currently work at the "
  + "company. Never invent names, titles, or URLs.";

export type FoundPerson = { name: string; title: string; why_relevant: string; source_url: string; linkedin_url: string };

export async function findPeople(company: string, focus: string, profile: Profile): Promise<FoundPerson[]> {
  const data = await askJson(FIND_SYSTEM, `${me(profile)}

Find up to 8 people currently at ${company} worth contacting. Focus: ${focus || "anyone relevant to my target roles"}.
Prefer people likely to reply to a student: alumni of my school, recruiters, hiring managers, and people on teams that match my target roles.

Reply with only a JSON object:
{"people": [{"name": "", "title": "", "why_relevant": "one sentence", "source_url": "", "linkedin_url": "or empty"}]}`, true);
  const people = Array.isArray(data.people) ? (data.people as Record<string, unknown>[]) : [];
  return people.filter((p) => str(p.name)).map((p) => ({
    name: str(p.name), title: str(p.title), why_relevant: str(p.why_relevant),
    source_url: str(p.source_url), linkedin_url: str(p.linkedin_url),
  }));
}

export const PARSED_FIELDS = [
  "name", "company", "title", "email", "linkedin_url", "notes", "team", "school", "program", "grad_year",
] as const;
export type Parsed = Record<(typeof PARSED_FIELDS)[number], string>;

export async function parseProfile(text: string): Promise<Parsed> {
  const data = await askJson("You extract contact details from pasted profile text. Use only what the text says; "
    + "leave a field empty when the text does not contain it.", `<profile>
${text}
</profile>

Reply with only a JSON object:
{"name": "", "company": "current employer", "title": "current title", "email": "", "linkedin_url": "", "notes": "1-2 lines useful for a personal hook: schools, past companies, notable work", "team": "current team if stated", "school": "most recent school", "program": "program or degree at that school", "grad_year": "4-digit graduation year or empty"}`);
  return Object.fromEntries(PARSED_FIELDS.map((k) => [k, str(data[k])])) as Parsed;
}

export async function researchCompany(name: string): Promise<string> {
  const data = await askJson("You research companies for a job seeker. Use web search. Prefer news from the last six "
    + "months and include only facts you found.",
  `Research ${name}: recent launches, funding, leadership changes, and hiring signals.\n`
    + 'Reply with only a JSON object: {"bullets": ["3 to 5 short bullets, each ending with (Month Year)"]}', true);
  const bullets = Array.isArray(data.bullets) ? data.bullets : [];
  return bullets.map((b) => `- ${str(b)}`).join("\n");
}

/** The email address format a company uses, from web search: "{first}.{last}@rbc.com". Empty when not found. */
export async function emailFormat(company: string, domain: string): Promise<string> {
  const data = await askJson("You find the email address format a company uses for its employees. Use web search. "
    + "Give only a format you found evidence for, such as email-format sites or published employee addresses. Never guess.",
  `What email address format does ${company}${domain ? ` (website ${domain})` : ""} use for its employees? `
    + "If it has several domains, give the one its Canadian offices use.\n"
    + 'Write the format with these placeholders: {first} first name, {last} last name, {f} first initial, {l} last initial. '
    + 'Example: {first}.{last}@rbc.com\n'
    + 'Reply with only a JSON object: {"format": "the format, or empty if you found no evidence"}', true);
  return str(data.format).trim().toLowerCase();
}

/** Shared by every prompt that writes in my voice. The banned phrases are the ones that make a draft read as AI. */
const STYLE = "Write like a university student emailing a busy professional: plain words, short sentences, contractions are fine. "
  + "Copy the length, sentence shape and word choice of my voice samples and sent emails; they beat any instinct to sound polished. "
  + "Never use em dashes, compliments on their career or firm, or these words and phrases: came across, resonated, fascinated, "
  + "passionate, deeply, keen, particularly, drawn to, invaluable, insights, navigate, journey, delve, leverage, excited to, "
  + "I hope this finds you well. No lists of three adjectives. Shorter is better: one sentence beats two. "
  + "Keep every paragraph to three sentences or fewer. Be polite but direct: no excess deference, never write "
  + "\"I know you're busy\" or make excuses for them, and never apologize for following up. "
  + "A follow-up never repeats the pitch or ask from an earlier email. "
  + "When the context has no specific fact for a passage, write the plain generic version; never pad, and never invent facts.";

const SLOT_SYSTEM = `You fill in short passages for the user's networking emails, in the user's own voice. ${STYLE}`;

async function fillSlots(
  slots: Record<string, string>, template: string, context: string, occasion: string, voiceSamples: string, extra: string,
) {
  const spec = Object.entries(slots).map(([k, v]) => `- "${k}": ${v}`).join("\n");
  const data = await askJson(SLOT_SYSTEM, `${context}

Occasion: ${occasion}

<template>
${template}
</template>

<voice_samples>
${voiceSamples || "(none provided: write plainly and warmly)"}
</voice_samples>
${extra ? `\nExtra instruction from me for this email: ${extra}\n` : ""}
Write the text for each slot below. Each slot replaces its [[name: ...]] marker in the template above, and the rest of the template is sent as written, so write only the slot text: no greeting, no sign-off, and nothing that repeats the template around it.
${spec}

Reply with only a JSON object mapping each slot name to its text.`);
  return Object.fromEntries(Object.entries(data).map(([k, v]) => [k, str(v)]));
}

export type DraftContact = {
  name: string; title: string; company: string | null; howConnected: string; notes: string; gender: string; location: string; type?: string;
};
export type DraftCompany = { name: string; notes: string; news: string; scale?: string } | null;
export type PriorMessage = { kind: string; subject: string; body: string; sentAt: Date | null; channel?: string };

/** What the AI sees as earlier messages: nothing for a first email (a new thread), else the newest thread. */
const threadFor = (kind: string, prior: PriorMessage[]) => (kind === "initial" ? [] : latestThread(prior));
export type Channel = "email" | "linkedin";

function context(p: Profile, c: DraftContact, co: DraftCompany, prior: PriorMessage[]) {
  const lines = [me(p), `My resume:\n${p.resumeText}`, "",
    `Contact: ${c.name}, ${c.title || "title unknown"} at ${c.company || "unknown company"}`,
    `Their line of work: ${c.type || "unknown"}${co?.scale ? ` (${co.name}: ${co.scale})` : ""}`,
    `Location: ${c.location || "unknown"}`,
    `How we're connected: ${c.howConnected || "not connected"}`,
    `Notes on them: ${c.notes || "none"}`];
  if (co) lines.push(`Why I'm interested in ${co.name}: ${co.notes || "none"}`, `Recent news:\n${co.news || "none"}`);
  for (const m of prior) {
    lines.push(m.channel === "linkedin"
      ? `Earlier LinkedIn message I ${m.sentAt ? "sent" : "drafted"}:\n${m.body}`
      : `Earlier email I ${m.sentAt ? "sent" : "drafted"} (subject: ${m.subject}):\n${m.body}`);
  }
  return lines.join("\n");
}

export const ENRICH_FIELDS = ["type", "scale", "team", "school", "program", "grad_year"] as const;
export type Enriched = Record<(typeof ENRICH_FIELDS)[number], string>;

/** Infer graph fields from what we already know about a contact. Empty when the text does not say.
 * Type and scale must be one of the dropdown options; anything else comes back empty. */
export async function enrich(contact: DraftContact & { type: string; team: string; school: string; program: string }): Promise<Enriched> {
  const data = await askJson("You fill in missing CRM fields for a finance recruiting contact list from the text given. "
    + "Use only what the text says or what is common knowledge about the company (for scale). "
    + "Leave a field empty when unsure.", `Contact: ${contact.name}
Title: ${contact.title || "unknown"}
Company: ${contact.company || "unknown"}
Type: ${contact.type || "unknown"}
Team: ${contact.team || "unknown"}
School: ${contact.school || "unknown"}, program: ${contact.program || "unknown"}
How we're connected: ${contact.howConnected || "unknown"}
Notes: ${contact.notes || "none"}

Type is the person's line of work, judged from their title and team (not the whole company). One of: ${TYPES.join("; ")}
Scale is the company's tier. One of: ${ALL_SCALES.join("; ")}
Team is their group or desk within the firm, e.g. TMT, FIG, Rates, Healthcare.

Reply with only a JSON object:
{"type": "", "scale": "", "team": "", "school": "", "program": "", "grad_year": "4-digit year or empty"}`);
  const out = Object.fromEntries(ENRICH_FIELDS.map((k) => [k, str(data[k])])) as Enriched;
  if (!(TYPES as readonly string[]).includes(out.type)) out.type = "";
  if (!ALL_SCALES.includes(out.scale)) out.scale = "";
  return out;
}

/** One line telling the AI whether this is a first email or a follow-up, and which template it fills. */
export function occasion(template: { name: string; kind: string }, contact: { name: string }, prior: PriorMessage[]) {
  if (template.kind !== "followup") return `first email to ${contact.name} (template "${template.name}")`;
  const lastMsg = prior.filter((m) => m.sentAt).at(-1);
  const last = lastMsg?.sentAt;
  const when = last ? ` on ${last.toLocaleDateString("en-US", { timeZone: TZ, month: "short", day: "numeric" })}` : "";
  const did = lastMsg?.channel === "linkedin" ? `messaged ${contact.name} on LinkedIn` : `emailed ${contact.name}`;
  return `follow-up; I ${did}${when} and have had no reply (template "${template.name}")`;
}

export type ChatTurn = { role: "me" | "ai"; text: string };
export type EditEvent = { type: "thinking" | "text"; text: string };

/** Prompt for one chat turn. The reply is plain text so it can stream: a note to me, then EDIT_MARKER and the full draft. */
export function editPrompt(
  current: { kind: string; subject: string; body: string; channel?: string }, history: ChatTurn[], request: string,
  profile: Profile, contact: DraftContact, company: DraftCompany, all: PriorMessage[],
) {
  const prior = threadFor(current.kind, all);
  const chat = history.map((t) => `${t.role === "me" ? "Me" : "You"}: ${t.text}`).join("\n");
  return `${context(profile, contact, company, prior)}

<current_draft>
Subject: ${current.subject}

${current.body}
</current_draft>
${chat ? `\n<conversation_so_far>\n${chat}\n</conversation_so_far>\n` : ""}
My request: ${request}
${current.channel === "linkedin" ? `\nThis draft is a LinkedIn message: keep it within ${LINKEDIN_LIMIT} characters and leave the subject empty.\n` : ""}
Revise the current draft to do what I ask. Change only what the request needs and keep everything else exactly as written. If I ask a question rather than for a change, answer it and leave the draft alone.

Reply in plain text, not JSON: first one or two sentences to me on what you changed (or your answer). If you changed the draft, follow with a line containing only ${EDIT_MARKER}, then "Subject: " and the full subject, a blank line, and the full body. If you did not change it, stop after your note.`;
}

/** Stream one chat turn: reasoning summary deltas as "thinking", reply deltas as "text". */
export async function* streamEdit(prompt: string): AsyncGenerator<EditEvent> {
  const stream = await openai().responses.create({
    model: MODEL, instructions: SLOT_SYSTEM, input: prompt, stream: true, reasoning: { summary: "auto" },
  });
  for await (const ev of stream) {
    if (ev.type === "response.reasoning_summary_text.delta") yield { type: "thinking", text: ev.delta };
    else if (ev.type === "response.output_text.delta") yield { type: "text", text: ev.delta };
    else if (ev.type === "error") throw new AIError(ev.message);
  }
}

/** Fill a template for one contact. `extra` is an optional one-off instruction (used by batch jobs).
 * A LinkedIn draft is the filled email, rewritten short by `toLinkedin`. */
export async function draft(
  template: { name: string; kind: "initial" | "followup"; subject: string; body: string }, profile: Profile, contact: DraftContact,
  company: DraftCompany, all: PriorMessage[], extra = "", channel: Channel = "email",
): Promise<{ subject: string; body: string }> {
  const prior = threadFor(template.kind, all);
  const values = dataValues(profile, { ...contact, scale: company?.scale });
  let subject = fillData(template.subject, values), body = fillData(template.body, values);
  const filledTemplate = `Subject: ${subject}\n\n${body}`;
  const slots = extractSlots(filledTemplate);
  if (Object.keys(slots).length) {
    const filled = await fillSlots(slots, filledTemplate, context(profile, contact, company, prior),
      occasion(template, contact, prior), profile.voiceSamples, extra);
    subject = applySlots(subject, filled);
    body = applySlots(body, filled);
  }
  return channel === "linkedin" ? { subject: "", body: await toLinkedin({ subject, body }, profile, contact) } : { subject, body };
}


const LINKEDIN_SYSTEM = `You rewrite the user's networking emails as LinkedIn messages, in the user's own voice. ${STYLE} Never add facts that are not in the email.`;

/** Rewrite an email draft as a short LinkedIn message. */
export async function toLinkedin(email: { subject: string; body: string }, profile: Profile, contact: DraftContact) {
  const data = await askJson(LINKEDIN_SYSTEM, `Contact: ${contact.name}, ${contact.title || "title unknown"} at ${contact.company || "unknown company"}

<voice_samples>
${profile.voiceSamples || "(none provided: write plainly and warmly)"}
</voice_samples>

<email>
Subject: ${email.subject}

${email.body}
</email>

Rewrite this email as a LinkedIn message of at most ${LINKEDIN_LIMIT} characters, counting spaces, so it also fits a connection request note. Keep the greeting, the single most specific reason I'm reaching out, and the ask. Drop the subject, the sign-off block, links, and anything they can see on my profile. Plain text, no emojis.

Reply with only a JSON object: {"message": ""}`);
  return str(data.message).trim();
}
