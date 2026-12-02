import { trackOf } from "./format";
// Email template filling (no AI): {placeholders} come from data, [[slot: instruction]] markers are written by AI.
const PLACEHOLDER = /\{(\w+)\}/g;
const SLOT = /\[\[(\w+):\s*([\s\S]*?)\]\]/g;

export class AIError extends Error {}

/** Separates the AI's note from the revised draft in a draft-chat reply. */
export const EDIT_MARKER = "===DRAFT===";

/** Split a (possibly partial) draft-chat reply into the note and, if present, the revised subject and body. */
export function parseEdit(text: string): { reply: string; subject?: string; body?: string } {
  const i = text.indexOf(EDIT_MARKER);
  // A half-streamed marker at the end is not part of the note.
  if (i < 0) return { reply: text.replace(/\n=[=A-Z]*$/, "").trim() };
  const draft = text.slice(i + EDIT_MARKER.length).replace(/^\s*\n/, "");
  const m = /^Subject:[ \t]*([^\n]*)(?:\n\n?([\s\S]*))?$/.exec(draft);
  return m ? { reply: text.slice(0, i).trim(), subject: m[1], body: m[2] } : { reply: text.slice(0, i).trim() };
}

/** Replace {name} placeholders that have a value; leave the rest visible. */
export function fillData(text: string, values: Record<string, string>): string {
  return text.replace(PLACEHOLDER, (m, k: string) => values[k] || m);
}

export function extractSlots(text: string): Record<string, string> {
  return Object.fromEntries([...text.matchAll(SLOT)].map((m) => [m[1], m[2].trim()]));
}

/** Swap each [[slot: ...]] for its AI text; a missing or empty slot stays as a visible marker. */
export function applySlots(text: string, filled: Record<string, string>): string {
  return text.replace(SLOT, (m, k: string) => (filled[k] ?? "").trim() || m);
}

export function unfilled(text: string): string[] {
  return [...[...text.matchAll(PLACEHOLDER)].map((m) => m[0]), ...[...text.matchAll(SLOT)].map((m) => m[0])];
}

export function parseJson(text: string): Record<string, unknown> {
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start === -1 || end < start) throw new AIError("The AI did not return JSON.");
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch (e) {
    throw new AIError(`The AI returned invalid JSON: ${(e as Error).message}`);
  }
}

export type Profile = {
  name: string; program: string; resumeText: string; story: string;
  targetRoles: string; voiceSamples: string; followupDays: number;
  pitchGeneric: string; pitchInfra: string; pitchTech: string;
};

// ponytail: title keyword match, so "Assistant to the CEO" counts as senior; add a seniority field if that bites.
const SENIOR = /\b(vp|svp|evp|vice president|president|chief|ceo|cto|cfo|coo|cmo|cio|cpo|founder|co-founder|partner|managing director|chair\w*)\b/i;

/** VPs and above get "Mr./Ms. Last" from their gender field (full name when unset); everyone else gets their first name. */
function greetingName(first: string, last: string, fullName: string, title: string, gender: string) {
  if (!SENIOR.test(title) || !last) return first;
  return gender === "woman" ? `Ms. ${last}` : gender === "man" ? `Mr. ${last}` : fullName;
}

export function dataValues(
  profile: Profile, contact: { name: string; company: string | null; title: string; gender: string; team?: string; track?: string },
) {
  const track = trackOf(contact);
  const parts = contact.name.split(/\s+/).filter(Boolean);
  const first = parts[0] ?? "", last = parts.length > 1 ? parts[parts.length - 1] : "";
  return {
    first_name: first,
    last_name: last,
    greeting_name: greetingName(first, last, parts.join(" "), contact.title, contact.gender),
    company: contact.company ?? "",
    title: contact.title,
    my_name: profile.name,
    my_program: profile.program,
    target_role: profile.targetRoles.split(/[,\n]/)[0].trim(),
    // Falls back to the generic pitch; blank leaves {pitch} visible so the draft shows it is missing.
    pitch: (track === "infra" ? profile.pitchInfra : track === "tech" ? profile.pitchTech : "").trim() || profile.pitchGeneric.trim(),
  };
}
